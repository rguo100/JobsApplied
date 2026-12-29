import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from "firebase/firestore/lite";
import { isFirebaseConfigured } from "../firebase/appConfig";
import { profileDb } from "../firebase/firestore";
import type { Firestore } from "firebase/firestore/lite";
import {
  AtsJob,
  getCanonicalAtsUrl,
  getAtsJobDocumentId,
  isCanonicalAtsUrl,
  parseAtsJobId,
} from "../types/ats";
import { Application, ApplicationDocument, getApplicationDocId } from "../types/application";

const MAX_REVERSE_ASSOCIATIONS = 25;
const MAX_CONTEXT_METADATA_MATCHES = 100;
export type AtsRepositoryOperation = {
  kind: "document-read" | "query-read" | "transaction-read" | "transaction-write";
  path?: string;
  candidateCount?: number;
  returnedDocumentCount?: number;
};
let repositoryTestContext: {
  firestore: Firestore;
  onOperation?: (operation: AtsRepositoryOperation) => void;
} | null = null;
export function setAtsJobRepositoryTestContext(context: {
  firestore: Firestore;
  onOperation?: (operation: AtsRepositoryOperation) => void;
} | null): void { repositoryTestContext = context; }
function recordRepositoryOperation(
  kind: AtsRepositoryOperation["kind"],
  path?: string,
  details: Pick<AtsRepositoryOperation, "candidateCount" | "returnedDocumentCount"> = {},
): AtsRepositoryOperation | undefined {
  if (!repositoryTestContext?.onOperation) return undefined;
  const operation = { kind, path, ...details };
  repositoryTestContext.onOperation(operation);
  return operation;
}

export type LinkedInAtsIdentityResolution =
  | { kind: "resolved"; identity: ReturnType<typeof parseAtsJobId>; atsJob: AtsJob }
  | { kind: "unresolved" }
  | { kind: "conflict"; atsJobIds: string[] }
  | { kind: "incomplete"; reason: string }
  | { kind: "error"; error: Error };

export type CanonicalApplicationContext =
  | {
      kind: "complete";
      identity: ReturnType<typeof parseAtsJobId>;
      atsJob: AtsJob | null;
      applications: ApplicationDocument[];
    }
  | {
      kind: "incomplete";
      identity: ReturnType<typeof parseAtsJobId>;
      atsJob: AtsJob | null;
      applications: ApplicationDocument[];
      reason: string;
    }
  | { kind: "error"; identity: ReturnType<typeof parseAtsJobId>; error: Error };

export interface AtsJobUpsertInput {
  atsJobId: string;
  canonicalUrl?: string;
  company?: string;
  title?: string;
  linkedInPostingIds?: string[];
}

function requireDb(uid: string) {
  if (repositoryTestContext && uid) return repositoryTestContext.firestore;
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }
  return profileDb;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function atsServiceError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function uniquePostingIds(ids: string[] = []): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

function canonicalAtsJobFailedConditions(data: unknown, documentId: string, postingId?: string): string[] {
  if (!data || typeof data !== "object") return ["association_document_not_object"];
  const candidate = data as Partial<AtsJob>;
  const failed: string[] = [];
  if (typeof candidate.atsJobId !== "string") failed.push("ats_job_id_missing_or_invalid");
  let identity: ReturnType<typeof parseAtsJobId> | undefined;
  if (typeof candidate.atsJobId === "string") {
    try { identity = parseAtsJobId(candidate.atsJobId); } catch { failed.push("canonical_ats_id_invalid"); }
  }
  if (typeof candidate.provider !== "string") failed.push("provider_missing_or_invalid");
  if (identity) {
    if (identity.documentId !== documentId) failed.push("association_document_id_mismatch");
    if (candidate.provider !== identity.provider) failed.push("provider_mismatch");
    if (candidate.boardToken !== identity.boardToken) failed.push("tenant_mismatch");
    if (candidate.jobId !== identity.jobId) failed.push("job_id_mismatch");
    if (typeof candidate.canonicalUrl !== "string" || !isCanonicalAtsUrl(identity, candidate.canonicalUrl)) failed.push("canonical_url_mismatch_or_invalid");
  }
  if (!Array.isArray(candidate.linkedInPostingIds)) failed.push("linked_posting_ids_missing_or_invalid");
  else if (postingId !== undefined && !candidate.linkedInPostingIds.includes(postingId)) failed.push("posting_id_not_associated");
  return failed;
}

