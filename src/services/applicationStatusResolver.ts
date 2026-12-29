import {
  collection,
  documentId,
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
} from "./atsJobService";
import { FIRESTORE_QUOTA_USER_MESSAGE, isFirestoreQuotaError, isFirestoreQuotaSuspended, suspendFirestoreQuotaRequests } from "./firestoreQuotaProtection";
import { selectCanonicalApplicationStatus } from "./canonicalApplicationStatus";
import { detectAtsJob } from "../content/atsDetection";

const VALID_STATUSES = new Set<ApplicationStatus>([
  "applied", "saved", "interview", "rejected", "rejected_after_interview", "offer",
]);

export type ApplicationStatusResolution = (
  | {
      kind: "direct";
      application: ApplicationDocument;
      applications: ApplicationDocument[];
      status: ApplicationStatus;
      appliedAt: Application["appliedAt"];
      authoritativeDocumentId: string;
      canonicalIdentity?: AtsJobIdentity;
      /** Effective status came from canonical records and differs from this stored direct record. */
      canonicalInherited?: true;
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
  | { kind: "error"; applications: ApplicationDocument[]; canonicalIdentity?: AtsJobIdentity; error: Error; uniqueMutationTarget: false }
);

export interface ResolvedApplicationStatusSubscription {
  dispose: () => void;
}

export interface ResolverSubscriptionTestAdapter {
  subscribeDirect: (source: string, externalJobId: string, next: (snapshot: any) => void, error: (error: Error) => void) => Unsubscribe;
  subscribeCanonical: (atsJobId: string, next: (snapshot: any) => void, error: (error: Error) => void) => Unsubscribe;
}
let resolverSubscriptionTestAdapter: ResolverSubscriptionTestAdapter | null = null;
export function setResolverSubscriptionTestAdapter(adapter: ResolverSubscriptionTestAdapter | null): void {
  resolverSubscriptionTestAdapter = adapter;
}

/** Existing direct records may be mutated; confirmed-empty direct lookups may
 * start the existing user-initiated tracking flow. Ambiguous/error results may not. */
export function canTakeVisiblePostingAction(resolution: ApplicationStatusResolution): boolean {
  return (resolution.kind === "direct" && !resolution.canonicalInherited) || resolution.kind === "not_found" || resolution.kind === "unresolved";
}

function toDocument(application: Application, documentId: string): ApplicationDocument {
  return { ...application, documentId };
}

function snapshotToDocument(snapshot: any): ApplicationDocument {
  return toDocument(snapshot.data() as Application, snapshot.id);
}

function timestampKey(value: any): number | undefined {
  const valueMs = value?.toMillis?.();
  if (typeof valueMs === "number") return valueMs;
  if (typeof value?.seconds === "number") return value.seconds * 1000;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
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
  const selection = selectCanonicalApplicationStatus(applications);
  if (selection.kind === "conflict") {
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
    kind: "canonical", applications, status: selection.status, canonicalIdentity: identity,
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

function applyCurrentPostingOwnership(
  resolution: ApplicationStatusResolution,
  job: Pick<Job, "source" | "externalJobId">,
): ApplicationStatusResolution {
  if (resolution.kind !== "canonical") return resolution;
  const documentId = getApplicationDocId(job.source, job.externalJobId);
  const application = resolution.applications.find((candidate) => candidate.documentId === documentId && candidate.source === job.source && candidate.externalJobId === job.externalJobId);
  if (!application) return resolution;
  return {
    kind: "direct", application, applications: resolution.applications, status: resolution.status,
    appliedAt: application.appliedAt, authoritativeDocumentId: application.documentId,
    canonicalIdentity: resolution.canonicalIdentity,
    ...(application.status !== resolution.status ? { canonicalInherited: true as const } : {}),
    uniqueMutationTarget: true,
  };
}

async function resolveCanonicalContext(
  uid: string,
  atsJobId: string,
  preloadedApplication?: ApplicationDocument,
): Promise<ApplicationStatusResolution> {
  try {
    return fromCanonicalContext(await getCanonicalApplicationContext(uid, atsJobId, preloadedApplication));
  } catch (error) {
    if (isFirestoreQuotaError(error)) suspendFirestoreQuotaRequests();
    return { kind: "error", applications: [], error: error instanceof Error ? error : new Error("Failed to resolve canonical application status."), uniqueMutationTarget: false };
  }
}

/** Resolves direct identity first, then only verified canonical ATS evidence. */
export async function resolveApplicationStatus(
  uid: string,
  job: Pick<Job, "source" | "externalJobId" | "atsCanonicalUrl" | "atsCanonicalForExternalJobId">,
): Promise<ApplicationStatusResolution> {
  if (isFirestoreQuotaSuspended()) {
    const error = Object.assign(new Error(FIRESTORE_QUOTA_USER_MESSAGE), { code: "resource-exhausted" });
    return { kind: "error", applications: [], error, uniqueMutationTarget: false };
  }
  // Level 1: callers may pass only a normalized URL extracted from the active
  // posting context. Re-parse it here; never trust a supplied canonical ID.
  let localIdentity: AtsJobIdentity | undefined;
  if (job.atsCanonicalUrl && job.atsCanonicalForExternalJobId === job.externalJobId) {
    const detection = detectAtsJob(job.atsCanonicalUrl);
    if (detection && (job.source !== "greenhouse" || detection.identity.provider === "greenhouse")) {
      localIdentity = detection.identity;
    }
  }
  if (localIdentity) return applyCurrentPostingOwnership(await resolveCanonicalContext(uid, localIdentity.canonicalId), job);

  // Level 2: deterministic source-specific application lookup only.
  let direct: Application | null;
  try {
    direct = await getApplicationForStatusResolution(uid, job.source, job.externalJobId);
  } catch (error) {
    if (isFirestoreQuotaError(error)) suspendFirestoreQuotaRequests();
    return { kind: "error", applications: [], error: error instanceof Error ? error : new Error("Failed to load direct application."), uniqueMutationTarget: false };
  }
  if (direct) {
    const application = toDocument(direct, getApplicationDocId(job.source, job.externalJobId));
    const hasAtsMetadata = Boolean(application.atsJobId || application.atsProvider || application.atsUrl);
    let directIdentity = optionalCanonicalIdentity(application);
    if (!isValidApplication(application)) {
      return { kind: "incomplete", applications: [application], reason: "The direct application had an unsupported status.", uniqueMutationTarget: false };
    }
    if (hasAtsMetadata && (!directIdentity || (application.atsUrl && detectAtsJob(application.atsUrl)?.identity.canonicalId !== directIdentity.canonicalId))) {
      return { kind: "incomplete", applications: [application], canonicalIdentity: undefined, reason: "The direct application had incomplete or inconsistent ATS identity metadata.", uniqueMutationTarget: false };
    }
    if (directIdentity) {
      const canonicalResolution = await resolveCanonicalContext(uid, directIdentity.canonicalId, application);
      if (canonicalResolution.kind !== "canonical") return canonicalResolution;
      return {
        kind: "direct",
        application,
        applications: canonicalResolution.applications,
        status: canonicalResolution.status,
        appliedAt: application.appliedAt,
        authoritativeDocumentId: application.documentId,
        canonicalIdentity: directIdentity,
        ...(application.status !== canonicalResolution.status ? { canonicalInherited: true as const } : {}),
        uniqueMutationTarget: true,
      };
    }
    return {
      kind: "direct", application, applications: [application], status: application.status,
      appliedAt: application.appliedAt, authoritativeDocumentId: application.documentId,
      ...(directIdentity ? { canonicalIdentity: directIdentity } : {}),
      uniqueMutationTarget: true,
    };
  }

  return { kind: "not_found", applications: [], uniqueMutationTarget: false };
}

function validatedCanonicalCandidates(identity: AtsJobIdentity, documents: ApplicationDocument[]): string | null {
  for (const application of documents) {
    if (!isValidApplication(application)) return "A canonical application record had an unsupported status.";
    const storedIdentity = optionalCanonicalIdentity(application);
    if (!storedIdentity || storedIdentity.canonicalId !== identity.canonicalId) return "An application had contradictory ATS identity metadata.";
    if (application.source === "linkedin" && application.documentId !== getApplicationDocId("linkedin", application.externalJobId)) return "A LinkedIn application document had an inconsistent identity.";
    if (application.source === "greenhouse" && (identity.provider !== "greenhouse" || application.externalJobId !== identity.canonicalId || application.documentId !== getApplicationDocId("greenhouse", identity.canonicalId))) return "A Greenhouse application document had an inconsistent identity.";
    if (application.atsUrl) {
      const urlIdentity = detectAtsJob(application.atsUrl)?.identity;
      if (!urlIdentity || urlIdentity.canonicalId !== identity.canonicalId) return "An application ATS URL contradicted its canonical identity.";
    }
  }
  return null;
}

function canonicalResolutionForSnapshot(
  identity: AtsJobIdentity,
  documents: ApplicationDocument[],
  truncated: boolean,
  direct?: ApplicationDocument,
  currentJob?: Pick<Job, "source" | "externalJobId">,
): ApplicationStatusResolution {
  if (truncated) return { kind: "incomplete", applications: documents, canonicalIdentity: identity, reason: "Too many application records matched this ATS identity.", uniqueMutationTarget: false };
  const candidates = [...new Map([...documents, ...(direct ? [direct] : [])].map((application) => [application.documentId, application])).values()];
  const invalidReason = validatedCanonicalCandidates(identity, candidates);
  if (invalidReason) return { kind: "incomplete", applications: candidates, canonicalIdentity: identity, reason: invalidReason, uniqueMutationTarget: false };
  const selected = resolveCanonicalApplicationRecords(identity, candidates);
  if (!direct && currentJob) {
    const currentDocumentId = getApplicationDocId(currentJob.source, currentJob.externalJobId);
    const matching = candidates.find((application) => application.documentId === currentDocumentId && application.source === currentJob.source && application.externalJobId === currentJob.externalJobId);
    if (matching) direct = matching;
  }
  if (!direct || selected.kind !== "canonical") return selected;
  const selectedDirect = candidates.find((application) => application.documentId === direct.documentId);
  if (!selectedDirect) return selected;
  return {
    kind: "direct", application: direct, applications: candidates, status: selected.status,
    appliedAt: direct.appliedAt, authoritativeDocumentId: direct.documentId,
    canonicalIdentity: identity,
    ...(direct.status !== selected.status ? { canonicalInherited: true as const } : {}),
    uniqueMutationTarget: true,
  };
}

/** Reactive two-level lookup. A local canonical identity uses one application
 * query listener; without it, the direct document listener may add that query.
 * No atsJobs or linked posting listeners are used. */
export function subscribeToResolvedApplicationStatus(
  uid: string,
  job: Pick<Job, "source" | "externalJobId" | "atsCanonicalUrl" | "atsCanonicalForExternalJobId">,
  onUpdate: (resolution: ApplicationStatusResolution) => void,
  onError?: (error: Error) => void,
): ResolvedApplicationStatusSubscription {
  if ((!db && !resolverSubscriptionTestAdapter) || !uid || !job.externalJobId) {
    onUpdate({ kind: "error", applications: [], error: new Error("Firestore is unavailable."), uniqueMutationTarget: false });
    return { dispose: () => {} };
  }
  const firestore = db;
  let disposed = false;
  const reportError = (error: Error) => {
    if (disposed) return;
    if (isFirestoreQuotaError(error)) suspendFirestoreQuotaRequests();
    onError?.(error);
    onUpdate({ kind: "error", applications: [], error, uniqueMutationTarget: false });
  };
  let canonicalUnsub: Unsubscribe | null = null;
  let canonicalId: string | null = null;
  let directApplication: ApplicationDocument | undefined;
  let observedDirectIdentity: AtsJobIdentity | undefined;
  const unsubscribeCanonical = () => { canonicalUnsub?.(); canonicalUnsub = null; canonicalId = null; };
  const startCanonical = (identity: AtsJobIdentity, direct?: ApplicationDocument) => {
    if (canonicalId === identity.canonicalId && canonicalUnsub) { directApplication = direct; return; }
    unsubscribeCanonical();
    canonicalId = identity.canonicalId;
    directApplication = direct;
    const appsQuery = firestore ? query(collection(firestore, "users", uid, "applications"), where("atsJobId", "==", identity.canonicalId), limit(100)) : null;
    try {
      const onNext = (snapshot: any) => {
        if (disposed || canonicalId !== identity.canonicalId) return;
        const documents: ApplicationDocument[] = snapshot.docs.map(snapshotToDocument);
        onUpdate(canonicalResolutionForSnapshot(identity, documents, snapshot.size === 100, directApplication, job));
      };
      canonicalUnsub = resolverSubscriptionTestAdapter
        ? resolverSubscriptionTestAdapter.subscribeCanonical(identity.canonicalId, onNext, reportError)
        : onSnapshot(appsQuery!, onNext, reportError);
    } catch (error) { reportError(error instanceof Error ? error : new Error("Firestore subscription failed.")); }
  };
  let localIdentity: AtsJobIdentity | undefined;
  if (job.atsCanonicalUrl && job.atsCanonicalForExternalJobId === job.externalJobId) {
    const detection = detectAtsJob(job.atsCanonicalUrl);
    if (detection && (job.source !== "greenhouse" || detection.identity.provider === "greenhouse")) localIdentity = detection.identity;
  }
  if (localIdentity) {
    startCanonical(localIdentity);
    return { dispose() { if (!disposed) { disposed = true; unsubscribeCanonical(); } } };
  }

  const directRef = firestore ? doc(firestore, "users", uid, "applications", getApplicationDocId(job.source, job.externalJobId)) : null;
  let directUnsub: Unsubscribe = () => {};
  try {
    const onDirect = (snapshot: any) => {
      if (disposed) return;
      if (!snapshot.exists()) {
        directApplication = undefined;
        if (observedDirectIdentity) {
          startCanonical(observedDirectIdentity);
          return;
        }
        unsubscribeCanonical();
        onUpdate({ kind: "not_found", applications: [], uniqueMutationTarget: false });
        return;
      }
      const application = toDocument(snapshot.data() as Application, snapshot.id);
      if (!isValidApplication(application)) {
        unsubscribeCanonical();
        onUpdate({ kind: "incomplete", applications: [application], reason: "The direct application had an unsupported status.", uniqueMutationTarget: false });
        return;
      }
      const hasAtsMetadata = Boolean(application.atsJobId || application.atsProvider || application.atsUrl);
      const identity = optionalCanonicalIdentity(application);
      if (hasAtsMetadata && (!identity || (application.atsUrl && detectAtsJob(application.atsUrl)?.identity.canonicalId !== identity.canonicalId))) {
        unsubscribeCanonical();
        onUpdate({ kind: "incomplete", applications: [application], reason: "The direct application had incomplete or inconsistent ATS identity metadata.", uniqueMutationTarget: false });
        return;
      }
      if (identity) { observedDirectIdentity = identity; startCanonical(identity, application); return; }
      observedDirectIdentity = undefined;
      unsubscribeCanonical();
      directApplication = application;
      onUpdate({ kind: "direct", application, applications: [application], status: application.status, appliedAt: application.appliedAt, authoritativeDocumentId: application.documentId, uniqueMutationTarget: true });
    };
    directUnsub = resolverSubscriptionTestAdapter
      ? resolverSubscriptionTestAdapter.subscribeDirect(job.source, job.externalJobId, onDirect, reportError)
      : onSnapshot(directRef!, onDirect, reportError);
  } catch (error) { reportError(error instanceof Error ? error : new Error("Firestore subscription failed.")); }
  return { dispose() { if (disposed) return; disposed = true; directUnsub(); unsubscribeCanonical(); } };
}
