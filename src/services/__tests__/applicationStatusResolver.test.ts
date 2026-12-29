import assert from "node:assert/strict";
import type { ApplicationDocument, ApplicationStatus } from "../../types/application";
import { createGreenhouseAtsIdentity, parseAtsJobId } from "../../types/ats";
import { canTakeVisiblePostingAction, resolveCanonicalApplicationRecords, setResolverSubscriptionTestAdapter, subscribeToResolvedApplicationStatus } from "../applicationStatusResolver";
import { selectCanonicalApplicationStatus } from "../canonicalApplicationStatus";
import { verifiedSubscriptionCanonicalUrl } from "../../background/subscriptionCanonicalEvidence";

const identity = createGreenhouseAtsIdentity("affirm", "8040753003");
const dateA = { marker: "oct-29" } as any;

function record(id: string, status: ApplicationStatus, appliedAt = dateA): ApplicationDocument {
  return {
    documentId: id,
    source: "linkedin",
    externalJobId: id.replace("linkedin_", ""),
    company: "Affirm",
    title: "Software Engineer II - CIAM",
    location: "Hamilton, ON",
    url: `https://www.linkedin.com/jobs/view/${id.replace("linkedin_", "")}/`,
    status,
    appliedAt,
    createdAt: dateA,
    updatedAt: dateA,
    atsProvider: "greenhouse",
    atsJobId: identity.canonicalId,
  };
}

console.log("Running unified application status resolver tests...");

for (const status of ["applied", "saved", "interview", "offer", "rejected", "rejected_after_interview"] as const) {
  const source = record("linkedin_4470021362", status);
  const resolved = resolveCanonicalApplicationRecords(identity, [source]);
  assert.equal(resolved.kind, "canonical");
  if (resolved.kind !== "canonical") throw new Error("Expected canonical result");
  assert.equal(resolved.status, status);
  assert.equal(resolved.appliedAt, dateA);
  assert.equal(resolved.authoritativeDocumentId, source.documentId);
  assert.equal(resolved.uniqueMutationTarget, true);
}

const sameStatus = resolveCanonicalApplicationRecords(identity, [
  record("linkedin_4470021362", "applied", dateA),
  record("greenhouse_greenhouse_affirm_8040753003", "applied", { marker: "later" } as any),
]);
assert.equal(sameStatus.kind, "canonical");
if (sameStatus.kind === "canonical") {
  assert.equal(sameStatus.status, "applied");
  assert.equal(sameStatus.uniqueMutationTarget, false);
  assert.equal(sameStatus.authoritativeDocumentId, undefined, "same status must not choose a mutation target or date");
}

// Production regression: three postings share one canonical Greenhouse job,
// but the currently selected third posting has no application document.
const productionIdentity = createGreenhouseAtsIdentity("affirm", "7785814003");
const productionApplications = [
  { ...record("linkedin_4449155906", "applied"), atsJobId: productionIdentity.canonicalId },
  { ...record("linkedin_4449167417", "applied"), atsJobId: productionIdentity.canonicalId },
];
const productionResolution = resolveCanonicalApplicationRecords(productionIdentity, productionApplications);
assert.equal(productionResolution.kind, "canonical");
if (productionResolution.kind === "canonical") {
  assert.equal(productionResolution.status, "applied");
  assert.equal(productionResolution.applications.length, 2);
  assert.equal(productionResolution.application, undefined, "multiple existing documents do not select an arbitrary mutation target");
  assert.equal(productionResolution.appliedAt, undefined, "multiple records do not select an arbitrary applied date");
  assert.equal(productionResolution.uniqueMutationTarget, false);
}

