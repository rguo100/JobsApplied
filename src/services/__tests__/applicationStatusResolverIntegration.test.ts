import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, inMemoryPersistence, initializeAuth } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, Timestamp } from "firebase/firestore/lite";
import { createApplicationStatusResponse } from "../../background/applicationStatusResponse";
import { isPopupApplicationTracked } from "../../components/popupApplicationState";
import { deriveApplicationTrackingState } from "../../content/widget/applicationTrackingState";
import { resolveApplicationStatus } from "../applicationStatusResolver";
import { setAtsJobRepositoryTestContext } from "../atsJobService";

const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!firestoreHost || !authHost) throw new Error("Integration tests require FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST.");
const [firestoreHostname, firestorePort] = firestoreHost.split(":");
const [authHostname, authPort] = authHost.split(":");
if (!firestoreHostname || !firestorePort || !authHostname || !authPort) throw new Error("Emulator endpoint format is invalid.");

const runId = Date.now();
const app = initializeApp({ apiKey: "integration-test", authDomain: "localhost", projectId: "appliedyet-prod" }, `cross-post-status-${runId}`);
const auth = initializeAuth(app, { persistence: inMemoryPersistence });
connectAuthEmulator(auth, `http://${authHostname}:${authPort}`, { disableWarnings: true });
const credential = await createUserWithEmailAndPassword(auth, `cross-post-${runId}@example.test`, "integration-test-password");
const firestore = getFirestore(app);
connectFirestoreEmulator(firestore, firestoreHostname, Number(firestorePort));

const uid = credential.user.uid;
const canonicalId = "greenhouse:affirm:7785814003";
const atsDocumentId = encodeURIComponent(canonicalId);
const requestedPostingId = "4449162447";
const linkedPostingIds = ["4449155906", requestedPostingId, "4449167417"];
const now = Timestamp.now();
setAtsJobRepositoryTestContext({ firestore });

console.log("Running production-shape canonical cross-post status resolver emulator integration test...");
try {
  await setDoc(doc(firestore, "users", uid, "atsJobs", atsDocumentId), {
    atsJobId: canonicalId,
    provider: "greenhouse",
    boardToken: "affirm",
    jobId: "7785814003",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/7785814003",
    company: "Affirm",
    title: "Senior Software Engineer, Backend (Batch Infra)",
    linkedInPostingIds: linkedPostingIds,
    createdAt: now,
    updatedAt: now,
  });

  for (const postingId of ["4449155906", "4449167417"]) {
    await setDoc(doc(firestore, "users", uid, "applications", `linkedin_${postingId}`), {
      source: "linkedin",
      externalJobId: postingId,
      company: "Affirm",
      title: "Senior Software Engineer, Backend (Batch Infra)",
      location: "Remote",
      url: `https://www.linkedin.com/jobs/view/${postingId}/`,
      status: "applied",
      appliedAt: now,
      createdAt: now,
      updatedAt: now,
      atsJobId: canonicalId,
      atsProvider: "greenhouse",
    });
  }

  const targetRef = doc(firestore, "users", uid, "applications", `linkedin_${requestedPostingId}`);
  assert.equal((await getDoc(targetRef)).exists(), false, "the selected posting has no direct application document");

  const resolution = await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: requestedPostingId });
  if (resolution.kind !== "canonical") throw new Error(`Expected canonical status, received ${resolution.kind}`);
  assert.equal(resolution.kind, "canonical");
  assert.equal(resolution.status, "applied");
  assert.equal(resolution.applications.length, 2, "both existing canonical applications are discovered and deduplicated by document ID");
  assert.equal(resolution.application, undefined, "no arbitrary document is selected as the mutation target");
  assert.equal(resolution.appliedAt, undefined, "no arbitrary applied date is selected");
  assert.equal(resolution.uniqueMutationTarget, false);

  const response = createApplicationStatusResponse("linkedin", requestedPostingId, resolution);
  assert.equal(response.type, "APPLICATION_DATA");
  if (response.type !== "APPLICATION_DATA") throw new Error("Canonical status was not delivered as application data.");
  assert.equal(response.application, null);
  assert.equal(response.resolvedStatus, "applied", "the status survives background message serialization");
  assert.equal(response.safeMutation, false);
  assert.equal(isPopupApplicationTracked(response.application, response.canonicalInherited, response.resolvedStatus), true, "popup treats the verified inherited status as tracked");
  const widgetState = deriveApplicationTrackingState(response.application, {
    status: response.resolvedStatus,
    appliedAt: response.resolvedAppliedAt,
    canonicalInherited: response.canonicalInherited,
  });
  assert.equal(widgetState.mode, "applied", "widget state remains tracked without a sibling document");
  assert.equal(widgetState.displayStatus, "applied");
  assert.equal(widgetState.canonicalInherited, true);
  assert.equal((await getDoc(targetRef)).exists(), false, "resolution creates no application document");

  console.log("Canonical cross-post status resolver emulator integration test passed.");
} finally {
  setAtsJobRepositoryTestContext(null);
  await deleteApp(app);
}
