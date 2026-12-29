const QUOTA_COOLDOWN_MS = 30 * 60_000;
let suspendedUntil = 0;

export const FIRESTORE_QUOTA_USER_MESSAGE = "Firestore usage quota exceeded. Application status is temporarily unavailable.";
export function isFirestoreQuotaSuspended(now = Date.now()): boolean { return now < suspendedUntil; }
export function suspendFirestoreQuotaRequests(now = Date.now()): void { suspendedUntil = Math.max(suspendedUntil, now + QUOTA_COOLDOWN_MS); }
export function clearFirestoreQuotaProtection(): void { suspendedUntil = 0; }
export function firestoreErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
}
export function isFirestoreQuotaError(error: unknown): boolean { return firestoreErrorCode(error) === "resource-exhausted"; }
