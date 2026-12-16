import assert from "node:assert/strict";
import type { ApplicationDocument, ApplicationStatus } from "../../types/application";
import { createGreenhouseAtsIdentity, parseAtsJobId } from "../../types/ats";
import { canTakeVisiblePostingAction, resolveCanonicalApplicationRecords } from "../applicationStatusResolver";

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

const conflicting = resolveCanonicalApplicationRecords(identity, [
  record("linkedin_4470021362", "interview"),
  record("linkedin_4470029105", "rejected"),
]);
assert.equal(conflicting.kind, "status_conflict");
assert.equal(conflicting.uniqueMutationTarget, false);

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

console.log("Unified application status resolver tests passed.");
