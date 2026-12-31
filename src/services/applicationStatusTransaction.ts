import { runTransaction, serverTimestamp, type DocumentReference, type Firestore, type WithFieldValue } from "firebase/firestore/lite";
import type { Application, ApplicationStatus } from "../types/application";
import { createApplicationStatusUpdate } from "./applicationStatusUpdate";

/** Reads the authoritative current status and atomically writes its first-event
 * timestamps with the status transition. Firestore retries this callback when
 * concurrent transactions modify the same application document. */
export async function updateApplicationStatusTransaction(
  firestore: Firestore,
  documentReference: DocumentReference,
  nextStatus: ApplicationStatus,
): Promise<void> {
  await runTransaction(firestore, async (transaction) => {
    const snapshot = await transaction.get(documentReference);
    if (!snapshot.exists()) throw new Error("Application was not found.");
    const current = snapshot.data() as Application;
    const timestamp = serverTimestamp();
    const updates: WithFieldValue<Partial<Application>> = createApplicationStatusUpdate(
      nextStatus,
      timestamp,
      current.status,
      current,
    );
    transaction.update(documentReference, updates as Record<string, unknown>);
  });
}
