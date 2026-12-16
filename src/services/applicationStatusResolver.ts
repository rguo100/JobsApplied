import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  Unsubscribe,
  where,
} from "firebase/firestore";
import { db } from "../firebase/firestore";
import { Application, ApplicationDocument, ApplicationStatus, getApplicationDocId } from "../types/application";
import { parseAtsJobId, type AtsJobIdentity } from "../types/ats";
import type { Job } from "../types/job";
import {
  CanonicalApplicationContext,
  getApplicationForStatusResolution,
  getCanonicalApplicationContext,
  resolveLinkedInPostingAtsIdentity,
} from "./atsJobService";

const VALID_STATUSES = new Set<ApplicationStatus>([
  "applied", "saved", "interview", "rejected", "rejected_after_interview", "offer",
]);
const MAX_REACTIVE_LINKED_POSTINGS = 50;

export type ApplicationStatusResolution =
  | {
      kind: "direct";
      application: ApplicationDocument;
      applications: ApplicationDocument[];
      status: ApplicationStatus;
      appliedAt: Application["appliedAt"];
      authoritativeDocumentId: string;
      canonicalIdentity?: AtsJobIdentity;
      uniqueMutationTarget: true;
    }
  | {
      kind: "canonical";
      applications: ApplicationDocument[];
      status: ApplicationStatus;
      canonicalIdentity: AtsJobIdentity;
      application?: ApplicationDocument;
      appliedAt?: Application["appliedAt"];
      authoritativeDocumentId?: string;
      uniqueMutationTarget: boolean;
    }
  | { kind: "not_found"; applications: []; canonicalIdentity?: AtsJobIdentity; uniqueMutationTarget: false }
  | { kind: "unresolved"; applications: []; uniqueMutationTarget: false }
  | { kind: "identity_conflict"; applications: []; atsJobIds: string[]; uniqueMutationTarget: false }
  | { kind: "status_conflict"; applications: ApplicationDocument[]; canonicalIdentity: AtsJobIdentity; uniqueMutationTarget: false }
  | { kind: "incomplete"; applications: ApplicationDocument[]; canonicalIdentity?: AtsJobIdentity; reason: string; uniqueMutationTarget: false }
  | { kind: "error"; applications: ApplicationDocument[]; canonicalIdentity?: AtsJobIdentity; error: Error; uniqueMutationTarget: false };

export interface ResolvedApplicationStatusSubscription {
  dispose: () => void;
}

/** Existing direct records may be mutated; confirmed-empty direct lookups may
 * start the existing user-initiated tracking flow. Ambiguous/error results may not. */
export function canTakeVisiblePostingAction(resolution: ApplicationStatusResolution): boolean {
  return resolution.kind === "direct" || resolution.kind === "not_found" || resolution.kind === "unresolved";
}

function toDocument(application: Application, documentId: string): ApplicationDocument {
  return { ...application, documentId };
}

function isValidApplication(application: Application): application is Application & { status: ApplicationStatus } {
  return VALID_STATUSES.has(application.status);
}

function optionalCanonicalIdentity(application: Application): AtsJobIdentity | undefined {
  if (!application.atsProvider || !application.atsJobId) return undefined;
  try {
    const identity = parseAtsJobId(application.atsJobId);
    return identity.provider === application.atsProvider ? identity : undefined;
  } catch {
    return undefined;
  }
}

/** Pure selection policy: records are never merged and ties never pick a date or mutation target. */
export function resolveCanonicalApplicationRecords(
  identity: AtsJobIdentity,
  applications: ApplicationDocument[]
): ApplicationStatusResolution {
  if (applications.some((application) => !isValidApplication(application))) {
    return {
      kind: "incomplete", applications, canonicalIdentity: identity,
      reason: "A canonical application record had an unsupported status.", uniqueMutationTarget: false,
    };
  }
  if (applications.length === 0) {
    return { kind: "not_found", applications: [], canonicalIdentity: identity, uniqueMutationTarget: false };
  }
  const statuses = [...new Set(applications.map((application) => application.status))];
  if (statuses.length !== 1) {
    return { kind: "status_conflict", applications, canonicalIdentity: identity, uniqueMutationTarget: false };
  }
  if (applications.length === 1) {
    const application = applications[0];
    return {
      kind: "canonical", applications, status: application.status, canonicalIdentity: identity,
      application, appliedAt: application.appliedAt, authoritativeDocumentId: application.documentId,
      uniqueMutationTarget: true,
    };
  }
  return {
    kind: "canonical", applications, status: statuses[0], canonicalIdentity: identity,
    uniqueMutationTarget: false,
  };
}

