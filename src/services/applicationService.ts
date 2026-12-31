import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  Timestamp,
} from "firebase/firestore";
import {
  deleteDoc as liteDeleteDoc,
  doc as liteDoc,
  runTransaction as liteRunTransaction,
  serverTimestamp as liteServerTimestamp,
  type Firestore as LiteFirestore,
  type WithFieldValue,
} from "firebase/firestore/lite";
import { isFirebaseConfigured } from "../firebase/appConfig";
import { db, profileDb } from "../firebase/firestore";
import { Application, ApplicationDocument, ApplicationStatus, getApplicationDocId } from "../types/application";
import type { Job } from "../types/job";
import { updateApplicationStatusTransaction } from "./applicationStatusTransaction";
import { assertMarkAppliedPreservesExistingApplication, assertSavePreservesExistingApplication, createApplicationSavePayload } from "./applicationSavePayload";
import { detectAtsJob } from "../content/atsDetection";
import { confirmSubmissionAttempt, createSubmissionAttempt } from "./submissionAttemptService";

async function recordGreenhouseManualConfirmation(uid: string, job: Job): Promise<void> {
  if (job.source !== "greenhouse") return;
  // One idempotent manual-confirmation attempt per canonical job. This is an
  // audit of the user's explicit confirmation, never a submission action.
  const attemptId = `manual_${getApplicationDocId("greenhouse", job.externalJobId)}`;
  await createSubmissionAttempt(uid, {
    attemptId,
    atsJobId: job.externalJobId,
    linkedInPostingIds: [],
    userConfirmed: true,
  });
  await confirmSubmissionAttempt(uid, attemptId, { method: "manual" });
}

/** Only a locally extracted strict URL may add canonical metadata during a
 * user-initiated tracking operation. Discovery itself never writes. */
function getVerifiedAtsMetadata(job: Job): Partial<Application> {
  if (job.source === "linkedin" && job.atsCanonicalForExternalJobId !== job.externalJobId) return {};
  const detection = detectAtsJob(job.atsCanonicalUrl || (job.source === "greenhouse" ? job.url : ""));
  if (!detection) return {};
  if (job.source === "greenhouse" && (detection.identity.provider !== "greenhouse" || detection.identity.canonicalId !== job.externalJobId)) return {};
  return {
    trackingVersion: 2,
    atsJobId: detection.identity.canonicalId,
    atsProvider: detection.identity.provider,
    atsUrl: detection.canonicalUrl,
    atsDiscoveredAt: liteServerTimestamp() as any,
  };
}

function isFallbackCompany(company?: string | null): boolean {
  if (!company) return true;
  const trimmed = company.trim();
  return trimmed.length === 0 || trimmed.toLowerCase() === "unknown company";
}

function isFallbackLocation(location?: string | null): boolean {
  if (!location) return true;
  const trimmed = location.trim();
  return trimmed.length === 0 || trimmed.toLowerCase() === "location not specified" || trimmed.toLowerCase() === "unknown location";
}

function isFallbackTitle(title?: string | null): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  return trimmed.length === 0 || trimmed.toLowerCase() === "unknown title" || trimmed.toLowerCase() === "job title";
}

/**
 * Returns a document reference for an application under users/{uid}/applications/{applicationId}
 */
export function getApplicationDocRef(uid: string, source: string, externalJobId: string) {
  if (!db) {
    throw new Error("Firestore is not initialized. Please verify your Firebase configuration.");
  }
  if (!uid) {
    throw new Error("User ID is required to access applications.");
  }
  const applicationId = getApplicationDocId(source, externalJobId);
  return doc(db, "users", uid, "applications", applicationId);
}

function getApplicationDocumentIdRef(uid: string, documentId: string) {
  if (!db) {
    throw new Error("Firestore is not initialized. Please verify your Firebase configuration.");
  }
  if (!uid || !documentId) {
    throw new Error("User ID and application document ID are required to access applications.");
  }
  return doc(db, "users", uid, "applications", documentId);
}

function getMutationApplicationRef(firestore: LiteFirestore, uid: string, source: string, externalJobId: string) {
  if (!uid || !externalJobId) throw new Error("User ID and external job ID are required to access applications.");
  return liteDoc(firestore, "users", uid, "applications", getApplicationDocId(source, externalJobId));
}

function getMutationApplicationDocumentIdRef(firestore: LiteFirestore, uid: string, documentId: string) {
  if (!uid || !documentId) throw new Error("User ID and application document ID are required to access applications.");
  return liteDoc(firestore, "users", uid, "applications", documentId);
}

/**
 * Subscribes to real-time updates for an application document.
 * Returns an unsubscribe function.
 */
