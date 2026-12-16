import { strict as assert } from "node:assert";
import type { ApplicationStatus } from "../../types/application";
import { createApplicationStatusUpdate } from "../applicationStatusUpdate";

const timestamp = { serverTimestamp: true };

const appliedToInterview = createApplicationStatusUpdate("interview", timestamp, "applied");
assert.deepEqual(appliedToInterview, {
  status: "interview",
  updatedAt: timestamp,
  firstResponseAt: timestamp,
  interviewAt: timestamp,
});

const appliedToRejected = createApplicationStatusUpdate("rejected", timestamp, "applied");
assert.deepEqual(appliedToRejected, {
  status: "rejected",
  updatedAt: timestamp,
  firstResponseAt: timestamp,
  rejectedAt: timestamp,
});

const interviewToRejected = createApplicationStatusUpdate("rejected_after_interview", timestamp, "interview", {
  firstResponseAt: "existing-response",
  interviewAt: "existing-interview",
});
assert.deepEqual(interviewToRejected, { status: "rejected_after_interview", updatedAt: timestamp, rejectedAt: timestamp });

const preservedFirstOccurrences = createApplicationStatusUpdate("interview", timestamp, "applied", {
  firstResponseAt: "first-response",
  interviewAt: "first-interview",
});
assert.deepEqual(preservedFirstOccurrences, { status: "interview", updatedAt: timestamp });

const transitions: Array<[ApplicationStatus, ApplicationStatus]> = [
  ["saved", "applied"], ["applied", "applied"], ["interview", "offer"],
  ["rejected", "applied"], ["offer", "rejected"], ["rejected_after_interview", "interview"],
];
for (const [previous, next] of transitions) {
  assert.deepEqual(createApplicationStatusUpdate(next, timestamp, previous, {
    firstResponseAt: null,
    interviewAt: null,
    rejectedAt: null,
  }), { status: next, updatedAt: timestamp }, `${previous} -> ${next} must not infer event timestamps`);
}

console.log("Application status transition timestamp tests passed.");
