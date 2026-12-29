import { strict as assert } from "node:assert";
import type { ApplicationDocument } from "../../types/application";
import { createGreenhouseAtsIdentity } from "../../types/ats";
import type { ApplicationStatusResolution } from "../../services/applicationStatusResolver";
import { createApplicationStatusResponse } from "../applicationStatusResponse";
import { deriveApplicationTrackingState } from "../../content/widget/applicationTrackingState";

const identity = createGreenhouseAtsIdentity("affirm", "7785814003");
const now = { marker: "applied-at" } as any;
function app(documentId: string, externalJobId: string): ApplicationDocument {
  return {
    documentId, source: "linkedin", externalJobId, company: "Affirm",
    title: "Senior Software Engineer, Backend (Batch Infra)", location: "Remote",
    url: `https://www.linkedin.com/jobs/view/${externalJobId}/`, status: "applied",
    appliedAt: now, createdAt: now, updatedAt: now,
    atsProvider: "greenhouse", atsJobId: identity.canonicalId,
  };
}

const inherited: ApplicationStatusResolution = {
  kind: "canonical",
  applications: [app("linkedin_4449155906", "4449155906"), app("linkedin_4449167417", "4449167417")],
  status: "applied",
  canonicalIdentity: identity,
  uniqueMutationTarget: false,
};
const message = createApplicationStatusResponse("linkedin", "4449162447", inherited);
assert.equal(message.type, "APPLICATION_DATA");
if (message.type !== "APPLICATION_DATA") throw new Error("Expected application data response.");
assert.equal(message.application, null, "the message must not fabricate or choose an application document");
assert.equal(message.resolvedStatus, "applied", "inherited status must survive message serialization");
assert.equal(message.resolvedAppliedAt, undefined, "no arbitrary date is selected from multiple records");
assert.equal(message.canonicalInherited, true);
assert.equal(message.safeMutation, false);

const widgetState = deriveApplicationTrackingState(message.application, {
  status: message.resolvedStatus,
  appliedAt: message.resolvedAppliedAt,
  canonicalInherited: message.canonicalInherited,
});
assert.equal(widgetState.mode, "applied");
assert.equal(widgetState.displayStatus, "applied");
assert.equal(widgetState.application, null);
assert.equal(widgetState.canonicalInherited, true);

const notFound = createApplicationStatusResponse("linkedin", "new-posting", {
  kind: "not_found", applications: [], uniqueMutationTarget: false,
});
assert.equal(notFound.type, "APPLICATION_DATA");
if (notFound.type === "APPLICATION_DATA") assert.equal(notFound.safeMutation, true, "confirmed absence retains tracking actions");

for (const unresolved of [
  { kind: "identity_conflict", applications: [], atsJobIds: ["greenhouse:affirm:1", "greenhouse:affirm:2"], uniqueMutationTarget: false },
  { kind: "status_conflict", applications: [app("a", "1"), { ...app("b", "2"), status: "rejected" as const }], canonicalIdentity: identity, uniqueMutationTarget: false },
  { kind: "incomplete", applications: [], canonicalIdentity: identity, reason: "partial lookup", uniqueMutationTarget: false },
  { kind: "error", applications: [], error: Object.assign(new Error("transport failure"), { code: "unavailable" }), uniqueMutationTarget: false },
] as ApplicationStatusResolution[]) {
  const uncertain = createApplicationStatusResponse("linkedin", "4449162447", unresolved);
  assert.equal(uncertain.type, "APPLICATION_ERROR", `${unresolved.kind} cannot be serialized as a definitive absence`);
}

const quotaMessage = createApplicationStatusResponse("linkedin", "quota-posting", {
  kind: "error", applications: [],
  error: Object.assign(new Error("quota"), { code: "resource-exhausted" }),
  uniqueMutationTarget: false,
});
assert.equal(quotaMessage.type, "APPLICATION_ERROR");
if (quotaMessage.type === "APPLICATION_ERROR") {
  assert.equal(quotaMessage.error, "Firestore usage quota exceeded. Application status is temporarily unavailable.");
  assert.equal(quotaMessage.resolutionKind, "quota_exceeded", "quota is an internal error classification, not an application status");
}

console.log("Application status background response tests passed.");