export function subscribeToApplication(
  uid: string,
  source: string,
  externalJobId: string,
  onUpdate: (application: Application | null) => void,
  onError?: (error: Error) => void
): () => void {
  if (!isFirebaseConfigured() || !db || !uid || !externalJobId) {
    onUpdate(null);
    return () => {};
  }

  try {
    const docRef = getApplicationDocRef(uid, source, externalJobId);

    const unsubscribe = onSnapshot(
      docRef,
      (snapshot) => {
        if (!snapshot.exists()) {
          onUpdate(null);
        } else {
          onUpdate(snapshot.data() as Application);
        }
      },
      (err) => {
        console.error("AppliedYet: Real-time application sync error:", err);
        if (onError) {
          onError(err);
        }
      }
    );

    return unsubscribe;
  } catch (err) {
    console.error("AppliedYet: Failed to establish application listener:", err);
    if (onError && err instanceof Error) {
      onError(err);
    }
    return () => {};
  }
}

/**
 * Retrieves an application record for a given user and external job ID.
 */
export async function getApplication(
  uid: string,
  source: string,
  externalJobId: string
): Promise<Application | null> {
  if (!isFirebaseConfigured() || !db || !uid || !externalJobId) {
    return null;
  }

  try {
    const docRef = getApplicationDocRef(uid, source, externalJobId);
    const snapshot = await getDoc(docRef);

    if (!snapshot.exists()) {
      return null;
    }

    return snapshot.data() as Application;
  } catch (error) {
    console.error("AppliedYet: Failed to get application:", error);
    throw error;
  }
}

/**
 * Saves or creates an application record under users/{uid}/applications/{applicationId}.
 * Idempotent: multiple calls for the same job will update/merge the existing document.
 */
export async function saveApplication(
  uid: string,
  application: Omit<Application, "createdAt" | "updatedAt"> & {
    createdAt?: Timestamp;
    updatedAt?: Timestamp;
  }
): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  try {
    await saveApplicationWithLiteTransaction(profileDb, uid, application);
  } catch (error) {
    console.error("AppliedYet: Failed to save application:", error);
    throw error;
  }
}

/** Shared MV3-safe transaction used by Save In Progress and Save actions. */
export async function saveApplicationWithLiteTransaction(
  firestore: LiteFirestore,
  uid: string,
  application: Omit<Application, "createdAt" | "updatedAt"> & { createdAt?: Timestamp; updatedAt?: Timestamp },
): Promise<void> {
  const docRef = getMutationApplicationRef(firestore, uid, application.source, application.externalJobId);
  await liteRunTransaction(firestore, async (transaction) => {
    const existingSnap = await transaction.get(docRef);
    const existingApplication = existingSnap.exists() ? existingSnap.data() as Application : null;
    assertSavePreservesExistingApplication(existingApplication);
    const saveInput = { ...application };
    if (existingApplication?.atsJobId && application.atsJobId === existingApplication.atsJobId) {
      if (application.atsProvider && existingApplication.atsProvider && application.atsProvider !== existingApplication.atsProvider) throw new Error("Application has conflicting canonical provider metadata.");
      if (application.atsUrl && existingApplication.atsUrl && application.atsUrl !== existingApplication.atsUrl) throw new Error("Application has conflicting canonical URL metadata.");
      if (existingApplication.atsDiscoveredAt) delete saveInput.atsDiscoveredAt;
    }
    const payload = createApplicationSavePayload(saveInput, existingApplication, liteServerTimestamp);
    transaction.set(docRef, payload, { merge: true });
  });
}

/**
 * High-level helper to mark a job as applied in Firestore.
 * Conforms to Day 3 core workflow requirements.
 */
export async function markJobAsApplied(uid: string, job: Job): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }
  if (!job.externalJobId) {
    throw new Error("Cannot track job without valid externalJobId.");
  }

  await markApplicationAsAppliedWithLiteTransaction(profileDb, uid, job);
  await recordGreenhouseManualConfirmation(uid, job);
}

/** Shared MV3-safe transaction for the explicit Mark as Applied action. */
export async function markApplicationAsAppliedWithLiteTransaction(firestore: LiteFirestore, uid: string, job: Job): Promise<void> {
  if (!job.externalJobId) throw new Error("Cannot track job without valid externalJobId.");
  const atsMetadata = getVerifiedAtsMetadata(job);
  const docRef = getMutationApplicationRef(firestore, uid, job.source, job.externalJobId);
  await liteRunTransaction(firestore, async (transaction) => {
    const existingSnap = await transaction.get(docRef);
    const existingApplication = existingSnap.exists() ? existingSnap.data() as Application : null;
    assertMarkAppliedPreservesExistingApplication(existingApplication, atsMetadata.atsJobId);
    if (existingApplication?.atsJobId && atsMetadata.atsJobId === existingApplication.atsJobId && (existingApplication.atsProvider !== atsMetadata.atsProvider || (existingApplication.atsUrl && atsMetadata.atsUrl !== existingApplication.atsUrl))) {
      throw new Error("Application has conflicting canonical identity metadata.");
    }
    const payload: WithFieldValue<Application> = {
      source: job.source,
      externalJobId: job.externalJobId,
      company: !isFallbackCompany(job.company) ? job.company : existingApplication?.company || job.company || "Unknown Company",
      title: !isFallbackTitle(job.title) ? job.title : existingApplication?.title || job.title || "Job Title",
      location: !isFallbackLocation(job.location) ? job.location : existingApplication?.location || job.location || "Location not specified",
      url: job.url || existingApplication?.url || "",
      status: "applied",
      appliedAt: existingApplication?.appliedAt || liteServerTimestamp(),
      createdAt: existingApplication?.createdAt || liteServerTimestamp(),
      updatedAt: liteServerTimestamp(),
      ...(atsMetadata.atsJobId ? {
        trackingVersion: existingApplication?.trackingVersion || atsMetadata.trackingVersion,
        atsJobId: existingApplication?.atsJobId || atsMetadata.atsJobId,
        atsProvider: existingApplication?.atsProvider || atsMetadata.atsProvider,
        atsUrl: existingApplication?.atsUrl || atsMetadata.atsUrl,
        ...(existingApplication?.atsDiscoveredAt ? {} : { atsDiscoveredAt: atsMetadata.atsDiscoveredAt }),
      } : {}),
    };
    transaction.set(docRef, payload, { merge: true });
  });
}

