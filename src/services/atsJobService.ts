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
const MAX_CONTEXT_LINKED_POSTINGS = 50;
const MAX_CONTEXT_METADATA_MATCHES = 100;
let repositoryTestContext: { firestore: Firestore } | null = null;
export function setAtsJobRepositoryTestContext(context: { firestore: Firestore } | null): void { repositoryTestContext = context; }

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

function uniquePostingIds(ids: string[] = []): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

function isCanonicalAtsJob(data: unknown, documentId: string, postingId?: string): data is AtsJob {
  if (!data || typeof data !== "object") return false;
  const candidate = data as Partial<AtsJob>;
  try {
    if (typeof candidate.atsJobId !== "string" || typeof candidate.provider !== "string") return false;
    const identity = parseAtsJobId(candidate.atsJobId);
    if (
      identity.documentId !== documentId ||
      candidate.provider !== identity.provider ||
      candidate.boardToken !== identity.boardToken ||
      candidate.jobId !== identity.jobId ||
      typeof candidate.canonicalUrl !== "string" || !isCanonicalAtsUrl(identity, candidate.canonicalUrl) ||
      !Array.isArray(candidate.linkedInPostingIds)
    ) return false;
    return postingId === undefined || candidate.linkedInPostingIds.includes(postingId);
  } catch {
    return false;
  }
}

function isLinkedInApplicationForPosting(data: unknown, postingId: string): data is Application {
  if (!data || typeof data !== "object") return false;
  const candidate = data as Partial<Application>;
  return candidate.source === "linkedin" && candidate.externalJobId === postingId;
}

