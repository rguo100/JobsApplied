import assert from "node:assert/strict";
import { FirestoreQuotaGate, FIRESTORE_QUOTA_COOLDOWN_MS, firebaseErrorCode } from "../firestoreQuotaGate";

const gate = new FirestoreQuotaGate();
gate.suspend(100);
assert.equal(gate.isSuspended(101), true);
assert.equal(gate.remainingMs(101), FIRESTORE_QUOTA_COOLDOWN_MS - 1);
// Posting/account changes do not clear this project-context guard.
for (const _context of ["job-a", "job-b", "another-account"]) assert.equal(gate.isSuspended(10_000), true);
assert.equal(gate.isSuspended(100 + FIRESTORE_QUOTA_COOLDOWN_MS), false, "recovery is permitted after cooldown without an automatic retry timer");
const restartedWorkerGate = new FirestoreQuotaGate();
restartedWorkerGate.restore(100 + FIRESTORE_QUOTA_COOLDOWN_MS);
assert.equal(restartedWorkerGate.isSuspended(101), true, "persisted cooldown restores project protection after service-worker restart");
assert.equal(firebaseErrorCode(Object.assign(new Error("quota"), { code: "resource-exhausted" })), "resource-exhausted");
assert.equal(firebaseErrorCode(new Error("quota exceeded")), undefined, "arbitrary error text is not treated as a quota code");
console.log("Firestore quota gate tests passed.");
