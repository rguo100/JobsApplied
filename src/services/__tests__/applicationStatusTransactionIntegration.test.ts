import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, inMemoryPersistence, initializeAuth } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, serverTimestamp, setDoc, Timestamp, updateDoc } from "firebase/firestore";
import { updateApplicationStatusTransaction } from "../applicationStatusTransaction";

const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!firestoreHost || !authHost) throw new Error("Integration tests require FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST.");
const [firestoreHostname, firestorePort] = firestoreHost.split(":");
const [authHostname, authPort] = authHost.split(":");
if (!firestoreHostname || !firestorePort || !authHostname || !authPort) throw new Error("Emulator endpoint format is invalid.");

const projectId = "appliedyet-prod";
const runId = Date.now();
const userEmail = `status-${runId}@example.test`;
const otherEmail = `status-other-${runId}@example.test`;
const password = "integration-test-password";

async function createClient(name: string, email: string) {
  const app = initializeApp({ apiKey: "integration-test", authDomain: "localhost", projectId }, name);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  connectAuthEmulator(auth, `http://${authHostname}:${authPort}`, { disableWarnings: true });
  const credential = await createUserWithEmailAndPassword(auth, email, password);
  const firestore = getFirestore(app);
  connectFirestoreEmulator(firestore, firestoreHostname, Number(firestorePort));
  return { app, uid: credential.user.uid, firestore };
}

const owner = await createClient(`status-owner-${runId}`, userEmail);
const other = await createClient(`status-other-${runId}`, otherEmail);
const now = Timestamp.now();
function applicationRef(id: string) {
  return doc(owner.firestore, "users", owner.uid, "applications", id);
}
async function seed(id: string, status: string, fields: Record<string, unknown> = {}) {
  const ref = applicationRef(id);
  await setDoc(ref, {
    source: "linkedin", externalJobId: id, company: "Affirm", title: "Engineer", location: "Remote",
    url: `https://linkedin.example/jobs/${id}`, status, appliedAt: now, createdAt: now, updatedAt: now, ...fields,
  });
  return ref;
}

console.log("Running application status transaction emulator integration tests...");
try {
  const interviewRef = await seed(`interview-${runId}`, "applied", { firstResponseAt: null, interviewAt: null, rejectedAt: null });
  await Promise.all([
    updateApplicationStatusTransaction(owner.firestore, interviewRef, "interview"),
    updateApplicationStatusTransaction(owner.firestore, interviewRef, "interview"),
  ]);
  let saved = (await getDoc(interviewRef)).data()!;
  assert.equal(saved.status, "interview");
  assert.ok(saved.firstResponseAt instanceof Timestamp);
  assert.ok(saved.interviewAt instanceof Timestamp);
  assert.ok((saved.firstResponseAt as Timestamp).isEqual(saved.interviewAt as Timestamp), "one server timestamp is shared by the transition event fields");
  const firstResponse = saved.firstResponseAt as Timestamp;
  const interviewAt = saved.interviewAt as Timestamp;
  await updateApplicationStatusTransaction(owner.firestore, interviewRef, "interview");
  saved = (await getDoc(interviewRef)).data()!;
  assert.ok((saved.firstResponseAt as Timestamp).isEqual(firstResponse), "repeated same-status writes preserve first response time");
  assert.ok((saved.interviewAt as Timestamp).isEqual(interviewAt), "repeated same-status writes preserve interview time");
  await updateDoc(interviewRef, { company: "Affirm Updated", updatedAt: serverTimestamp() });
  saved = (await getDoc(interviewRef)).data()!;
  assert.ok((saved.interviewAt as Timestamp).isEqual(interviewAt), "ordinary metadata updates leave analytics timestamps untouched");

  const rejectedRef = await seed(`rejected-${runId}`, "applied");
  await updateApplicationStatusTransaction(owner.firestore, rejectedRef, "rejected");
  const rejected = (await getDoc(rejectedRef)).data()!;
  assert.ok(rejected.firstResponseAt instanceof Timestamp);
  assert.ok(rejected.rejectedAt instanceof Timestamp);
  assert.equal(rejected.interviewAt, undefined);
  assert.ok((rejected.firstResponseAt as Timestamp).isEqual(rejected.rejectedAt as Timestamp));

  const postInterviewRef = await seed(`post-interview-${runId}`, "interview", {
    firstResponseAt: now, interviewAt: now, rejectedAt: null,
  });
  await updateApplicationStatusTransaction(owner.firestore, postInterviewRef, "rejected_after_interview");
  const postInterview = (await getDoc(postInterviewRef)).data()!;
  assert.ok((postInterview.firstResponseAt as Timestamp).isEqual(now));
  assert.ok((postInterview.interviewAt as Timestamp).isEqual(now));
  assert.ok(postInterview.rejectedAt instanceof Timestamp);
  assert.ok((postInterview.rejectedAt as Timestamp).isEqual(postInterview.updatedAt as Timestamp));

  const otherUserRef = doc(other.firestore, "users", owner.uid, "applications", `interview-${runId}`);
  await assert.rejects(() => updateApplicationStatusTransaction(other.firestore, otherUserRef, "rejected"));
  const ownerAfterCrossAccountAttempt = (await getDoc(interviewRef)).data()!;
  assert.equal(ownerAfterCrossAccountAttempt.status, "interview", "another authenticated user cannot mutate the owner document");
  console.log("Application status transaction emulator integration tests passed.");
} finally {
  await Promise.all([deleteApp(owner.app), deleteApp(other.app)]);
}