function fromCanonicalContext(context: CanonicalApplicationContext): ApplicationStatusResolution {
  if (context.kind === "error") {
    return { kind: "error", applications: [], canonicalIdentity: context.identity, error: context.error, uniqueMutationTarget: false };
  }
  if (context.kind === "incomplete") {
    return {
      kind: "incomplete", applications: context.applications, canonicalIdentity: context.identity,
      reason: context.reason, uniqueMutationTarget: false,
    };
  }
  return resolveCanonicalApplicationRecords(context.identity, context.applications);
}

async function resolveCanonicalContext(uid: string, atsJobId: string): Promise<ApplicationStatusResolution> {
  try {
    return fromCanonicalContext(await getCanonicalApplicationContext(uid, atsJobId));
  } catch (error) {
    return { kind: "error", applications: [], error: error instanceof Error ? error : new Error("Failed to resolve canonical application status."), uniqueMutationTarget: false };
  }
}

/** Resolves direct identity first, then only verified canonical ATS evidence. */
export async function resolveApplicationStatus(
  uid: string,
  job: Pick<Job, "source" | "externalJobId">
): Promise<ApplicationStatusResolution> {
  let direct: Application | null;
  try {
    direct = await getApplicationForStatusResolution(uid, job.source, job.externalJobId);
  } catch (error) {
    return { kind: "error", applications: [], error: error instanceof Error ? error : new Error("Failed to load direct application."), uniqueMutationTarget: false };
  }
  if (direct) {
    const application = toDocument(direct, getApplicationDocId(job.source, job.externalJobId));
    if (!isValidApplication(application)) {
      return { kind: "incomplete", applications: [application], reason: "The direct application had an unsupported status.", uniqueMutationTarget: false };
    }
    return {
      kind: "direct", application, applications: [application], status: application.status,
      appliedAt: application.appliedAt, authoritativeDocumentId: application.documentId,
      ...(optionalCanonicalIdentity(application) ? { canonicalIdentity: optionalCanonicalIdentity(application) } : {}),
      uniqueMutationTarget: true,
    };
  }

  if (job.source === "greenhouse") return resolveCanonicalContext(uid, job.externalJobId);
  if (job.source !== "linkedin") return { kind: "not_found", applications: [], uniqueMutationTarget: false };

  const identityResolution = await resolveLinkedInPostingAtsIdentity(uid, job.externalJobId);
  if (identityResolution.kind === "unresolved") return { kind: "unresolved", applications: [], uniqueMutationTarget: false };
  if (identityResolution.kind === "conflict") return { kind: "identity_conflict", applications: [], atsJobIds: identityResolution.atsJobIds, uniqueMutationTarget: false };
  if (identityResolution.kind === "incomplete") return { kind: "incomplete", applications: [], reason: identityResolution.reason, uniqueMutationTarget: false };
  if (identityResolution.kind === "error") return { kind: "error", applications: [], error: identityResolution.error, uniqueMutationTarget: false };
  return resolveCanonicalContext(uid, identityResolution.identity.canonicalId);
}

/**
 * Bounded reactive wrapper for future UI integration. It observes the direct
 * application, reverse association, canonical ATS job, canonical metadata
 * query, and up to 50 linked posting documents. It never polls.
 */
