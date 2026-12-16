/**
 * Read-only, tab-scoped state for the development historical-backfill PoC.
 * It deliberately has no Firebase imports: evidence collected here is never
 * persisted to Firestore.
 */
export const HISTORICAL_ATS_PROBE_STORAGE_KEY = "appliedyet.historicalAtsProbe.v1";
export const HISTORICAL_ATS_PROBE_TTL_MS = 5 * 60 * 1000;
export const HISTORICAL_ATS_PROBE_MAX_ITEMS = 10;
export type HistoricalAtsProbeLifecycle = "IDLE" | "RUNNING" | "PAUSING" | "PAUSED" | "COMPLETED" | "STOPPED" | "BLOCKED" | "FAILED";

export type HistoricalAtsProbeOutcome =
  | "VERIFIED_DESTINATION" | "JOB_UNAVAILABLE" | "UNSUPPORTED_ATS" | "EASY_APPLY"
  | "NO_DESTINATION" | "IDENTITY_MISMATCH" | "AMBIGUOUS_DESTINATION" | "TIMEOUT"
  | "ACCESS_RESTRICTED" | "ALREADY_APPLIED_NO_DESTINATION" | "JOB_CLOSED_NO_DESTINATION" | "ERROR" | "CANCELLED";

/** Sanitized state for the optional, isolated redirect resolver. */
export type HistoricalAtsRedirectDiagnostic =
  | "permission_not_granted" | "resolver_not_invoked" | "opaque_redirect"
  | "unsupported_final_destination" | "timeout_or_network_failure" | "resolved";

export interface HistoricalAtsProbeRequest {
  documentId: string;
  linkedInPostingId: string;
  company?: string;
  title?: string;
}

export interface HistoricalAtsProbeResult extends HistoricalAtsProbeRequest {
  observedPostingId?: string;
  proposedAtsJobId?: string;
  canonicalUrl?: string;
  destinationSource?: "NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE" | "BOTH";
  unsupportedDestinationHostname?: string;
  unsupportedDestinationPath?: string;
  unsupportedReason?: "unsupported_host" | "unsupported_url_format";
  redirectDiagnostic?: HistoricalAtsRedirectDiagnostic;
  outcome: HistoricalAtsProbeOutcome;
  reason: string;
  durationMs?: number;
}

export interface HistoricalAtsProbeRun {
  runId: string;
  tabId: number;
  requested: HistoricalAtsProbeRequest[];
  results: HistoricalAtsProbeResult[];
  activeIndex: number;
  expiresAt: number;
  activeStartedAt?: number;
  lifecycle: HistoricalAtsProbeLifecycle;
  uid: string;
  /** Legacy UI compatibility; lifecycle is authoritative. */
  stopped?: boolean;
}

export function isValidProbeRequest(value: unknown): value is HistoricalAtsProbeRequest {
  return Boolean(value && typeof value === "object" &&
    typeof (value as HistoricalAtsProbeRequest).documentId === "string" && (value as HistoricalAtsProbeRequest).documentId.trim() &&
    /^\d+$/.test((value as HistoricalAtsProbeRequest).linkedInPostingId));
}

export function activeProbeRequest(run: HistoricalAtsProbeRun): HistoricalAtsProbeRequest | null {
  return run.lifecycle !== "RUNNING" || Date.now() >= run.expiresAt ? null : run.requested[run.activeIndex] || null;
}

export function appendProbeResult(run: HistoricalAtsProbeRun, result: HistoricalAtsProbeResult): HistoricalAtsProbeRun {
  const active = activeProbeRequest(run);
  if (!active || active.documentId !== result.documentId || active.linkedInPostingId !== result.linkedInPostingId) return run;
  return { ...run, results: [...run.results, { ...result, durationMs: result.durationMs ?? Math.max(0, Date.now() - (run.activeStartedAt || Date.now())) }], activeIndex: run.activeIndex + 1, activeStartedAt: undefined };
}