function isCanonicalAtsJob(data: unknown, documentId: string, postingId?: string): data is AtsJob {
  return canonicalAtsJobFailedConditions(data, documentId, postingId).length === 0;
}

function isLinkedInApplicationForPosting(data: unknown, postingId: string): data is Application {
  if (!data || typeof data !== "object") return false;
  const candidate = data as Partial<Application>;
  return candidate.source === "linkedin" && candidate.externalJobId === postingId;
}

function canonicalApplicationMetadataFailedConditions(data: unknown, documentId: string, atsJobId: string): string[] {
  if (!data || typeof data !== "object") return ["application_document_not_object"];
  const candidate = data as Partial<Application>;
  try {
    const identity = parseAtsJobId(atsJobId);
    const failed: string[] = [];
    if (candidate.atsProvider !== identity.provider) failed.push("ats_provider_mismatch");
    if (candidate.atsJobId !== identity.canonicalId) failed.push("ats_job_id_mismatch");
    if (candidate.atsUrl !== undefined && (typeof candidate.atsUrl !== "string" || !isCanonicalAtsUrl(identity, candidate.atsUrl))) failed.push("ats_url_mismatch");
    if (candidate.source === "linkedin") {
      if (typeof candidate.externalJobId !== "string") failed.push("linkedin_external_job_id_missing_or_invalid");
      else if (documentId !== getApplicationDocId("linkedin", candidate.externalJobId)) failed.push("linkedin_document_id_mismatch");
      return failed;
    }
    // A direct Greenhouse application can also appear in the canonical ATS
    // metadata query. Accept it only at its deterministic source document and
    // when its external identity is the same canonical Greenhouse job.
    if (identity.provider !== "greenhouse") failed.push("direct_greenhouse_identity_used_for_non_greenhouse_provider");
    if (candidate.source !== "greenhouse") failed.push("application_source_unsupported_for_canonical_identity");
    if (candidate.externalJobId !== identity.canonicalId) failed.push("greenhouse_external_job_id_mismatch");
    if (documentId !== getApplicationDocId("greenhouse", identity.canonicalId)) failed.push("greenhouse_document_id_mismatch");
    return failed;
  } catch { return ["canonical_identity_invalid"];
  }
}

function applicationDocument(snapshot: { id: string; data: () => unknown }): ApplicationDocument {
  return { ...(snapshot.data() as Application), documentId: snapshot.id };
}

