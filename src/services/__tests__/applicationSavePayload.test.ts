import { strict as assert } from "node:assert";
import type { Application, ApplicationStatus } from "../../types/application";
import { assertMarkAppliedPreservesExistingApplication, assertSavePreservesExistingApplication, createApplicationSavePayload } from "../applicationSavePayload";
import { createApplicationStatusUpdate } from "../applicationStatusUpdate";

const originalAppliedAt = { marker: "original-applied-at" } as unknown as Application["appliedAt"];
const originalCreatedAt = { marker: "original-created-at" } as unknown as Application["createdAt"];

function application(status: ApplicationStatus, appliedAt: Application["appliedAt"]): Application {
  return {
    source: "linkedin",
    externalJobId: "4460179601",
    company: "Cisco",
    title: "Software Developer",
    location: "Ottawa, ON",
    url: "https://www.linkedin.com/jobs/view/4460179601/",
    status,
    appliedAt,
    createdAt: originalCreatedAt,
    updatedAt: { marker: "old-update" } as unknown as Application["updatedAt"],
  };
}

let timestampSequence = 0;
const serverTimestamp = () => ({ marker: `server-${++timestampSequence}` });

const newApplied = createApplicationSavePayload(
  application("applied", null),
  null,
  serverTimestamp
);
assert.notEqual(newApplied.appliedAt, null);
assert.ok("createdAt" in newApplied);

for (const status of ["interview", "offer", "rejected", "rejected_after_interview", "saved"] as const) {
  const existing = application(status, originalAppliedAt);
  const payload = createApplicationSavePayload(application(status, null), existing, serverTimestamp);
  assert.equal("appliedAt" in payload, false, `${status} save must not overwrite appliedAt`);
  assert.equal("createdAt" in payload, false, `${status} save must preserve createdAt`);
}

const existingWithoutDate = application("interview", null);
const nonAppliedSave = createApplicationSavePayload(
  application("offer", null),
  existingWithoutDate,
  serverTimestamp
);
assert.equal("appliedAt" in nonAppliedSave, false);

const firstAppliedSave = createApplicationSavePayload(
  application("applied", null),
  existingWithoutDate,
  serverTimestamp
);
assert.notEqual(firstAppliedSave.appliedAt, null);

let roundTrip = application("applied", originalAppliedAt);
for (const status of ["interview", "offer", "rejected", "rejected_after_interview", "applied"] as const) {
  roundTrip = {
    ...roundTrip,
    ...createApplicationStatusUpdate(
      status,
      serverTimestamp() as unknown as Application["updatedAt"]
    ),
  };
}
assert.equal(roundTrip.appliedAt, originalAppliedAt);
assert.equal(roundTrip.createdAt, originalCreatedAt);

const saveAfterRoundTrip = createApplicationSavePayload(
  application("applied", null),
  roundTrip,
  serverTimestamp
);
assert.equal("appliedAt" in saveAfterRoundTrip, false);

const verifiedAtsId = "greenhouse:affirm:8040753003";
const discoveredPostingPayload = createApplicationSavePayload(
  {
    ...application("saved", null),
    trackingVersion: 2,
    atsJobId: verifiedAtsId,
    atsProvider: "greenhouse",
    atsUrl: "https://job-boards.greenhouse.io/affirm/jobs/8040753003",
  },
  null,
  serverTimestamp
);
assert.equal(discoveredPostingPayload.atsJobId, verifiedAtsId);
assert.equal(discoveredPostingPayload.atsProvider, "greenhouse");
assert.equal(discoveredPostingPayload.status, "saved", "canonical metadata must not change the existing status vocabulary");
assert.equal(discoveredPostingPayload.appliedAt, null, "saving a discovered posting must not mark it applied");
const incompleteExistingIdentity = createApplicationSavePayload(
  {
    ...application("saved", null),
    trackingVersion: 2,
    atsJobId: verifiedAtsId,
    atsProvider: "greenhouse",
    atsUrl: "https://job-boards.greenhouse.io/affirm/jobs/8040753003",
  },
  { ...application("saved", null), atsJobId: verifiedAtsId },
  serverTimestamp
);
assert.equal(incompleteExistingIdentity.atsProvider, "greenhouse", "explicit tracking fills missing provider metadata on an existing record");
assert.equal(incompleteExistingIdentity.atsUrl, "https://job-boards.greenhouse.io/affirm/jobs/8040753003", "explicit tracking fills missing canonical URL metadata");
assert.throws(() => createApplicationSavePayload(
  { ...application("saved", null), atsJobId: "greenhouse:affirm:999", atsProvider: "greenhouse" },
  { ...application("saved", null), atsJobId: verifiedAtsId, atsProvider: "greenhouse" },
  serverTimestamp
));
assert.doesNotThrow(() => assertSavePreservesExistingApplication(application("saved", originalAppliedAt)));
for (const status of ["applied", "interview", "offer", "rejected", "rejected_after_interview"] as const) {
  assert.throws(() => assertSavePreservesExistingApplication(application(status, originalAppliedAt)), `${status} cannot be silently replaced by Save`);
}
assert.doesNotThrow(() => assertMarkAppliedPreservesExistingApplication(application("saved", null), verifiedAtsId));
assert.doesNotThrow(() => assertMarkAppliedPreservesExistingApplication(application("applied", originalAppliedAt), verifiedAtsId));
for (const status of ["interview", "offer", "rejected", "rejected_after_interview"] as const) {
  assert.throws(() => assertMarkAppliedPreservesExistingApplication(application(status, originalAppliedAt), verifiedAtsId), `${status} cannot be overwritten by Mark Applied`);
}
assert.throws(() => assertMarkAppliedPreservesExistingApplication({ ...application("saved", null), atsJobId: "greenhouse:affirm:old" }, verifiedAtsId));

console.log("Application save payload appliedAt tests passed.");