export function subscribeToResolvedApplicationStatus(
  uid: string,
  job: Pick<Job, "source" | "externalJobId">,
  onUpdate: (resolution: ApplicationStatusResolution) => void,
  onError?: (error: Error) => void,
): ResolvedApplicationStatusSubscription {
  if (!db || !uid || !job.externalJobId) {
    onUpdate({ kind: "error", applications: [], error: new Error("Firestore is unavailable."), uniqueMutationTarget: false });
    return { dispose: () => {} };
  }
  const firestore = db;
  let disposed = false;
  let generation = 0;
  let canonicalUnsub: Unsubscribe | null = null;
  let metadataUnsub: Unsubscribe | null = null;
  let linkedUnsubs: Unsubscribe[] = [];
  let directUnsub: Unsubscribe = () => {};
  let reverseUnsub: Unsubscribe | null = null;
  let observedCanonicalId: string | null = null;
  const unsubscribeAllCanonical = () => {
    canonicalUnsub?.(); metadataUnsub?.();
    linkedUnsubs.forEach((unsubscribe) => unsubscribe());
    canonicalUnsub = null; metadataUnsub = null; linkedUnsubs = []; observedCanonicalId = null;
  };
  const reportListenerError = (error: Error) => {
    if (disposed) return;
    onError?.(error);
    onUpdate({ kind: "error", applications: [], error, uniqueMutationTarget: false });
  };
  const registerSnapshot = (subscribe: () => Unsubscribe): Unsubscribe => {
    try {
      return subscribe();
    } catch (error) {
      reportListenerError(error instanceof Error ? error : new Error("Firestore subscription failed."));
      return () => {};
    }
  };
  const refresh = async () => {
    const current = ++generation;
    const resolution = await resolveApplicationStatus(uid, job);
    if (disposed || current !== generation) return;
    onUpdate(resolution);
    const canonicalId = resolution.kind === "canonical" || resolution.kind === "status_conflict" || resolution.kind === "incomplete" || resolution.kind === "error"
      ? resolution.canonicalIdentity?.canonicalId : undefined;
    if (!canonicalId) {
      unsubscribeAllCanonical();
      return;
    }
    if (canonicalId === observedCanonicalId) return;
    unsubscribeAllCanonical();
    observedCanonicalId = canonicalId;
    const canonicalRef = doc(firestore, "users", uid, "atsJobs", encodeURIComponent(canonicalId));
    canonicalUnsub = registerSnapshot(() => onSnapshot(canonicalRef, (snapshot) => {
      if (disposed) return;
      const ids = snapshot.exists() && Array.isArray(snapshot.data().linkedInPostingIds)
        ? snapshot.data().linkedInPostingIds.slice(0, MAX_REACTIVE_LINKED_POSTINGS) : [];
      linkedUnsubs.forEach((unsubscribe) => unsubscribe());
      linkedUnsubs = ids.map((postingId: string) => onSnapshot(
        doc(firestore, "users", uid, "applications", getApplicationDocId("linkedin", postingId)),
        () => { void refresh(); },
        reportListenerError,
      ));
      void refresh();
    }, reportListenerError));
    metadataUnsub = registerSnapshot(() => onSnapshot(query(
      collection(firestore, "users", uid, "applications"), where("atsJobId", "==", canonicalId), limit(100)
    ), () => { void refresh(); }, reportListenerError));
  };
  // Start the explicit Lite-backed resolution even if the full-SDK listener
  // transport is unavailable in the MV3 service worker.
  void refresh();
  directUnsub = registerSnapshot(() => onSnapshot(
    doc(firestore, "users", uid, "applications", getApplicationDocId(job.source, job.externalJobId)),
    () => { void refresh(); }, reportListenerError,
  ));
  reverseUnsub = job.source === "linkedin"
    ? registerSnapshot(() => onSnapshot(query(collection(firestore, "users", uid, "atsJobs"), where("linkedInPostingIds", "array-contains", job.externalJobId), limit(25)), () => { void refresh(); }, reportListenerError))
    : null;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      directUnsub(); reverseUnsub?.(); unsubscribeAllCanonical();
    },
  };
}
