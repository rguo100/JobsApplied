import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, inMemoryPersistence, initializeAuth } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, Timestamp } from "firebase/firestore/lite";
import { createApplicationStatusResponse } from "../../background/applicationStatusResponse";
import { isPopupApplicationTracked } from "../../components/popupApplicationState";
import { deriveApplicationTrackingState } from "../../content/widget/applicationTrackingState";
import { getApplicationDocId, type ApplicationDocument, type ApplicationStatus } from "../../types/application";
import { resolveApplicationStatus } from "../applicationStatusResolver";
import { deduplicateVerifiedAtsApplications } from "../../dashboard/utils/dashboardFilter";
import { getCanonicalApplicationContext, linkLinkedInPostingToAtsJob, setAtsJobRepositoryTestContext, type AtsRepositoryOperation } from "../atsJobService";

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
function enterpriseLikeApplication(documentId: string, source: ApplicationDocument["source"], externalJobId: string, status: ApplicationStatus, appliedAt: Timestamp): ApplicationDocument {
  return {
    documentId, source, externalJobId, company: "Affirm", title: "Software Engineer II - Enterprise IAM",
    location: "Remote", url: source === "greenhouse"
      ? "https://job-boards.greenhouse.io/affirm/jobs/8016932003"
      : `https://www.linkedin.com/jobs/view/${externalJobId}/`,
    status, appliedAt, createdAt: appliedAt, updatedAt: appliedAt,
  };
}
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

  const resolution = await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: requestedPostingId, atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/7785814003", atsCanonicalForExternalJobId: requestedPostingId });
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

  const initialCanonicalOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => initialCanonicalOperations.push(operation) });
  await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: requestedPostingId, atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/7785814003", atsCanonicalForExternalJobId: requestedPostingId });
  assert.equal(initialCanonicalOperations.filter((operation) => operation.kind === "document-read" || operation.kind === "query-read").length, 1,
    "local canonical resolution performs one applications query and skips direct and historical lookups");
  assert.equal(initialCanonicalOperations.some((operation) => operation.path?.includes("atsJobs") || operation.path?.includes(":documentId-in:")), false);
  const repeatedTrackedPostingReads = initialCanonicalOperations.filter((operation) =>
    operation.kind === "document-read" && ["linkedin_4449155906", "linkedin_4449167417"].some((id) => operation.path?.endsWith(`/applications/${id}`))
  );
  assert.equal(repeatedTrackedPostingReads.length, 0, "canonical query results are not exact-read again");

  // Regression: a direct Greenhouse application is returned by both the
  // direct ATS lookup and the canonical atsJobId query. It must not be
  // misclassified as contradictory merely because it is not a LinkedIn row.
  const rejectedIdentity = "greenhouse:affirm:8016932003";
  const rejectedPostingIds = [
    "4483690828", "4483687955", "4483688948", "4483805107", "4483803170", "4483805099",
    "4483808059", "4483689877", "4483692537", "4483691535", "4483697618",
  ];
  const rejectedTargetPostingId = "4483691535";
  const rejectedAtsDocumentId = encodeURIComponent(rejectedIdentity);
  const rejectedAppliedAt = Timestamp.fromDate(new Date("2026-11-25T02:11:15.000Z"));
  const linkedAppliedAt = Timestamp.fromDate(new Date("2026-10-29T17:33:08.000Z"));
  const linkedMetadataUpdatedAt = Timestamp.fromDate(new Date("2026-12-12T05:29:17.000Z"));
  await setDoc(doc(firestore, "users", uid, "atsJobs", rejectedAtsDocumentId), {
    atsJobId: rejectedIdentity,
    provider: "greenhouse",
    boardToken: "affirm",
    jobId: "8016932003",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
    company: "Affirm",
    title: "Software Engineer II - Enterprise IAM",
    linkedInPostingIds: rejectedPostingIds,
    createdAt: now,
    updatedAt: now,
  });

  const directGreenhouseDocumentId = getApplicationDocId("greenhouse", rejectedIdentity);
  assert.equal(directGreenhouseDocumentId, "greenhouse_greenhouse_affirm_8016932003");
  await setDoc(doc(firestore, "users", uid, "applications", directGreenhouseDocumentId), {
    source: "greenhouse",
    externalJobId: rejectedIdentity,
    company: "Affirm",
    title: "Software Engineer II - Enterprise IAM",
    location: "Remote",
    url: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
    status: "rejected",
    appliedAt: rejectedAppliedAt,
    createdAt: rejectedAppliedAt,
    updatedAt: rejectedAppliedAt,
    trackingVersion: 2,
    atsJobId: rejectedIdentity,
    atsProvider: "greenhouse",
    atsUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
  });
  await setDoc(doc(firestore, "users", uid, "applications", "linkedin_4483692537"), {
    source: "linkedin",
    externalJobId: "4483692537",
    company: "Affirm",
    title: "Software Engineer II - Enterprise IAM",
    location: "Toronto, ON",
    url: "https://www.linkedin.com/jobs/view/4483692537/",
    status: "applied",
    appliedAt: linkedAppliedAt,
    createdAt: linkedAppliedAt,
    updatedAt: linkedMetadataUpdatedAt,
    trackingVersion: 2,
    atsJobId: rejectedIdentity,
    atsProvider: "greenhouse",
    atsUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
  });

  const canonicalOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => canonicalOperations.push(operation) });
  const rejectedResolution = await resolveApplicationStatus(uid, {
    source: "linkedin",
    externalJobId: rejectedTargetPostingId,
    atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003",
    atsCanonicalForExternalJobId: rejectedTargetPostingId,
  });
  assert.equal(rejectedResolution.kind, "canonical");
  assert.equal(canonicalOperations.length, 1, "canonical lookup uses only the applications metadata query");
  assert.equal(canonicalOperations.some((operation) => operation.path?.includes("atsJobs") || operation.path?.includes(":documentId-in:")), false);
  assert.equal(rejectedResolution.status, "rejected");
  assert.equal(rejectedResolution.applications.length, 2);
  assert.deepEqual(rejectedResolution.applications.map((application) => application.status).sort(), ["applied", "rejected"]);
  assert.equal(canonicalOperations.filter((operation) => operation.path?.includes(":atsJobId")).length, 1,
    "the 11-posting fixture requires the same single query as a one-posting identity");

  // Historical records without atsJobId are intentionally outside canonical
  // lookup. Existing documents remain unchanged and no association fallback runs.
  const legacyPostingId = "legacy-linked-without-metadata";
  const legacyIdentity = "greenhouse:affirm:999001";
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(legacyIdentity)), {
    atsJobId: legacyIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999001",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999001",
    company: "Affirm", title: "Synthetic legacy linkage",
    linkedInPostingIds: [legacyPostingId], createdAt: now, updatedAt: now,
  });
  await setDoc(doc(firestore, "users", uid, "applications", getApplicationDocId("linkedin", legacyPostingId)), {
    ...enterpriseLikeApplication(getApplicationDocId("linkedin", legacyPostingId), "linkedin", legacyPostingId, "interview", now),
  });
  const legacyOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => legacyOperations.push(operation) });
  const legacyContext = await getCanonicalApplicationContext(uid, legacyIdentity);
  assert.equal(legacyContext.kind, "complete");
  if (legacyContext.kind !== "complete") throw new Error("Expected complete context for the legacy linked application.");
  assert.deepEqual(legacyContext.applications, []);
  assert.equal(legacyOperations.length, 1);
  assert.equal(legacyOperations.some((operation) => operation.path?.includes("atsJobs") || operation.path?.includes(":documentId-in:")), false);

  // No fallback query is issued when the metadata query already returns every
  // LinkedIn candidate. This path also proves duplicate association IDs are
  // deduplicated before batching.
  const duplicateIdentity = "greenhouse:affirm:999002";
  const duplicatePostingId = "duplicate-linked-candidate";
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(duplicateIdentity)), {
    atsJobId: duplicateIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999002",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999002",
    company: "Affirm", title: "Synthetic duplicate linkage",
    linkedInPostingIds: [duplicatePostingId, duplicatePostingId], createdAt: now, updatedAt: now,
  });
  await setDoc(doc(firestore, "users", uid, "applications", getApplicationDocId("linkedin", duplicatePostingId)), {
    ...enterpriseLikeApplication(getApplicationDocId("linkedin", duplicatePostingId), "linkedin", duplicatePostingId, "applied", now),
    atsJobId: duplicateIdentity, atsProvider: "greenhouse",
  });
  const duplicateOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => duplicateOperations.push(operation) });
  const duplicateContext = await getCanonicalApplicationContext(uid, duplicateIdentity);
  assert.equal(duplicateContext.kind, "complete");
  assert.equal(duplicateOperations.length, 1, "associated posting count does not affect canonical lookup operations");

  const emptyFallbackIdentity = "greenhouse:affirm:999003";
  const emptyFallbackAppId = getApplicationDocId("greenhouse", emptyFallbackIdentity);
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(emptyFallbackIdentity)), {
    atsJobId: emptyFallbackIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999003",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999003",
    company: "Affirm", title: "Synthetic empty fallback",
    linkedInPostingIds: [], createdAt: now, updatedAt: now,
  });
  await setDoc(doc(firestore, "users", uid, "applications", emptyFallbackAppId), {
    ...enterpriseLikeApplication(emptyFallbackAppId, "greenhouse", emptyFallbackIdentity, "applied", now),
    atsJobId: emptyFallbackIdentity, atsProvider: "greenhouse",
  });
  const emptyFallbackOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => emptyFallbackOperations.push(operation) });
  const emptyFallbackContext = await getCanonicalApplicationContext(uid, emptyFallbackIdentity);
  assert.equal(emptyFallbackContext.kind, "complete");
  assert.equal(emptyFallbackOperations.length, 1, "canonical resolution issues only the canonical application query");

  const malformedIdentity = "greenhouse:affirm:999000";
  const malformedPostingId = "malformed-linked-posting";
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(malformedIdentity)), {
    atsJobId: malformedIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999000",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999000",
    company: "Affirm", title: "Synthetic malformed linked record",
    linkedInPostingIds: [malformedPostingId], createdAt: now, updatedAt: now,
  });
  await setDoc(doc(firestore, "users", uid, "applications", getApplicationDocId("linkedin", malformedPostingId)), {
    source: "web", externalJobId: "unrelated", status: "applied", appliedAt: now, createdAt: now, updatedAt: now,
    atsJobId: malformedIdentity, atsProvider: "greenhouse",
  });
  const malformedContext = await getCanonicalApplicationContext(uid, malformedIdentity);
  assert.equal(malformedContext.kind, "incomplete", "a returned deterministic candidate with contradictory posting identity is blocked");

  const contradictoryIdentity = "greenhouse:affirm:999004";
  const contradictoryPostingId = "contradictory-metadata-posting";
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(contradictoryIdentity)), {
    atsJobId: contradictoryIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999004",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999004",
    company: "Affirm", title: "Synthetic contradictory metadata",
    linkedInPostingIds: [contradictoryPostingId], createdAt: now, updatedAt: now,
  });
  await setDoc(doc(firestore, "users", uid, "applications", getApplicationDocId("linkedin", contradictoryPostingId)), {
    ...enterpriseLikeApplication(getApplicationDocId("linkedin", contradictoryPostingId), "linkedin", contradictoryPostingId, "applied", now),
    atsJobId: contradictoryIdentity, atsProvider: "ashby",
  });
  const contradictoryContext = await getCanonicalApplicationContext(uid, contradictoryIdentity);
  assert.equal(contradictoryContext.kind, "incomplete", "canonical metadata with a contradictory provider remains blocked");

  // More associated posting IDs do not add canonical status operations.
  const batchIdentity = "greenhouse:affirm:999005";
  const batchPostingIds = Array.from({ length: 31 }, (_, index) => `batch-posting-${String(index).padStart(2, "0")}`);
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(batchIdentity)), {
    atsJobId: batchIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999005",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999005",
    company: "Affirm", title: "Synthetic chunked fallback",
    linkedInPostingIds: [...batchPostingIds, batchPostingIds[0], batchPostingIds[1]], createdAt: now, updatedAt: now,
  });
  const batchOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => batchOperations.push(operation) });
  const batchContext = await getCanonicalApplicationContext(uid, batchIdentity);
  assert.equal(batchContext.kind, "complete");
  assert.equal(batchOperations.length, 1);
  assert.equal(batchOperations.some((operation) => operation.path?.includes("atsJobs") || operation.path?.includes(":documentId-in:")), false);

  const overLimitIdentity = "greenhouse:affirm:999006";
  await setDoc(doc(firestore, "users", uid, "atsJobs", encodeURIComponent(overLimitIdentity)), {
    atsJobId: overLimitIdentity, provider: "greenhouse", boardToken: "affirm", jobId: "999006",
    canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/999006",
    company: "Affirm", title: "Synthetic over-limit fallback",
    linkedInPostingIds: Array.from({ length: 51 }, (_, index) => `over-limit-${String(index).padStart(2, "0")}`), createdAt: now, updatedAt: now,
  });
  const overLimitOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => overLimitOperations.push(operation) });
  const overLimitContext = await getCanonicalApplicationContext(uid, overLimitIdentity);
  assert.equal(overLimitContext.kind, "complete", "association posting limits do not affect ordinary canonical lookup");
  assert.equal(overLimitOperations.length, 1);

  const failedBatchOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({
    firestore,
    onOperation: (operation) => { failedBatchOperations.push(operation); throw Object.assign(new Error("synthetic canonical query failure"), { code: "unavailable" }); },
  });
  const failedBatchContext = await getCanonicalApplicationContext(uid, batchIdentity);
  assert.equal(failedBatchContext.kind, "error", "a failed batch query cannot become a complete or Not Applied result");
  assert.equal(failedBatchOperations.length, 1, "canonical query failure is not retried as fallback reads");

  for (const postingId of rejectedPostingIds) {
    const expectedExisting = postingId === "4483692537";
    assert.equal((await getDoc(doc(firestore, "users", uid, "applications", `linkedin_${postingId}`))).exists(), expectedExisting,
      expectedExisting ? "the single known LinkedIn application remains present" : "the other associated postings have no application document");
  }
  assert.equal(rejectedResolution.status, "rejected");
  assert.equal(rejectedResolution.applications.length, 2);
  assert.equal(rejectedResolution.application, undefined, "two source documents do not select an arbitrary mutation target");
  assert.equal(rejectedResolution.authoritativeDocumentId, undefined);
  assert.equal(rejectedResolution.uniqueMutationTarget, false);

  const rejectedResponse = createApplicationStatusResponse("linkedin", rejectedTargetPostingId, rejectedResolution);
  assert.equal(rejectedResponse.type, "APPLICATION_DATA");
  if (rejectedResponse.type !== "APPLICATION_DATA") throw new Error("Inherited rejected status was not delivered as application data.");
  assert.equal(rejectedResponse.resolvedStatus, "rejected");
  assert.equal(rejectedResponse.canonicalInherited, true);
  assert.equal(rejectedResponse.safeMutation, false);
  const rejectedWidgetState = deriveApplicationTrackingState(rejectedResponse.application, {
    status: rejectedResponse.resolvedStatus,
    appliedAt: rejectedResponse.resolvedAppliedAt,
    canonicalInherited: rejectedResponse.canonicalInherited,
  });
  assert.equal(rejectedWidgetState.mode, "applied");
  assert.equal(rejectedWidgetState.displayStatus, "rejected");
  assert.equal(rejectedWidgetState.canonicalInherited, true);
  assert.equal(isPopupApplicationTracked(rejectedResponse.application, rejectedResponse.canonicalInherited, rejectedResponse.resolvedStatus), true);
  assert.equal((await getDoc(doc(firestore, "users", uid, "applications", `linkedin_${rejectedTargetPostingId}`))).exists(), false);

  const observedOperations: AtsRepositoryOperation[] = [];
  setAtsJobRepositoryTestContext({ firestore, onOperation: (operation) => observedOperations.push(operation) });
  // Oshawa has a direct LinkedIn record whose stored status remains Applied,
  // while canonical display status is Rejected. Its direct snapshot is reused
  // as one member of the canonical query result, not read a second time.
  observedOperations.length = 0;
  const oshawaResolution = await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: "4483692537" });
  assert.equal(oshawaResolution.kind, "direct");
  if (oshawaResolution.kind !== "direct") throw new Error("Expected the Oshawa direct application result.");
  assert.equal(oshawaResolution.application.status, "applied", "stored source record is preserved");
  assert.equal(oshawaResolution.status, "rejected", "effective status follows canonical lifecycle selection");
  assert.equal(oshawaResolution.canonicalInherited, true);
  assert.equal(oshawaResolution.uniqueMutationTarget, true, "the original direct document identity remains authoritative");
  assert.equal(observedOperations.filter((item) => item.kind === "document-read" || item.kind === "query-read").length, 2,
    "Level 2 reuses one direct read and performs one canonical application query");
  assert.equal(observedOperations.some((item) => item.path?.includes("atsJobs") || item.path?.includes(":documentId-in:")), false);
  const oshawaResponse = createApplicationStatusResponse("linkedin", "4483692537", oshawaResolution);
  assert.equal(oshawaResponse.type, "APPLICATION_DATA");
  if (oshawaResponse.type !== "APPLICATION_DATA") throw new Error("Canonical direct status was not delivered as application data.");
  assert.equal(oshawaResponse.application?.status, "applied", "response retains stored document status");
  assert.equal(oshawaResponse.resolvedStatus, "rejected");
  assert.equal(oshawaResponse.canonicalInherited, true);
  assert.equal(oshawaResponse.safeMutation, false, "a direct record cannot be mutated through a different effective canonical status");
  assert.equal(isPopupApplicationTracked(oshawaResponse.application, oshawaResponse.canonicalInherited, oshawaResponse.resolvedStatus), true);
  const oshawaWidgetState = deriveApplicationTrackingState(oshawaResponse.application, {
    status: oshawaResponse.resolvedStatus,
    appliedAt: oshawaResponse.resolvedAppliedAt,
    canonicalInherited: oshawaResponse.canonicalInherited,
  });
  assert.equal(oshawaWidgetState.displayStatus, "rejected");
  assert.equal(oshawaWidgetState.application?.status, "applied", "widget state retains direct record data separately");
  observedOperations.length = 0;
  const repeatedOshawaResolution = await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: "4483692537" });
  assert.equal(repeatedOshawaResolution.kind, "direct");
  assert.equal(observedOperations.filter((item) => item.kind === "document-read" || item.kind === "query-read").length, 2);

  // Local canonical evidence lets Toronto and Windsor resolve in one query.
  for (const postingId of ["4483688948", rejectedTargetPostingId]) {
    observedOperations.length = 0;
    const result = await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: postingId, atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003", atsCanonicalForExternalJobId: postingId });
    assert.equal(result.kind, "canonical");
    if (result.kind === "canonical") assert.equal(result.status, "rejected");
    assert.equal(observedOperations.filter((item) => item.kind === "document-read" || item.kind === "query-read").length, 1,
      "canonical lookup cost is independent of associated posting count");
  }

  observedOperations.length = 0;
  const greenhousePageResolution = await resolveApplicationStatus(uid, { source: "greenhouse", externalJobId: rejectedIdentity, atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003", atsCanonicalForExternalJobId: rejectedIdentity });
  assert.equal(greenhousePageResolution.kind, "direct");
  if (greenhousePageResolution.kind !== "direct") throw new Error("Expected direct Greenhouse application result.");
  assert.equal(greenhousePageResolution.status, "rejected");
  assert.equal(greenhousePageResolution.canonicalInherited, undefined, "matching direct Greenhouse status stays directly actionable");
  assert.equal(observedOperations.filter((item) => item.kind === "document-read" || item.kind === "query-read").length, 1,
    "locally known Greenhouse identity skips the deterministic direct read");
  const greenhouseResponse = createApplicationStatusResponse("greenhouse", rejectedIdentity, greenhousePageResolution);
  assert.equal(greenhouseResponse.type, "APPLICATION_DATA");
  if (greenhouseResponse.type === "APPLICATION_DATA") assert.equal(greenhouseResponse.safeMutation, true);

  const dashboardRows = deduplicateVerifiedAtsApplications([
    { ...enterpriseLikeApplication(directGreenhouseDocumentId, "greenhouse", rejectedIdentity, "rejected", rejectedAppliedAt), atsJobId: rejectedIdentity, atsProvider: "greenhouse" },
    { ...enterpriseLikeApplication("linkedin_4483692537", "linkedin", "4483692537", "applied", linkedAppliedAt), atsJobId: rejectedIdentity, atsProvider: "greenhouse", updatedAt: linkedMetadataUpdatedAt },
  ]);
  assert.equal(dashboardRows.length, 1);
  assert.equal(dashboardRows[0].status, "rejected", "Dashboard uses the same canonical selector");
  assert.equal(dashboardRows[0].canonicalStatusInherited, true, "Dashboard canonical aggregate does not offer row mutation controls");

  const beforeOshawa = await getDoc(doc(firestore, "users", uid, "applications", "linkedin_4483692537"));
  assert.equal(beforeOshawa.get("status"), "applied");
  assert.equal(beforeOshawa.get("appliedAt").toMillis(), linkedAppliedAt.toMillis());
  assert.equal(beforeOshawa.get("createdAt").toMillis(), linkedAppliedAt.toMillis());
  assert.equal(beforeOshawa.get("updatedAt").toMillis(), linkedMetadataUpdatedAt.toMillis());
  const afterGreenhouse = await getDoc(doc(firestore, "users", uid, "applications", directGreenhouseDocumentId));
  assert.equal(afterGreenhouse.get("status"), "rejected");
  assert.equal(afterGreenhouse.get("appliedAt").toMillis(), rejectedAppliedAt.toMillis());
  assert.equal(afterGreenhouse.get("createdAt").toMillis(), rejectedAppliedAt.toMillis());
  assert.equal(afterGreenhouse.get("updatedAt").toMillis(), rejectedAppliedAt.toMillis());

  const ordinaryRef = doc(firestore, "users", uid, "applications", "linkedin_ordinary_unlinked");
  await setDoc(ordinaryRef, { source: "linkedin", externalJobId: "ordinary_unlinked", company: "Example", title: "Engineer", location: "Remote", url: "https://www.linkedin.com/jobs/view/ordinary_unlinked/", status: "applied", appliedAt: now, createdAt: now, updatedAt: now });
  observedOperations.length = 0;
  const ordinaryDirect = await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: "ordinary_unlinked" });
  assert.equal(ordinaryDirect.kind, "direct");
  assert.equal(observedOperations.filter((item) => item.kind === "document-read" || item.kind === "query-read").length, 1,
    "ordinary direct applications without canonical metadata retain the one-read fast path");

  observedOperations.length = 0;
  const directGreenhousePath = `users/${uid}/applications/${directGreenhouseDocumentId}`;
  await resolveApplicationStatus(uid, { source: "linkedin", externalJobId: rejectedTargetPostingId, atsCanonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8016932003", atsCanonicalForExternalJobId: rejectedTargetPostingId });
  assert.equal(observedOperations.filter((item) => item.kind === "document-read" && item.path === directGreenhousePath).length, 0,
    "a direct Greenhouse application already returned by the indexed ATS metadata query is not read twice");
  const perResolutionReads = observedOperations.filter((item) => item.kind === "document-read" || item.kind === "query-read").length;
  assert.equal(perResolutionReads, 1, "local canonical resolution executes one application metadata query");

  // Repeating an already complete association must not issue transaction writes
  // or change its update timestamp.
  observedOperations.length = 0;
  const beforeNoop = await getDoc(doc(firestore, "users", uid, "atsJobs", rejectedAtsDocumentId));
  const beforeUpdatedAt = beforeNoop.get("updatedAt");
  const noOpOutcome = await linkLinkedInPostingToAtsJob(uid, rejectedTargetPostingId, {
    atsJobId: rejectedIdentity,
    canonicalUrl: `https://job-boards.greenhouse.io/affirm/jobs/8016932003`,
  });
  assert.equal(noOpOutcome, "already_linked");
  assert.equal(observedOperations.filter((item) => item.kind === "transaction-write").length, 0, "identical association performs zero transaction writes");
  const afterNoop = await getDoc(doc(firestore, "users", uid, "atsJobs", rejectedAtsDocumentId));
  assert.equal(afterNoop.get("updatedAt").toMillis(), beforeUpdatedAt.toMillis(), "no-op association does not wake ATS listeners by changing updatedAt");

  // If the association is already correct but an existing application is
  // missing its verified ATS metadata, only that application is enriched.
  const enrichmentIdentity = rejectedIdentity;
  const enrichmentPosting = rejectedTargetPostingId;
  const enrichmentDoc = rejectedAtsDocumentId;
  const associationBeforeEnrichment = await getDoc(doc(firestore, "users", uid, "atsJobs", enrichmentDoc));
  const associationTimestampBeforeEnrichment = associationBeforeEnrichment.get("updatedAt");
  const enrichmentAppRef = doc(firestore, "users", uid, "applications", `linkedin_${enrichmentPosting}`);
  await setDoc(enrichmentAppRef, { source: "linkedin", externalJobId: enrichmentPosting, company: "Affirm", title: "Software Engineer II - Enterprise IAM", location: "Remote", url: `https://www.linkedin.com/jobs/view/${enrichmentPosting}/`, status: "rejected", appliedAt: now, createdAt: now, updatedAt: now });
  observedOperations.length = 0;
  const enrichmentOutcome = await linkLinkedInPostingToAtsJob(uid, enrichmentPosting, { atsJobId: enrichmentIdentity, canonicalUrl: `https://job-boards.greenhouse.io/affirm/jobs/8016932003` });
  assert.equal(enrichmentOutcome, "linked");
  assert.equal(observedOperations.filter((item) => item.kind === "transaction-write").length, 1, "only missing application metadata is written");
  const enriched = await getDoc(enrichmentAppRef);
  assert.equal(enriched.get("atsJobId"), enrichmentIdentity);
  assert.equal(enriched.get("status"), "rejected");
  assert.equal(enriched.get("appliedAt").toMillis(), now.toMillis());
  assert.equal(enriched.get("createdAt").toMillis(), now.toMillis());
  const unchangedAssociation = await getDoc(doc(firestore, "users", uid, "atsJobs", enrichmentDoc));
  assert.equal(unchangedAssociation.get("updatedAt").toMillis(), associationTimestampBeforeEnrichment.toMillis(), "application enrichment does not rewrite the correct ATS association");

  console.log("Canonical cross-post status resolver emulator integration test passed.");
} finally {
  setAtsJobRepositoryTestContext(null);
  await deleteApp(app);
}