// Confirmed production fixture: 11 associated posting IDs, only one LinkedIn
// application document and one Greenhouse application document. The later
// LinkedIn updatedAt reflects metadata-only work and cannot override status.
const enterpriseIdentity = createGreenhouseAtsIdentity("affirm", "8016932003");
const associatedPostingIds = ["4483690828", "4483687955", "4483688948", "4483805107", "4483803170", "4483805099", "4483808059", "4483689877", "4483692537", "4483691535", "4483697618"];
const enterpriseGreenhouse = {
  ...record("greenhouse_greenhouse_affirm_8016932003", "rejected", new Date("2026-11-25T02:11:15Z")),
  source: "greenhouse" as const,
  externalJobId: enterpriseIdentity.canonicalId,
  atsJobId: enterpriseIdentity.canonicalId,
  atsProvider: "greenhouse" as const,
  createdAt: new Date("2026-11-25T02:11:15Z") as any,
  updatedAt: new Date("2026-11-25T02:11:15Z") as any,
  url: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
};
const enterpriseLinkedIn = {
  ...record("linkedin_4483692537", "applied", new Date("2026-10-29T17:33:08Z") as any),
  externalJobId: "4483692537",
  atsJobId: enterpriseIdentity.canonicalId,
  atsProvider: "greenhouse" as const,
  updatedAt: new Date("2026-12-12T05:29:17Z") as any,
  firstResponseAt: undefined,
  interviewAt: undefined,
  rejectedAt: undefined,
};
assert.equal(associatedPostingIds.length, 11);
const enterpriseResolution = resolveCanonicalApplicationRecords(enterpriseIdentity, [enterpriseGreenhouse, enterpriseLinkedIn]);
assert.equal(enterpriseResolution.kind, "canonical");
if (enterpriseResolution.kind === "canonical") assert.equal(enterpriseResolution.status, "rejected");
assert.equal(selectCanonicalApplicationStatus([enterpriseGreenhouse, enterpriseLinkedIn]).kind, "resolved");

const compatiblePairs: Array<[ApplicationStatus, ApplicationStatus, ApplicationStatus]> = [
  ["saved", "applied", "applied"], ["saved", "interview", "interview"],
  ["applied", "interview", "interview"], ["applied", "rejected", "rejected"],
  ["applied", "rejected_after_interview", "rejected_after_interview"],
  ["applied", "offer", "offer"], ["interview", "rejected_after_interview", "rejected_after_interview"],
];
for (const [first, second, expected] of compatiblePairs) {
  const selection = selectCanonicalApplicationStatus([record("a", first), record("b", second)]);
  assert.deepEqual(selection, { kind: "resolved", status: expected }, `${first} + ${second}`);
}
assert.deepEqual(selectCanonicalApplicationStatus([record("a", "rejected"), record("b", "offer")]), { kind: "conflict", reason: "incompatible_lifecycle_outcomes" });
assert.deepEqual(selectCanonicalApplicationStatus([record("a", "interview"), record("b", "rejected")]), { kind: "conflict", reason: "incompatible_lifecycle_outcomes" });
const evidencedInterview = { ...record("a", "interview"), interviewAt: new Date("2026-11-20T00:00:00Z") as any };
const evidencedRejection = { ...record("b", "rejected"), rejectedAt: new Date("2026-11-21T00:00:00Z") as any };
assert.deepEqual(selectCanonicalApplicationStatus([evidencedInterview, evidencedRejection]), { kind: "resolved", status: "rejected" });

const olderRejection = { ...record("old-rejection", "rejected"), rejectedAt: new Date("2026-11-20T00:00:00Z") as any };
const verifiedReapplication = {
  ...record("new-attempt", "applied"),
  submissionSummary: { confirmedCount: 1, latestAttemptId: "attempt-1", latestOutcome: "confirmed" as const, latestSubmittedAt: new Date("2026-11-21T00:00:00Z") as any },
};
assert.deepEqual(selectCanonicalApplicationStatus([olderRejection, verifiedReapplication]), { kind: "resolved", status: "applied" }, "a confirmed submission after a recorded rejection represents an independent newer attempt");
assert.deepEqual(selectCanonicalApplicationStatus([record("a", "rejected"), record("b", "applied")]), { kind: "resolved", status: "rejected" }, "without reliable independent-attempt evidence, the compatible lifecycle resolves to rejection");
const ambiguousNewerAttempt = {
  ...record("new-offer", "offer"),
  submissionSummary: { confirmedCount: 1, latestAttemptId: "attempt-2", latestOutcome: "confirmed" as const, latestSubmittedAt: new Date("2026-11-21T00:00:00Z") as any },
};
assert.deepEqual(selectCanonicalApplicationStatus([olderRejection, verifiedReapplication, ambiguousNewerAttempt]), { kind: "conflict", reason: "verified_newer_attempt_ambiguous" });