/**
 * Saves a job as an in-progress record. This deliberately does not set
 * appliedAt: only an explicit Mark as Applied confirmation can do that.
 */
export async function saveJobAsInProgress(uid: string, job: Job): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }
  if (!job.externalJobId) {
    throw new Error("Cannot track job without valid externalJobId.");
  }

  await saveApplication(uid, {
    source: job.source,
    externalJobId: job.externalJobId,
    company: job.company,
    title: job.title,
    location: job.location,
    url: job.url,
    status: "saved",
    appliedAt: null,
    ...getVerifiedAtsMetadata(job),
  });
}

/**
 * Updates the status of an existing application.
 */
export async function updateApplicationStatus(
  uid: string,
  source: string,
  externalJobId: string,
  status: ApplicationStatus
): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  try {
    const docRef = getMutationApplicationRef(profileDb, uid, source, externalJobId);
    await updateApplicationStatusAtRef(docRef, status);
  } catch (error) {
    console.error("AppliedYet: Failed to update application status:", error);
    throw error;
  }
}

/** Updates a Dashboard-selected application by its authoritative Firestore ID. */
export async function updateApplicationStatusByDocumentId(
  uid: string,
  documentId: string,
  status: ApplicationStatus
): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  const docRef = getMutationApplicationDocumentIdRef(profileDb, uid, documentId);
  await updateApplicationStatusAtRef(docRef, status);
}

async function updateApplicationStatusAtRef(
  docRef: ReturnType<typeof getMutationApplicationRef>,
  status: ApplicationStatus,
): Promise<void> {
  if (!profileDb) throw new Error("Firestore is not initialized.");
  await updateApplicationStatusTransaction(profileDb, docRef, status);
}

/**
 * Deletes an application record from users/{uid}/applications/{applicationId}.
 * Used for the Undo workflow.
 */
export async function deleteApplication(
  uid: string,
  source: string,
  externalJobId: string
): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  try {
    const docRef = getMutationApplicationRef(profileDb, uid, source, externalJobId);
    await liteDeleteDoc(docRef);
  } catch (error) {
    console.error("AppliedYet: Failed to delete application:", error);
    throw error;
  }
}

/** Deletes a Dashboard-selected application by its authoritative Firestore ID. */
export async function deleteApplicationByDocumentId(
  uid: string,
  documentId: string
): Promise<void> {
  if (!isFirebaseConfigured() || !profileDb || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  await liteDeleteDoc(getMutationApplicationDocumentIdRef(profileDb, uid, documentId));
}

/**
 * Subscribes to real-time updates for all applications of a given user.
 * Returns an unsubscribe function.
 */
export function subscribeToUserApplications(
  uid: string,
  onUpdate: (applications: ApplicationDocument[]) => void,
  onError?: (error: Error) => void
): () => void {
  if (!isFirebaseConfigured() || !db || !uid) {
    onUpdate([]);
    return () => {};
  }

  try {
    const colRef = collection(db, "users", uid, "applications");

    const unsubscribe = onSnapshot(
      colRef,
      (snapshot) => {
        const applications: ApplicationDocument[] = [];
        snapshot.forEach((docSnap) => {
          applications.push({
            ...(docSnap.data() as Application),
            documentId: docSnap.id,
          });
        });

        // Deterministic sort: latest appliedAt or createdAt first
        applications.sort((a, b) => {
          const timeA = a.appliedAt?.toMillis?.() ?? a.createdAt?.toMillis?.() ?? 0;
          const timeB = b.appliedAt?.toMillis?.() ?? b.createdAt?.toMillis?.() ?? 0;
          return timeB - timeA;
        });

        onUpdate(applications);
      },
      (err) => {
        console.error("AppliedYet: Real-time user applications sync error:", err);
        if (onError) {
          onError(err);
        }
      }
    );

    return unsubscribe;
  } catch (err) {
    console.error("AppliedYet: Failed to establish user applications listener:", err);
    if (onError && err instanceof Error) {
      onError(err);
    }
    return () => {};
  }
}
