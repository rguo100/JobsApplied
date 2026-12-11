import {
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp,
  Timestamp,
  WithFieldValue,
} from "firebase/firestore";
import { isFirebaseConfigured } from "../firebase/appConfig";
import { db } from "../firebase/firestore";
import { Application, ApplicationDocument, ApplicationStatus, getApplicationDocId } from "../types/application";
import type { Job } from "../types/job";
import { createApplicationStatusUpdate } from "./applicationStatusUpdate";
import { createApplicationSavePayload } from "./applicationSavePayload";
import { resolveLinkedInPostingAtsIdentity, upsertAtsJob } from "./atsJobService";
import { confirmSubmissionAttempt, createSubmissionAttempt } from "./submissionAttemptService";

async function ensureGreenhouseAtsJob(uid: string, job: Job): Promise<void> {
  if (job.source !== "greenhouse") return;
  await upsertAtsJob(uid, {
    atsJobId: job.externalJobId,
    canonicalUrl: job.url,
    company: job.company,
    title: job.title,
  });
}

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

/** A previously verified discovery can safely decorate a later user-created
 * LinkedIn record. Non-resolved results intentionally leave it unlinked. */
async function getVerifiedLinkedInAtsMetadata(uid: string, job: Job): Promise<Partial<Application>> {
  if (job.source !== "linkedin") return {};
  const resolution = await resolveLinkedInPostingAtsIdentity(uid, job.externalJobId);
  if (resolution.kind !== "resolved") return {};
  return {
    trackingVersion: 2,
    atsJobId: resolution.identity.canonicalId,
    atsProvider: resolution.identity.provider,
    atsUrl: resolution.atsJob.canonicalUrl,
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
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  try {
    const docRef = getApplicationDocRef(uid, application.source, application.externalJobId);
    const existingSnap = await getDoc(docRef);
    const existingApplication = existingSnap.exists()
      ? (existingSnap.data() as Application)
      : null;

    const payload = createApplicationSavePayload(
      application,
      existingApplication,
      serverTimestamp
    );

    await setDoc(docRef, payload, { merge: true });
  } catch (error) {
    console.error("AppliedYet: Failed to save application:", error);
    throw error;
  }
}

/**
 * High-level helper to mark a job as applied in Firestore.
 * Conforms to Day 3 core workflow requirements.
 */
export async function markJobAsApplied(uid: string, job: Job): Promise<void> {
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }
  if (!job.externalJobId) {
    throw new Error("Cannot track job without valid externalJobId.");
  }

  await ensureGreenhouseAtsJob(uid, job);
  await recordGreenhouseManualConfirmation(uid, job);
  const linkedInAtsMetadata = await getVerifiedLinkedInAtsMetadata(uid, job);
  const docRef = getApplicationDocRef(uid, job.source, job.externalJobId);
  const existingSnap = await getDoc(docRef);
  const existingApplication = existingSnap.exists()
    ? (existingSnap.data() as Application)
    : null;
  if (
    existingApplication?.atsJobId &&
    linkedInAtsMetadata.atsJobId &&
    existingApplication.atsJobId !== linkedInAtsMetadata.atsJobId
  ) {
    throw new Error("Application is already linked to another ATS job.");
  }

  const existingCompany = existingApplication?.company;
  const existingLocation = existingApplication?.location;
  const existingTitle = existingApplication?.title;

  const company = !isFallbackCompany(job.company)
    ? job.company
    : (!isFallbackCompany(existingCompany) ? existingCompany! : (job.company || "Unknown Company"));

  const location = !isFallbackLocation(job.location)
    ? job.location
    : (!isFallbackLocation(existingLocation) ? existingLocation! : (job.location || "Location not specified"));

  const title = !isFallbackTitle(job.title)
    ? job.title
    : (!isFallbackTitle(existingTitle) ? existingTitle! : (job.title || "Job Title"));

  const payload: WithFieldValue<Application> = {
    source: job.source,
    externalJobId: job.externalJobId,
    company,
    title,
    location,
    url: job.url || existingApplication?.url || "",
    status: "applied",
    appliedAt: existingApplication?.appliedAt || serverTimestamp(),
    createdAt: existingApplication?.createdAt || serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...(job.source === "greenhouse" ? {
      trackingVersion: 2,
      atsJobId: job.externalJobId,
      atsProvider: "greenhouse" as const,
      atsUrl: job.url,
    } : linkedInAtsMetadata),
  };

  await setDoc(docRef, payload, { merge: true });
}

/**
 * Saves a job as an in-progress record. This deliberately does not set
 * appliedAt: only an explicit Mark as Applied confirmation can do that.
 */
export async function saveJobAsInProgress(uid: string, job: Job): Promise<void> {
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }
  if (!job.externalJobId) {
    throw new Error("Cannot track job without valid externalJobId.");
  }

  await ensureGreenhouseAtsJob(uid, job);
  const linkedInAtsMetadata = await getVerifiedLinkedInAtsMetadata(uid, job);
  await saveApplication(uid, {
    source: job.source,
    externalJobId: job.externalJobId,
    company: job.company,
    title: job.title,
    location: job.location,
    url: job.url,
    status: "saved",
    appliedAt: null,
    ...(job.source === "greenhouse" ? {
      trackingVersion: 2,
      atsJobId: job.externalJobId,
      atsProvider: "greenhouse" as const,
      atsUrl: job.url,
    } : linkedInAtsMetadata),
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
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  try {
    const docRef = getApplicationDocRef(uid, source, externalJobId);
    const updates: WithFieldValue<Partial<Application>> = createApplicationStatusUpdate(
      status,
      serverTimestamp()
    );

    await updateDoc(docRef, updates as Record<string, unknown>);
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
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  const docRef = getApplicationDocumentIdRef(uid, documentId);
  const updates: WithFieldValue<Partial<Application>> = createApplicationStatusUpdate(
    status,
    serverTimestamp()
  );
  await updateDoc(docRef, updates as Record<string, unknown>);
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
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  try {
    const docRef = getApplicationDocRef(uid, source, externalJobId);
    await deleteDoc(docRef);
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
  if (!isFirebaseConfigured() || !db || !uid) {
    throw new Error("Firebase is not configured or user is unauthenticated.");
  }

  await deleteDoc(getApplicationDocumentIdRef(uid, documentId));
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