function hasVerifiedCanonicalMetadata(data: unknown, atsJobId: string): data is Application {
  if (!data || typeof data !== "object") return false;
  const candidate = data as Partial<Application>;
  try {
    const identity = parseAtsJobId(atsJobId);
    return candidate.atsProvider === identity.provider && candidate.atsJobId === identity.canonicalId && candidate.source === "linkedin";
  } catch { return false; }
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
  const snapshot = await getDoc(doc(
    firestore,
    "users",
    uid,
    "applications",
    getApplicationDocId(source, externalJobId),
  ));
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
  linkedInPostingId: string
): Promise<LinkedInAtsIdentityResolution> {
  const postingId = linkedInPostingId.trim();
  if (!postingId) return { kind: "unresolved" };

  try {
    const firestore = requireDb(uid);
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

/**
 * Reads, but never merges, the application records reliably evidenced by one
 * canonical ATS identity. Bounded reads intentionally report incomplete
 * rather than claiming absence after truncation.
 */
export async function getCanonicalApplicationContext(
  uid: string,
  atsJobId: string
): Promise<CanonicalApplicationContext> {
  const identity = parseAtsJobId(atsJobId);
  try {
    const firestore = requireDb(uid);
    const atsRef = doc(firestore, "users", uid, "atsJobs", identity.documentId);
    const directRef = doc(firestore, "users", uid, "applications", getApplicationDocId("greenhouse", identity.canonicalId));
    const [atsSnapshot, directSnapshot, metadataSnapshot] = await Promise.all([
      getDoc(atsRef),
      getDoc(directRef),
      getDocs(query(
        collection(firestore, "users", uid, "applications"),
        where("atsJobId", "==", identity.canonicalId),
        limit(MAX_CONTEXT_METADATA_MATCHES)
      )),
    ]);

    const atsJob = atsSnapshot.exists() ? (isCanonicalAtsJob(atsSnapshot.data(), atsSnapshot.id) ? atsSnapshot.data() as AtsJob : null) : null;
    if (atsSnapshot.exists() && !atsJob) {
      return { kind: "incomplete", identity, atsJob: null, applications: [], reason: "The canonical ATS association was malformed." };
    }
    const metadataTruncated = metadataSnapshot.size === MAX_CONTEXT_METADATA_MATCHES;
    const linkedPostingsTruncated = Boolean(atsJob && atsJob.linkedInPostingIds.length > MAX_CONTEXT_LINKED_POSTINGS);

    const linkedPostingIds = atsJob?.linkedInPostingIds.slice(0, MAX_CONTEXT_LINKED_POSTINGS) || [];
    const linkedSnapshots = atsJob
      ? await Promise.all(linkedPostingIds.map((postingId) => getDoc(doc(
        firestore, "users", uid, "applications", getApplicationDocId("linkedin", postingId)
      ))))
      : [];
    const applications = new Map<string, ApplicationDocument>();
    let invalidDirect = false;
    if (directSnapshot.exists()) {
      const direct = directSnapshot.data();
      if (
        identity.provider === "greenhouse" && direct.source === "greenhouse" &&
        direct.externalJobId === identity.canonicalId &&
        (!direct.atsJobId || (direct.atsProvider === identity.provider && direct.atsJobId === identity.canonicalId))
      ) {
        applications.set(directSnapshot.id, applicationDocument(directSnapshot));
      } else {
        invalidDirect = true;
      }
    }
    for (const snapshot of linkedSnapshots) {
      if (!snapshot.exists()) continue;
      const postingId = linkedPostingIds.find((id) => getApplicationDocId("linkedin", id) === snapshot.id);
      if (postingId && isLinkedInApplicationForPosting(snapshot.data(), postingId)) {
        applications.set(snapshot.id, applicationDocument(snapshot));
      }
    }
    let invalidMetadata = false;
    for (const snapshot of metadataSnapshot.docs) {
      if (hasVerifiedCanonicalMetadata(snapshot.data(), identity.canonicalId)) {
        applications.set(snapshot.id, applicationDocument(snapshot));
      } else {
        invalidMetadata = true;
      }
    }
    if (metadataTruncated || linkedPostingsTruncated || invalidMetadata || invalidDirect) {
      const reasons = [
        metadataTruncated && "Too many application records matched this ATS identity.",
        linkedPostingsTruncated && "Too many linked LinkedIn postings to resolve safely.",
        invalidMetadata && "An application had contradictory ATS metadata.",
        invalidDirect && "The direct ATS application had contradictory identity metadata.",
      ].filter(Boolean).join(" ");
      return { kind: "incomplete", identity, atsJob, applications: [...applications.values()], reason: reasons };
    }
    return { kind: "complete", identity, atsJob, applications: [...applications.values()] };
  } catch (error) {
    return { kind: "error", identity, error: error instanceof Error ? error : new Error("Failed to load canonical application context.") };
  }
}

export async function linkLinkedInPostingToAtsJob(
  uid: string,
  linkedInPostingId: string,
  input: AtsJobUpsertInput
): Promise<void> {
  const firestore = requireDb(uid);
  const postingId = linkedInPostingId.trim();
  if (!postingId) throw new Error("LinkedIn posting ID is required.");

  const identity = parseAtsJobId(input.atsJobId);
  const atsRef = doc(firestore, "users", uid, "atsJobs", identity.documentId);
  const postingRef = doc(
    firestore,
    "users",
    uid,
    "applications",
    getApplicationDocId("linkedin", postingId)
  );

  await runTransaction(firestore, async (transaction) => {
    const [atsSnapshot, postingSnapshot] = await Promise.all([
      transaction.get(atsRef),
      transaction.get(postingRef),
    ]);
    if (atsSnapshot.exists() && !isCanonicalAtsJob(atsSnapshot.data(), atsSnapshot.id)) {
      throw new Error("Stored ATS association is invalid.");
    }
    const currentAtsJobId = postingSnapshot.exists() ? postingSnapshot.get("atsJobId") : null;
    if (currentAtsJobId && currentAtsJobId !== identity.canonicalId) {
      throw new Error("LinkedIn posting is already linked to another ATS job.");
    }

    const existing = atsSnapshot.exists() ? (atsSnapshot.data() as AtsJob) : null;
    transaction.set(
      atsRef,
      createAtsJobUpsertPayload(
        { ...input, linkedInPostingIds: [postingId] },
        existing,
        serverTimestamp()
      )
    );

    const postingUpdate: Record<string, unknown> = {
      trackingVersion: 2,
      atsJobId: identity.canonicalId,
      atsProvider: identity.provider,
      atsDiscoveredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const atsUrl = nonEmpty(input.canonicalUrl);
    if (atsUrl) postingUpdate.atsUrl = atsUrl;
    // Discovery confirms a posting-to-ATS relationship, not an application.
    // Do not create a LinkedIn application document just to store this link.
    if (postingSnapshot.exists()) transaction.update(postingRef, postingUpdate);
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
