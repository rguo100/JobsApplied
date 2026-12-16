import assert from "node:assert/strict";
import { initializeApp, deleteApp } from "firebase/app";
import { initializeAuth, inMemoryPersistence, connectAuthEmulator, createUserWithEmailAndPassword } from "firebase/auth";
import { connectFirestoreEmulator, collection, doc, getDoc, getDocs, getFirestore, setDoc } from "firebase/firestore/lite";
import { persistVerifiedHistoricalLinkedInAssociation, setAtsJobRepositoryTestContext } from "../atsJobService";

const host = process.env.FIRESTORE_EMULATOR_HOST; const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!host || !authHost) throw new Error("Emulator hosts required");
const [fh, fp] = host.split(":"); const [ah, ap] = authHost.split(":");
const app = initializeApp({ apiKey: "test", projectId: "appliedyet-prod", authDomain: "localhost" }, `backfill-${Date.now()}`);
const auth = initializeAuth(app, { persistence: inMemoryPersistence }); connectAuthEmulator(auth, `http://${ah}:${ap}`, { disableWarnings: true });
const credential = await createUserWithEmailAndPassword(auth, `backfill-${Date.now()}@example.test`, "password123");
const db = getFirestore(app); connectFirestoreEmulator(db, fh, Number(fp)); setAtsJobRepositoryTestContext({ firestore: db });
const otherApp = initializeApp({ apiKey: "test", projectId: "appliedyet-prod", authDomain: "localhost" }, `backfill-other-${Date.now()}`);
const otherAuth = initializeAuth(otherApp, { persistence: inMemoryPersistence }); connectAuthEmulator(otherAuth, `http://${ah}:${ap}`, { disableWarnings: true });
await createUserWithEmailAndPassword(otherAuth, `backfill-other-${Date.now()}@example.test`, "password123");
const otherDb = getFirestore(otherApp); connectFirestoreEmulator(otherDb, fh, Number(fp));
const uid = credential.user.uid, posting = "4499495346", appId = `legacy_${posting}`, ats = "greenhouse:affirm:8208526003", url = "https://job-boards.greenhouse.io/affirm/jobs/8208526003";
const ref = doc(db, "users", uid, "applications", appId);
const original = { source: "linkedin", externalJobId: posting, company: "Affirm", title: "Edge", location: "Remote", url: `https://www.linkedin.com/jobs/view/${posting}/`, status: "applied", appliedAt: { seconds: 1, nanoseconds: 0 }, createdAt: { seconds: 2, nanoseconds: 0 }, updatedAt: { seconds: 2, nanoseconds: 0 }, custom: "preserve" };
try {
  await setDoc(ref, original);
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: appId, linkedInPostingId: posting, atsJobId: ats, canonicalUrl: url }), "PERSISTED");
  const updated = (await getDoc(ref)).data()!; assert.equal(updated.status, "applied"); assert.deepEqual(updated.appliedAt, original.appliedAt); assert.deepEqual(updated.createdAt, original.createdAt); assert.equal(updated.url, original.url); assert.equal(updated.custom, "preserve"); assert.equal(updated.atsJobId, ats);
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: appId, linkedInPostingId: posting, atsJobId: ats, canonicalUrl: url }), "ALREADY_LINKED");
  const ashbyPosting = "4499495347", ashbyAppId = `legacy_${ashbyPosting}`, ashbyAts = "ashby:baseten:fb886b59-fdc3-4315-a9b3-c49808bcd2ce", ashbyUrl = "https://jobs.ashbyhq.com/baseten/fb886b59-fdc3-4315-a9b3-c49808bcd2ce";
  await setDoc(doc(db, "users", uid, "applications", ashbyAppId), { ...original, externalJobId: ashbyPosting });
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: ashbyAppId, linkedInPostingId: ashbyPosting, atsJobId: ashbyAts, canonicalUrl: ashbyUrl }), "PERSISTED");
  assert.equal((await getDoc(doc(db, "users", uid, "applications", ashbyAppId))).data()!.atsProvider, "ashby");
  for (const [provider, providerPosting, providerId, providerUrl] of [
    ["careerpuck", "4499495348", "careerpuck:lyft:86935000002", "https://app.careerpuck.com/job-board/lyft/job/86935000002"],
    ["lever", "4499495349", "lever:acme:fb886b59-fdc3-4315-a9b3-c49808bcd2ce", "https://jobs.lever.co/acme/fb886b59-fdc3-4315-a9b3-c49808bcd2ce"],
  ] as const) {
    const providerAppId = `legacy_${providerPosting}`;
    await setDoc(doc(db, "users", uid, "applications", providerAppId), { ...original, externalJobId: providerPosting });
    assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: providerAppId, linkedInPostingId: providerPosting, atsJobId: providerId, canonicalUrl: providerUrl }), "PERSISTED", `${provider} persistence`);
    assert.equal((await getDoc(doc(db, "users", uid, "applications", providerAppId))).data()!.atsProvider, provider);
  }
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: "missing", linkedInPostingId: posting, atsJobId: ats, canonicalUrl: url }), "APPLICATION_NOT_FOUND");
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: appId, linkedInPostingId: "1", atsJobId: ats, canonicalUrl: url }), "STALE_EVIDENCE");
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: appId, linkedInPostingId: posting, atsJobId: "greenhouse:affirm:bad", canonicalUrl: url }), "INVALID_EVIDENCE");
  // Existing reverse association is enriched append-only, not replaced.
  const enrichmentId = "legacy_enrich", enrichmentPosting = "4483692537", enrichmentAts = "greenhouse:affirm:8016932003", enrichmentUrl = "https://job-boards.greenhouse.io/affirm/jobs/8016932003";
  await setDoc(doc(db, "users", uid, "applications", enrichmentId), { ...original, externalJobId: enrichmentPosting });
  await setDoc(doc(db, "users", uid, "atsJobs", encodeURIComponent(enrichmentAts)), { atsJobId: enrichmentAts, provider: "greenhouse", boardToken: "affirm", jobId: "8016932003", canonicalUrl: enrichmentUrl, company: "Affirm", title: "Existing", linkedInPostingIds: ["other"], createdAt: new Date(), updatedAt: new Date() });
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: enrichmentId, linkedInPostingId: enrichmentPosting, atsJobId: enrichmentAts, canonicalUrl: enrichmentUrl }), "PERSISTED");
  assert.deepEqual((await getDoc(doc(db, "users", uid, "atsJobs", encodeURIComponent(enrichmentAts)))).data()!.linkedInPostingIds.sort(), ["other", enrichmentPosting].sort());
  // Pre-existing contradictory reverse entries are detected before write.
  const conflictId = "legacy_reverse", conflictPosting = "4434117082";
  await setDoc(doc(db, "users", uid, "applications", conflictId), { ...original, externalJobId: conflictPosting });
  for (const jobId of ["7000000001", "7000000002"]) await setDoc(doc(db, "users", uid, "atsJobs", encodeURIComponent(`greenhouse:affirm:${jobId}`)), { atsJobId: `greenhouse:affirm:${jobId}`, provider: "greenhouse", boardToken: "affirm", jobId, canonicalUrl: `https://job-boards.greenhouse.io/affirm/jobs/${jobId}`, company: "", title: "", linkedInPostingIds: [conflictPosting], createdAt: new Date(), updatedAt: new Date() });
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: conflictId, linkedInPostingId: conflictPosting, atsJobId: ats, canonicalUrl: url }), "CONFLICT");
  // Concurrent same identity is idempotent; concurrent different identities commits one only.
  const concurrentId = "legacy_concurrent", concurrentPosting = "4489516909";
  await setDoc(doc(db, "users", uid, "applications", concurrentId), { ...original, externalJobId: concurrentPosting });
  const same = await Promise.all([persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: concurrentId, linkedInPostingId: concurrentPosting, atsJobId: ats, canonicalUrl: url }), persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: concurrentId, linkedInPostingId: concurrentPosting, atsJobId: ats, canonicalUrl: url })]);
  assert.ok(same.includes("PERSISTED") && same.every((x) => x === "PERSISTED" || x === "ALREADY_LINKED"));
  const competingId = "legacy_competing", competingPosting = "4400000001", otherAts = "greenhouse:affirm:7000000003", otherUrl = "https://job-boards.greenhouse.io/affirm/jobs/7000000003";
  await setDoc(doc(db, "users", uid, "applications", competingId), { ...original, externalJobId: competingPosting });
  const competing = await Promise.all([persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: competingId, linkedInPostingId: competingPosting, atsJobId: ats, canonicalUrl: url }), persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: competingId, linkedInPostingId: competingPosting, atsJobId: otherAts, canonicalUrl: otherUrl })]);
  assert.equal(competing.filter((x) => x === "PERSISTED").length, 1); assert.equal(competing.filter((x) => x === "CONFLICT").length, 1);
  assert.ok([ats, otherAts].includes((await getDoc(doc(db, "users", uid, "applications", competingId))).data()!.atsJobId));
  // A separately authenticated emulator user cannot transact against this
  // user's namespace; the persistence API must not turn that rejection into
  // a false PERSISTED result or create any new application documents.
  const applicationCountBeforeDeniedTransaction = (await getDocs(collection(db, "users", uid, "applications"))).size;
  setAtsJobRepositoryTestContext({ firestore: otherDb });
  assert.equal(await persistVerifiedHistoricalLinkedInAssociation(uid, { documentId: appId, linkedInPostingId: posting, atsJobId: ats, canonicalUrl: url }), "FAILED");
  setAtsJobRepositoryTestContext({ firestore: db });
  assert.equal((await getDocs(collection(db, "users", uid, "applications"))).size, applicationCountBeforeDeniedTransaction, "a failed transaction creates no application documents");
  assert.equal(applicationCountBeforeDeniedTransaction, 8, "backfill creates no additional application documents");
  assert.equal((await getDocs(collection(db, "users", uid, "submissionAttempts"))).size, 0, "backfill creates no submission attempts");
  console.log("Historical ATS backfill emulator integration tests passed.");
} finally { setAtsJobRepositoryTestContext(null); await deleteApp(otherApp); await deleteApp(app); }