export function createAtsJobUpsertPayload(
  input: AtsJobUpsertInput,
  existing: AtsJob | null,
  timestamp: unknown
): Record<string, unknown> {
  const identity = parseAtsJobId(input.atsJobId);
  const canonicalUrl = nonEmpty(input.canonicalUrl);
  if (canonicalUrl && !isCanonicalAtsUrl(identity, canonicalUrl)) throw new Error("Canonical ATS URL does not match identity.");
  const incomingIds = uniquePostingIds(input.linkedInPostingIds);
  const existingIds = existing?.linkedInPostingIds || [];

  return {
    atsJobId: identity.canonicalId,
    provider: identity.provider,
    boardToken: identity.boardToken,
    jobId: identity.jobId,
    // Stable identity is authoritative. For career providers whose public URL
    // includes a mutable descriptive slug, retain an already verified URL.
    canonicalUrl: existing?.canonicalUrl ?? canonicalUrl ?? getCanonicalAtsUrl(identity),
    company: nonEmpty(input.company) ?? existing?.company ?? "",
    title: nonEmpty(input.title) ?? existing?.title ?? "",
    linkedInPostingIds: [...new Set([...existingIds, ...incomingIds])],
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
}

export async function getAtsJob(uid: string, atsJobId: string): Promise<AtsJob | null> {
  const firestore = requireDb(uid);
  const identity = parseAtsJobId(atsJobId);
  const snapshot = await getDoc(
    doc(firestore, "users", uid, "atsJobs", identity.documentId)
  );
  return snapshot.exists() ? (snapshot.data() as AtsJob) : null;
}

/** Direct application read used by the MV3 status resolver. Firestore Lite
 * keeps this lookup on the same fetch-compatible transport as ATS identity
 * resolution while preserving the existing owner-scoped document path. */
export async function getApplicationForStatusResolution(
  uid: string,
  source: string,
  externalJobId: string,
): Promise<Application | null> {
  const firestore = requireDb(uid);
  const ref = doc(
    firestore,
    "users",
    uid,
    "applications",
    getApplicationDocId(source, externalJobId),
  );
  recordRepositoryOperation("document-read", ref.path);
  const snapshot = await getDoc(ref);
  return snapshot.exists() ? snapshot.data() as Application : null;
}

export async function upsertAtsJob(uid: string, input: AtsJobUpsertInput): Promise<void> {
  const firestore = requireDb(uid);
  const identity = parseAtsJobId(input.atsJobId);
  const ref = doc(firestore, "users", uid, "atsJobs", identity.documentId);

  await runTransaction(firestore, async (transaction) => {
    const snapshot = await transaction.get(ref);
    const existing = snapshot.exists() ? (snapshot.data() as AtsJob) : null;
    transaction.set(
      ref,
      createAtsJobUpsertPayload(input, existing, serverTimestamp())
    );
  });
}

/**
 * Resolves a LinkedIn posting through the verified ATS association index.
 * This deliberately performs an indexed array-contains query rather than
 * attempting company/title matching or scanning the user's ATS jobs.
 */
export async function resolveLinkedInPostingAtsIdentity(
  uid: string,
  linkedInPostingId: string,
): Promise<LinkedInAtsIdentityResolution> {
  const postingId = linkedInPostingId.trim();
  if (!postingId) return { kind: "unresolved" };

  try {
    const firestore = requireDb(uid);
    recordRepositoryOperation("query-read", `users/${uid}/atsJobs:linkedInPostingIds`);
    const snapshot = await getDocs(query(
      collection(firestore, "users", uid, "atsJobs"),
      where("linkedInPostingIds", "array-contains", postingId),
      limit(MAX_REVERSE_ASSOCIATIONS)
    ));
    if (snapshot.size === MAX_REVERSE_ASSOCIATIONS) {
      return { kind: "incomplete", reason: "Too many ATS associations matched this LinkedIn posting." };
    }

    const valid = snapshot.docs
      .filter((candidate) => isCanonicalAtsJob(candidate.data(), candidate.id, postingId))
      .map((candidate) => candidate.data() as AtsJob);
    if (valid.length !== snapshot.size) {
      return { kind: "incomplete", reason: "An ATS association was malformed or contradictory." };
    }
    if (valid.length === 0) return { kind: "unresolved" };

    const ids = [...new Set(valid.map((candidate) => candidate.atsJobId))];
    if (ids.length !== 1) return { kind: "conflict", atsJobIds: ids.sort() };
    return { kind: "resolved", identity: parseAtsJobId(ids[0]), atsJob: valid[0] };
  } catch (error) {
    return { kind: "error", error: error instanceof Error ? error : new Error("Failed to resolve ATS identity.") };
  }
}

/** Reads only application records carrying this verified canonical identity.
 * Historical association indexes and linked posting IDs are deliberately not
 * part of ordinary status resolution. */
export async function getCanonicalApplicationContext(
  uid: string,
  atsJobId: string,
  preloadedApplication?: ApplicationDocument,
): Promise<CanonicalApplicationContext> {
  const identity = parseAtsJobId(atsJobId);
  try {
    const firestore = requireDb(uid);
    const snapshot = await (recordRepositoryOperation("query-read", `users/${uid}/applications:atsJobId`), getDocs(query(
      collection(firestore, "users", uid, "applications"),
      where("atsJobId", "==", identity.canonicalId),
      limit(MAX_CONTEXT_METADATA_MATCHES),
    )));
    const applications = new Map<string, ApplicationDocument>();
    let invalidMetadata = false;
    for (const candidate of snapshot.docs) {
      if (canonicalApplicationMetadataFailedConditions(candidate.data(), candidate.id, identity.canonicalId).length) {
        invalidMetadata = true;
      } else {
        applications.set(candidate.id, applicationDocument(candidate));
      }
    }
    // A Level 2 direct read is already verified evidence. Reuse it if it has
    // canonical metadata but was not present in this query snapshot.
    if (preloadedApplication) {
      const failures = canonicalApplicationMetadataFailedConditions(preloadedApplication, preloadedApplication.documentId, identity.canonicalId);
      if (failures.length) invalidMetadata = true;
      else applications.set(preloadedApplication.documentId, preloadedApplication);
    }
    if (snapshot.size === MAX_CONTEXT_METADATA_MATCHES) {
      return { kind: "incomplete", identity, atsJob: null, applications: [...applications.values()], reason: "Too many application records matched this ATS identity." };
    }
    if (invalidMetadata) {
      return { kind: "incomplete", identity, atsJob: null, applications: [...applications.values()], reason: "An application had contradictory ATS metadata." };
    }
    return { kind: "complete", identity, atsJob: null, applications: [...applications.values()] };
  } catch (error) {
    return { kind: "error", identity, error: error instanceof Error ? error : new Error("Failed to load canonical application context.") };
  }
}

export async function linkLinkedInPostingToAtsJob(
  uid: string,
  linkedInPostingId: string,
  input: AtsJobUpsertInput
): Promise<"linked" | "already_linked"> {
  const firestore = requireDb(uid);
  const postingId = linkedInPostingId.trim();
  if (!postingId) throw atsServiceError("LinkedIn posting ID is required.", "invalid-argument");

  const identity = parseAtsJobId(input.atsJobId);
  const canonicalUrl = nonEmpty(input.canonicalUrl);
  if (canonicalUrl && !isCanonicalAtsUrl(identity, canonicalUrl)) throw atsServiceError("Canonical ATS URL does not match identity.", "invalid-argument");
  const atsRef = doc(firestore, "users", uid, "atsJobs", identity.documentId);
  const postingRef = doc(
    firestore,
    "users",
    uid,
    "applications",
    getApplicationDocId("linkedin", postingId)
  );

  return runTransaction(firestore, async (transaction) => {
    recordRepositoryOperation("transaction-read", atsRef.path);
    recordRepositoryOperation("transaction-read", postingRef.path);
    // Firestore Lite transaction reads are kept sequential so both snapshots
    // are bound to the same transaction attempt before write decisions.
    const atsSnapshot = await transaction.get(atsRef);
    const postingSnapshot = await transaction.get(postingRef);
    if (atsSnapshot.exists() && !isCanonicalAtsJob(atsSnapshot.data(), atsSnapshot.id)) {
      throw atsServiceError("Stored ATS association is invalid.", "identity-conflict");
    }
    const currentAtsJobId = postingSnapshot.exists() ? postingSnapshot.get("atsJobId") : null;
    if (currentAtsJobId && currentAtsJobId !== identity.canonicalId) {
      throw atsServiceError("LinkedIn posting is already linked to another ATS job.", "identity-conflict");
    }

    const existing = atsSnapshot.exists() ? (atsSnapshot.data() as AtsJob) : null;
    const atsUrl = nonEmpty(input.canonicalUrl);
    if (postingSnapshot.exists()) {
      const storedProvider = postingSnapshot.get("atsProvider");
      if ((storedProvider && storedProvider !== identity.provider) ||
          (postingSnapshot.get("atsUrl") && !isCanonicalAtsUrl(identity, String(postingSnapshot.get("atsUrl"))))) {
        throw atsServiceError("LinkedIn application has conflicting ATS metadata.", "identity-conflict");
      }
    }
    // This same strict validator checks provider/tenant/job/url/document ID and
    // exact posting membership, so a valid existing association is a true no-op.
    const associationAlreadyCorrect = atsSnapshot.exists() && isCanonicalAtsJob(atsSnapshot.data(), atsSnapshot.id, postingId);
    const needsAtsWrite = !associationAlreadyCorrect;
    if (needsAtsWrite) {
      recordRepositoryOperation("transaction-write", atsRef.path);
      transaction.set(atsRef, createAtsJobUpsertPayload(
        { ...input, linkedInPostingIds: [postingId] }, existing, serverTimestamp()
      ));
    }

    const existingPostingAtsUrl = postingSnapshot.exists() ? nonEmpty(postingSnapshot.get("atsUrl")) : undefined;
    const postingMetadataValid = postingSnapshot.exists() &&
      postingSnapshot.get("trackingVersion") === 2 &&
      postingSnapshot.get("atsJobId") === identity.canonicalId &&
      postingSnapshot.get("atsProvider") === identity.provider &&
      (!atsUrl || existingPostingAtsUrl === atsUrl) &&
      postingSnapshot.get("atsDiscoveredAt") != null;
    const postingNeedsEnrichment = postingSnapshot.exists() && !postingMetadataValid;
    if (postingNeedsEnrichment) {
      const postingUpdate: Record<string, unknown> = {
        trackingVersion: 2,
        atsJobId: identity.canonicalId,
        atsProvider: identity.provider,
        atsDiscoveredAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (atsUrl) postingUpdate.atsUrl = atsUrl;
      recordRepositoryOperation("transaction-write", postingRef.path);
      transaction.update(postingRef, postingUpdate);
    }
    // Discovery confirms a posting-to-ATS relationship, not an application.
    // Do not create a LinkedIn application document just to store this link.
    return needsAtsWrite || postingNeedsEnrichment ? "linked" : "already_linked";
  });
}

export type HistoricalBackfillPersistenceOutcome = "PERSISTED" | "ALREADY_LINKED" | "CONFLICT" | "STALE_EVIDENCE" | "APPLICATION_NOT_FOUND" | "INVALID_EVIDENCE" | "FAILED";

/** Explicit-write companion to the read-only historical probe. It accepts an
 * exact document ID and revalidates it inside the Lite transaction; it never
 * creates an application or submission attempt. */
export async function persistVerifiedHistoricalLinkedInAssociation(uid: string, input: { documentId: string; linkedInPostingId: string; atsJobId: string; canonicalUrl: string; company?: string; title?: string }): Promise<HistoricalBackfillPersistenceOutcome> {
  let identity: ReturnType<typeof parseAtsJobId>;
  try {
    identity = parseAtsJobId(input.atsJobId);
    if (!isCanonicalAtsUrl(identity, input.canonicalUrl)) return "INVALID_EVIDENCE";
  } catch { return "INVALID_EVIDENCE"; }
  const firestore = requireDb(uid);
  const reverse = await resolveLinkedInPostingAtsIdentity(uid, input.linkedInPostingId);
  if (reverse.kind === "conflict" || reverse.kind === "incomplete") return "CONFLICT";
  if (reverse.kind === "resolved" && reverse.identity.canonicalId !== identity.canonicalId) return "CONFLICT";
  const appRef = doc(firestore, "users", uid, "applications", input.documentId);
  const atsRef = doc(firestore, "users", uid, "atsJobs", identity.documentId);
  try {
    return await runTransaction(firestore, async (transaction) => {
      const [app, ats] = await Promise.all([transaction.get(appRef), transaction.get(atsRef)]);
      if (!app.exists()) return "APPLICATION_NOT_FOUND" as const;
      if (!isLinkedInApplicationForPosting(app.data(), input.linkedInPostingId)) return "STALE_EVIDENCE" as const;
      const existingId = app.get("atsJobId");
      if (existingId && existingId !== identity.canonicalId) return "CONFLICT" as const;
      if (ats.exists() && !isCanonicalAtsJob(ats.data(), ats.id)) return "CONFLICT" as const;
      const already = existingId === identity.canonicalId && ats.exists() && isCanonicalAtsJob(ats.data(), ats.id, input.linkedInPostingId);
      if (already) return "ALREADY_LINKED" as const;
      transaction.set(atsRef, createAtsJobUpsertPayload({ atsJobId: identity.canonicalId, canonicalUrl: input.canonicalUrl, company: input.company, title: input.title, linkedInPostingIds: [input.linkedInPostingId] }, ats.exists() ? ats.data() as AtsJob : null, serverTimestamp()));
      transaction.update(appRef, { trackingVersion: 2, atsJobId: identity.canonicalId, atsProvider: identity.provider, atsUrl: input.canonicalUrl, atsDiscoveredAt: serverTimestamp(), updatedAt: serverTimestamp() });
      return "PERSISTED" as const;
    });
  } catch { return "FAILED"; }
}