const conflicting = resolveCanonicalApplicationRecords(identity, [
  record("linkedin_4470021362", "interview"),
  record("linkedin_4470029105", "rejected"),
]);
assert.equal(conflicting.kind, "status_conflict");
assert.equal(conflicting.uniqueMutationTarget, false);

const duplicateReference = resolveCanonicalApplicationRecords(identity, [
  record("greenhouse_greenhouse_affirm_8016932003", "rejected"),
  record("greenhouse_greenhouse_affirm_8016932003", "rejected"),
]);
assert.equal(duplicateReference.kind, "canonical", "repeated references to one existing document cannot create a status conflict");
if (duplicateReference.kind === "canonical") assert.equal(duplicateReference.status, "rejected");

const placeholderCandidate = resolveCanonicalApplicationRecords(identity, [
  record("greenhouse_greenhouse_affirm_8016932003", "rejected"),
  { ...record("linkedin_missing_placeholder", "applied"), status: "unresolved" as ApplicationStatus },
]);
assert.equal(placeholderCandidate.kind, "incomplete", "placeholder states are invalid records, not competing application statuses");

const empty = resolveCanonicalApplicationRecords(identity, []);
assert.equal(empty.kind, "not_found");
assert.equal(empty.uniqueMutationTarget, false);

const malformed = resolveCanonicalApplicationRecords(identity, [
  { ...record("linkedin_4470021362", "applied"), status: "unknown" as ApplicationStatus },
]);
assert.equal(malformed.kind, "incomplete");
const ashbyIdentity = parseAtsJobId("ashby:baseten:fb886b59-fdc3-4315-a9b3-c49808bcd2ce");
const ashbyResolved = resolveCanonicalApplicationRecords(ashbyIdentity, [{ ...record("linkedin_4499495346", "applied"), atsProvider: "ashby", atsJobId: ashbyIdentity.canonicalId }]);
assert.equal(ashbyResolved.kind, "canonical", "canonical status inheritance is provider-neutral");

assert.equal(canTakeVisiblePostingAction(empty), true, "confirmed empty lookup keeps original tracking controls");
assert.equal(canTakeVisiblePostingAction({ kind: "unresolved", applications: [], uniqueMutationTarget: false }), true, "unresolved ATS identity must not block direct tracking");
assert.equal(canTakeVisiblePostingAction(conflicting), false, "conflicting canonical statuses remain non-actionable");
assert.equal(canTakeVisiblePostingAction(malformed), false, "incomplete lookup must not be treated as safe Not Applied");

