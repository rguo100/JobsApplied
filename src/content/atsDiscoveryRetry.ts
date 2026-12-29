export const DISCOVERY_FAILURE_COOLDOWN_MS = 30_000;
export const DISCOVERY_MAX_AUTOMATIC_ATTEMPTS = 3;
export const DISCOVERY_QUOTA_COOLDOWN_MS = 30 * 60_000;

type Entry = { attempts: number; automaticAttempts: number; retryAt: number; inFlight: boolean; succeeded: boolean; permanent: boolean };
export type DiscoveryEligibility = "allowed" | "in_flight" | "succeeded" | "permanent" | "cooldown" | "attempts_exhausted" | "quota_suspended";

/** Page-context retry gate. It never schedules retries; later natural extraction
 * events may retry only after the bounded cooldown. */
export class AtsDiscoveryRetryGate {
  private entries = new Map<string, Entry>();
  private quotaUntil = 0;
  private quotaProject: string;

  constructor(projectKey = "firebase-project") { this.quotaProject = projectKey; }

  eligibility(key: string, now = Date.now()): DiscoveryEligibility {
    if (now < this.quotaUntil) return "quota_suspended";
    const entry = this.entries.get(key);
    if (!entry) return "allowed";
    if (entry.inFlight) return "in_flight";
    if (entry.succeeded) return "succeeded";
    if (entry.permanent) return "permanent";
    if (entry.automaticAttempts >= DISCOVERY_MAX_AUTOMATIC_ATTEMPTS) return "attempts_exhausted";
    return now < entry.retryAt ? "cooldown" : "allowed";
  }

  begin(key: string, now = Date.now(), explicit = false): boolean {
    const current = this.entries.get(key);
    if (current?.inFlight || current?.succeeded || current?.permanent) return false;
    if (now < this.quotaUntil) {
      if (!explicit) return false;
      this.quotaUntil = 0;
    }
    if (!explicit && this.eligibility(key, now) !== "allowed") return false;
    const entry = current || { attempts: 0, automaticAttempts: 0, retryAt: 0, inFlight: false, succeeded: false, permanent: false };
    if (!explicit && entry.automaticAttempts >= DISCOVERY_MAX_AUTOMATIC_ATTEMPTS) return false;
    entry.attempts++;
    if (!explicit) entry.automaticAttempts++;
    entry.inFlight = true;
    this.entries.set(key, entry);
    return true;
  }

  finish(key: string, result: { success?: boolean; permanent?: boolean; quotaExceeded?: boolean }, now = Date.now()): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.inFlight = false;
    if (result.success) { entry.succeeded = true; return; }
    if (result.permanent) { entry.permanent = true; return; }
    if (result.quotaExceeded) { this.suspendQuota(now); return; }
    const exponent = Math.max(0, entry.attempts - 1);
    entry.retryAt = now + DISCOVERY_FAILURE_COOLDOWN_MS * (2 ** exponent);
  }

  suspendQuota(now = Date.now()): void { this.quotaUntil = Math.max(this.quotaUntil, now + DISCOVERY_QUOTA_COOLDOWN_MS); }
  isQuotaSuspended(now = Date.now()): boolean { return now < this.quotaUntil; }
  projectKey(): string { return this.quotaProject; }
}
