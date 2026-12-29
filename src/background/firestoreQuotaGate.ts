export const FIRESTORE_QUOTA_COOLDOWN_MS = 30 * 60_000;

/** MV3 service-worker-wide circuit breaker. It is intentionally project scoped,
 * survives account switching for the cooldown, and uses no retry timer. */
export class FirestoreQuotaGate {
  private suspendedUntil = 0;
  suspend(now = Date.now()): void { this.suspendedUntil = Math.max(this.suspendedUntil, now + FIRESTORE_QUOTA_COOLDOWN_MS); }
  restore(until: number): void { this.suspendedUntil = Math.max(this.suspendedUntil, until); }
  clear(): void { this.suspendedUntil = 0; }
  isSuspended(now = Date.now()): boolean { return now < this.suspendedUntil; }
  remainingMs(now = Date.now()): number { return Math.max(0, this.suspendedUntil - now); }
}

export function firebaseErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}