{
  const canonicalUrl = "https://job-boards.greenhouse.io/affirm/jobs/8016932003";
  assert.equal(verifiedSubscriptionCanonicalUrl(
    "linkedin", "4483688948", canonicalUrl, "4483688948",
    "https://www.linkedin.com/jobs/search/?currentJobId=4483688948",
    "https://www.linkedin.com/jobs/view/4483691535/",
  ), canonicalUrl, "current SPA URL, not the original port URL, binds the newly selected posting");
  assert.equal(verifiedSubscriptionCanonicalUrl(
    "linkedin", "4483688948", canonicalUrl, "4483688948",
    "https://www.linkedin.com/jobs/search/?currentJobId=4483691535",
    "https://www.linkedin.com/jobs/view/4483691535/",
  ), undefined, "canonical evidence bound to a different active posting is rejected");
  assert.equal(verifiedSubscriptionCanonicalUrl(
    "linkedin", "4483688948", canonicalUrl, "4483691535",
    "https://www.linkedin.com/jobs/search/?currentJobId=4483688948",
    "https://www.linkedin.com/jobs/view/4483691535/",
  ), undefined, "a stale evidence binding is rejected even if the active URL is current");

  let oldDirectNext: ((snapshot: any) => void) | undefined;
  const sequence: string[] = [];
  const resolved: string[] = [];
  const linkedRecord = {
    ...record("linkedin_4483691535", "rejected"),
    atsJobId: "greenhouse:affirm:8016932003",
    atsProvider: "greenhouse",
    atsUrl: canonicalUrl,
  };
  setResolverSubscriptionTestAdapter({
    subscribeDirect: (_source, _id, next) => {
      sequence.push("direct-listener");
      oldDirectNext = next;
      next({ exists: () => false });
      return () => sequence.push("dispose-direct");
    },
    subscribeCanonical: (_atsId, next) => {
      sequence.push("canonical-listener");
      next({ docs: [{ id: "linkedin_4483691535", data: () => linkedRecord }], size: 1 });
      return () => sequence.push("dispose-canonical");
    },
  });
  const level2 = subscribeToResolvedApplicationStatus("uid-a", { source: "linkedin", externalJobId: "4483688948" }, (value) => resolved.push(value.kind));
  assert.deepEqual(resolved, ["not_found"], "initial Level 2 miss is visible until local identity arrives");
  level2.dispose();
  const canonicalUpgrade = subscribeToResolvedApplicationStatus("uid-a", {
    source: "linkedin", externalJobId: "4483688948", atsCanonicalUrl: canonicalUrl, atsCanonicalForExternalJobId: "4483688948",
  }, (value) => resolved.push(value.kind === "canonical" ? value.status : value.kind));
  assert.deepEqual(resolved, ["not_found", "rejected"], "new Level 1 snapshot replaces the earlier Not Tracked result");
  oldDirectNext?.({ exists: () => false });
  assert.deepEqual(resolved, ["not_found", "rejected"], "late Level 2 snapshots from a disposed subscription cannot overwrite canonical state");
  assert.ok(sequence.includes("dispose-direct"), "obsolete direct listener is disposed before canonical lookup");
  canonicalUpgrade.dispose();
  assert.ok(sequence.includes("dispose-canonical"), "canonical listener is disposed on cleanup");

  const registrations: string[] = [];
  const updates: string[] = [];
  setResolverSubscriptionTestAdapter({
    subscribeDirect: (source, id, next) => { registrations.push(`direct:${source}:${id}`); next({ exists: () => false }); return () => registrations.push("dispose:direct"); },
    subscribeCanonical: (atsId, next) => { registrations.push(`canonical:${atsId}`); next({ docs: [], size: 0 }); return () => registrations.push("dispose:canonical"); },
  });
  const local = subscribeToResolvedApplicationStatus("uid-a", {
    source: "linkedin", externalJobId: "4483691535",
    atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
    atsCanonicalForExternalJobId: "4483691535",
  }, (resolution) => updates.push(resolution.kind));
  assert.deepEqual(registrations, ["canonical:greenhouse:affirm:8016932003"], "Level 1 registers only the canonical applications listener");
  assert.deepEqual(updates, ["not_found"]);
  local.dispose();

  registrations.length = 0;
  const stale = subscribeToResolvedApplicationStatus("uid-a", {
    source: "linkedin", externalJobId: "4483691535",
    atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
    atsCanonicalForExternalJobId: "previous-posting",
  }, () => {});
  assert.deepEqual(registrations.slice(0, 1), ["direct:linkedin:4483691535"], "stale local evidence is rejected and Level 2 uses only the direct document");
  stale.dispose();
  setResolverSubscriptionTestAdapter(null);
}

console.log("Unified application status resolver tests passed.");
