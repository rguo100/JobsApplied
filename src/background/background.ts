import { auth, isFirebaseConfigured } from "../firebase/config";
import { onAuthStateChanged, GoogleAuthProvider, signInWithCredential } from "firebase/auth/web-extension";
import { isInvalidCredentialError, evictCachedAuthToken } from "../utils/authRecovery";
import {
  markJobAsApplied,
  deleteApplication,
} from "../services/applicationService";
import { subscribeToResolvedApplicationStatus } from "../services/applicationStatusResolver";
import { createApplicationStatusResponse } from "./applicationStatusResponse";
import { ExtensionMessage, Job } from "../types/job";
import { Application } from "../types/application";
import {
  beginSubscription,
  invalidateSubscriptions,
  isCurrentSubscription,
} from "./subscriptionGeneration";
import { persistVerifiedHistoricalLinkedInAssociation } from "../services/atsJobService";
import { isCanonicalAtsUrl, parseAtsJobId } from "../types/ats";
import type { LinkedInApplyStartedMessage } from "../content/linkedinApplyDiscovery";
import { detectAtsJob } from "../content/atsDetection";
import { verifiedSubscriptionCanonicalUrl } from "./subscriptionCanonicalEvidence";

import type {
  GreenhouseAssociationResponse,
  GreenhouseConfirmLinkMessage,
  GreenhouseDetectedMessage,
  GreenhouseProfileGetMessage,
  GreenhouseProfileResponse,
  GreenhouseProfileSaveMessage,
} from "../types/greenhouse";
import {
  getApplicantProfile,
  upsertApplicantProfile,
} from "../services/applicantProfileService";
import type { ApplicantProfileInput } from "../types/applicantProfile";
import {
  createDiscoverySession,
  DiscoverySession,
  markSessionLinked,
  removeExpiredSessions,
  resolveAssociation,
} from "./discoverySession";
import {
  activeProbeRequest,
  appendProbeResult,
  HISTORICAL_ATS_PROBE_MAX_ITEMS,
  HISTORICAL_ATS_PROBE_STORAGE_KEY,
  HISTORICAL_ATS_PROBE_TTL_MS,
  HistoricalAtsProbeRequest,
  HistoricalAtsProbeResult,
  HistoricalAtsProbeRun,
  isValidProbeRequest,
} from "./historicalAtsBackfillProbe";
import { resolveRecruitmentRedirect } from "./recruitmentRedirectResolver";
import { FirestoreQuotaGate, FIRESTORE_QUOTA_COOLDOWN_MS, firebaseErrorCode } from "./firestoreQuotaGate";

const firestoreQuotaGate = new FirestoreQuotaGate();
const QUOTA_STATUS_MESSAGE = "Firestore usage quota exceeded. Application status is temporarily unavailable.";
const FIRESTORE_QUOTA_STORAGE_KEY = "appliedyet.firestoreQuotaSuspendedUntil.v1";

async function isProjectQuotaSuspended(): Promise<boolean> {
  try {
    const stored = await chrome.storage.session.get(FIRESTORE_QUOTA_STORAGE_KEY);
    const until = stored[FIRESTORE_QUOTA_STORAGE_KEY];
    if (typeof until === "number" && until > Date.now()) {
      firestoreQuotaGate.restore(until);
      return true;
    }
    if (until !== undefined) await chrome.storage.session.remove(FIRESTORE_QUOTA_STORAGE_KEY);
    return firestoreQuotaGate.isSuspended();
  } catch {
    // A storage failure must not drop a known project quota circuit.
    if (!firestoreQuotaGate.isSuspended()) firestoreQuotaGate.suspend();
    return true;
  }
}

function activateFirestoreQuotaProtection(): void {
  firestoreQuotaGate.suspend();
  void chrome.storage.session.set({ [FIRESTORE_QUOTA_STORAGE_KEY]: Date.now() + FIRESTORE_QUOTA_COOLDOWN_MS }).catch(() => {});
  for (const [port, state] of activePorts) {
    invalidateSubscriptions(state);
    const active = state.subscription;
    active?.unsubscribe();
    state.subscription = null;
    const target = active || state.requested;
    if (target) try { port.postMessage({ type: "APPLICATION_ERROR", source: target.source, externalJobId: target.externalJobId, error: QUOTA_STATUS_MESSAGE, resolutionKind: "quota_exceeded" } as ExtensionMessage); } catch { /* disconnected */ }
  }
  try { chrome.runtime.sendMessage({ type: "FIRESTORE_QUOTA_EXCEEDED", error: QUOTA_STATUS_MESSAGE }); } catch { /* no popup */ }
}

const DISCOVERY_STORAGE_KEY = "appliedyet.discoverySessions.v1";
const HISTORICAL_ATS_PROBE_ISOLATED_TABS_KEY = "appliedyet.historicalAtsProbe.isolatedTabs.v1";
const HISTORICAL_ATS_BACKFILL_CONFIRMATION_KEY = "appliedyet.historicalAtsBackfill.confirmation.v1";
const HISTORICAL_ATS_PROBE_LEDGER_KEY = "appliedyet.historicalAtsProbe.ledger.v1";
// Increment only when adding a strict destination detector. Unsupported
// records from older detector versions then become eligible once, while
// NO_DESTINATION and other terminal evidence stays ledgered.
export const HISTORICAL_ATS_DETECTOR_VERSION = 7;
const HISTORICAL_ATS_BACKFILL_CONFIRMATION_TTL_MS = 2 * 60 * 1000;
let historicalBackfillPersistenceInFlight = false;

interface HistoricalAtsBackfillConfirmation {
  confirmationId: string;
  uid: string;
  runId: string;
  documentIds: string[];
  expiresAt: number;
}
interface HistoricalAtsProbeLedger {
  uid: string;
  entries: Record<string, { outcome: HistoricalAtsProbeResult["outcome"]; updatedAt: number; detectorVersion?: number }>;
}
function logHistoricalBackfillStage(stage: string, details: Record<string, unknown> = {}): void {
  console.info("[AppliedYet Historical Backfill]", { stage, ...details });
}

async function isolatedProbeTabs(): Promise<number[]> {
  const value = await chrome.storage.session.get(HISTORICAL_ATS_PROBE_ISOLATED_TABS_KEY);
  return Array.isArray(value[HISTORICAL_ATS_PROBE_ISOLATED_TABS_KEY]) ? value[HISTORICAL_ATS_PROBE_ISOLATED_TABS_KEY].filter((id): id is number => typeof id === "number") : [];
}
async function setProbeTabIsolated(tabId: number): Promise<void> {
  const tabs = await isolatedProbeTabs();
  if (!tabs.includes(tabId)) await chrome.storage.session.set({ [HISTORICAL_ATS_PROBE_ISOLATED_TABS_KEY]: [...tabs, tabId] });
}
async function isProbeTabIsolated(tabId: number | undefined): Promise<boolean> { return tabId !== undefined && (await isolatedProbeTabs()).includes(tabId); }

function probeRunId(): string { return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`; }
async function readStoredHistoricalProbe(): Promise<HistoricalAtsProbeRun | null> {
  const stored = await chrome.storage.session.get(HISTORICAL_ATS_PROBE_STORAGE_KEY);
  const run = stored[HISTORICAL_ATS_PROBE_STORAGE_KEY] as HistoricalAtsProbeRun | undefined;
  if (!run || run.expiresAt <= Date.now()) return null;
  return run;
}
async function readHistoricalProbe(): Promise<HistoricalAtsProbeRun | null> {
  const run = await readStoredHistoricalProbe();
  return run?.lifecycle === "STOPPED" || run?.lifecycle === "BLOCKED" ? null : run;
}
async function writeHistoricalProbe(run: HistoricalAtsProbeRun | null): Promise<void> {
  if (!run) await chrome.storage.session.remove(HISTORICAL_ATS_PROBE_STORAGE_KEY);
  else await chrome.storage.session.set({ [HISTORICAL_ATS_PROBE_STORAGE_KEY]: run });
}
async function readHistoricalBackfillConfirmation(): Promise<HistoricalAtsBackfillConfirmation | null> {
  const stored = await chrome.storage.session.get(HISTORICAL_ATS_BACKFILL_CONFIRMATION_KEY);
  const confirmation = stored[HISTORICAL_ATS_BACKFILL_CONFIRMATION_KEY] as HistoricalAtsBackfillConfirmation | undefined;
  if (!confirmation || confirmation.expiresAt <= Date.now()) return null;
  return confirmation;
}
async function writeHistoricalBackfillConfirmation(confirmation: HistoricalAtsBackfillConfirmation | null): Promise<void> {
  if (!confirmation) await chrome.storage.session.remove(HISTORICAL_ATS_BACKFILL_CONFIRMATION_KEY);
  else await chrome.storage.session.set({ [HISTORICAL_ATS_BACKFILL_CONFIRMATION_KEY]: confirmation });
}
async function readHistoricalProbeLedger(uid: string): Promise<HistoricalAtsProbeLedger> {
  const stored = await chrome.storage.local.get(HISTORICAL_ATS_PROBE_LEDGER_KEY);
  const ledger = stored[HISTORICAL_ATS_PROBE_LEDGER_KEY] as HistoricalAtsProbeLedger | undefined;
  return ledger?.uid === uid && ledger.entries && typeof ledger.entries === "object" ? ledger : { uid, entries: {} };
}
async function recordHistoricalProbeLedger(uid: string, result: HistoricalAtsProbeResult): Promise<void> {
  // Verified evidence remains retryable until an explicitly confirmed write;
  // the ledger is only for records that discovery cannot currently resolve.
  if (result.outcome === "CANCELLED" || result.outcome === "VERIFIED_DESTINATION") return;
  const ledger = await readHistoricalProbeLedger(uid);
  await chrome.storage.local.set({ [HISTORICAL_ATS_PROBE_LEDGER_KEY]: { ...ledger, entries: { ...ledger.entries, [result.documentId]: { outcome: result.outcome, updatedAt: Date.now(), detectorVersion: HISTORICAL_ATS_DETECTOR_VERSION } } } satisfies HistoricalAtsProbeLedger });
}
function isRetryableRedirectCheckpointResult(result: HistoricalAtsProbeResult | undefined): boolean {
  return result?.outcome === "UNSUPPORTED_ATS"
    && (result.unsupportedDestinationHostname === "grnh.se" || result.unsupportedDestinationHostname === "tnl2.jometer.com");
}
export function canRetryHistoricalProbeEntry(
  entry: HistoricalAtsProbeLedger["entries"][string] | undefined,
  documentId: string,
  checkpoint: HistoricalAtsProbeRun | null,
): boolean {
  return !entry || entry.outcome === "VERIFIED_DESTINATION"
    || (entry.outcome === "UNSUPPORTED_ATS" && entry.detectorVersion !== HISTORICAL_ATS_DETECTOR_VERSION)
    || isRetryableRedirectCheckpointResult(checkpoint?.results.find((result) => result.documentId === documentId));
}
function verifiedHistoricalBackfillResults(run: HistoricalAtsProbeRun, documentIds: unknown): HistoricalAtsProbeResult[] | null {
  if (!Array.isArray(documentIds) || !documentIds.length || documentIds.length > HISTORICAL_ATS_PROBE_MAX_ITEMS || documentIds.some((id) => typeof id !== "string")) return null;
  const uniqueIds = [...new Set(documentIds as string[])];
  if (uniqueIds.length !== documentIds.length || run.expiresAt <= Date.now() || ["RUNNING", "PAUSING", "STOPPED", "BLOCKED", "FAILED"].includes(run.lifecycle)) return null;
  const selected = uniqueIds.map((documentId) => run.results.filter((result) => result.documentId === documentId));
  if (selected.some((matches) => matches.length !== 1)) return null;
  for (const [result] of selected) {
    const request = run.requested.find((candidate) => candidate.documentId === result.documentId);
    if (!request || request.linkedInPostingId !== result.linkedInPostingId || result.observedPostingId !== request.linkedInPostingId || result.outcome !== "VERIFIED_DESTINATION" || !result.proposedAtsJobId || !result.canonicalUrl || !result.destinationSource) return null;
    try {
      const identity = parseAtsJobId(result.proposedAtsJobId);
      if (!isCanonicalAtsUrl(identity, result.canonicalUrl)) return null;
    } catch { return null; }
  }
  return selected.map(([result]) => result);
}
function linkedInJobUrl(postingId: string): string { return `https://www.linkedin.com/jobs/view/${postingId}/`; }
async function advanceHistoricalProbe(run: HistoricalAtsProbeRun): Promise<void> {
  const next = activeProbeRequest(run);
  if (!next) return;
  const started = { ...run, activeStartedAt: Date.now() };
  await writeHistoricalProbe(started);
  await chrome.tabs.update(run.tabId, { url: linkedInJobUrl(next.linkedInPostingId) });
}
function isProbeExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return Boolean(sender.url && sender.url.startsWith(chrome.runtime.getURL("backfill-poc.html")));
}
async function hasRecruitmentRedirectPermission(rawUrl: string): Promise<boolean> {
  let origin: string;
  try {
    const url = new URL(rawUrl);
    if (url.hostname !== "grnh.se" && url.hostname !== "tnl2.jometer.com") return false;
    origin = `${url.origin}/*`;
  } catch { return false; }
  return new Promise((resolve) => chrome.permissions.contains({ origins: [origin] }, (granted) => resolve(Boolean(granted) && !chrome.runtime.lastError)));
}
export function isHistoricalProbeMessage(message: unknown): message is Record<string, unknown> {
  return Boolean(message && typeof message === "object" && "type" in message && (
    String((message as { type: unknown }).type).startsWith("HISTORICAL_ATS_PROBE_")
    || String((message as { type: unknown }).type).startsWith("HISTORICAL_ATS_BACKFILL_")
    || (message as { type: unknown }).type === "HISTORICAL_ATS_RESOLVE_REDIRECT"
  ));
}
export async function handleHistoricalProbeMessage(message: Record<string, unknown>, sender: chrome.runtime.MessageSender): Promise<unknown> {
  if (!__APPLIEDYET_HISTORICAL_POC__) return { success: false, error: "Historical backfill PoC is disabled in this build." };
  if (message.type === "HISTORICAL_ATS_RESOLVE_REDIRECT") {
    const run = await readHistoricalProbe();
    const active = run && sender.tab?.id === run.tabId ? activeProbeRequest(run) : null;
    if (!run || !active || message.runId !== run.runId || message.documentId !== active.documentId || message.linkedInPostingId !== active.linkedInPostingId || typeof message.redirectUrl !== "string") return { success: false, error: "The isolated redirect request was not current." };
    if (!await hasRecruitmentRedirectPermission(message.redirectUrl)) return { success: true, outcome: "permission_not_granted", reason: "Optional permission for the allowlisted redirect host was not granted." };
    const resolution = await resolveRecruitmentRedirect(message.redirectUrl);
    if (resolution.kind === "resolved") return { success: true, outcome: "resolved", atsJobId: resolution.detection.identity.canonicalId, canonicalUrl: resolution.detection.canonicalUrl };
    if (resolution.kind === "unsupported_destination") return { success: true, outcome: "unsupported_final_destination", reason: "The allowlisted redirect did not resolve to a supported strict ATS destination." };
    return { success: true, outcome: resolution.diagnostic === "opaque_redirect" ? "opaque_redirect" : "timeout_or_network_failure", reason: resolution.reason };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_START") {
    if (!isProbeExtensionPage(sender)) return { success: false, error: "Development-only runner is unavailable from this page." };
    let requested = Array.isArray(message.items) ? message.items.filter(isValidProbeRequest) : [];
    if (!requested.length || requested.length > HISTORICAL_ATS_PROBE_MAX_ITEMS || requested.length !== (message.items as unknown[]).length) return { success: false, error: `Select one to ${HISTORICAL_ATS_PROBE_MAX_ITEMS} distinct LinkedIn postings.` };
    if (new Set(requested.map((item) => item.documentId)).size !== requested.length || new Set(requested.map((item) => item.linkedInPostingId)).size !== requested.length) return { success: false, error: "Selections must be distinct." };
    let uid: string;
    try { uid = await requireAuthenticatedUid(); } catch (error) { return { success: false, error: error instanceof Error ? error.message : "Sign in through AppliedYet first." }; }
    const ledger = await readHistoricalProbeLedger(uid);
    const checkpoint = await readStoredHistoricalProbe();
    requested = requested.filter((item) => canRetryHistoricalProbeEntry(ledger.entries[item.documentId], item.documentId, checkpoint?.uid === uid ? checkpoint : null));
    if (!requested.length) return { success: false, error: "Every selected record already has a saved discovery outcome." };
    // Do not load any LinkedIn URL until the dry-run state is durable. This
    // prevents a content-script initialization race with normal persistence.
    const tab = await chrome.tabs.create({ url: "about:blank", active: true });
    if (tab.id === undefined) return { success: false, error: "Chrome did not create the dedicated LinkedIn tab." };
    const run: HistoricalAtsProbeRun = { runId: probeRunId(), tabId: tab.id, uid, requested, results: [], activeIndex: 0, expiresAt: Date.now() + HISTORICAL_ATS_PROBE_TTL_MS, lifecycle: "RUNNING" };
    // Persist isolation before moving the tab to a selected posting. A newly
    // injected content script must see this record before normal discovery.
    await setProbeTabIsolated(tab.id);
    await writeHistoricalProbe(run);
    await advanceHistoricalProbe(run);
    return { success: true, run };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_STOP") {
    if (!isProbeExtensionPage(sender)) return { success: false };
    const run = await readHistoricalProbe();
    if (!run) return { success: true, run: null };
    const active = activeProbeRequest(run);
    const stopped = active ? appendProbeResult(run, { ...active, outcome: "CANCELLED", reason: "Stopped by the user." }) : run;
    await writeHistoricalProbe({ ...stopped, lifecycle: "STOPPED" });
    return { success: true, run: { ...stopped, lifecycle: "STOPPED" } };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_PAUSE") {
    if (!isProbeExtensionPage(sender)) return { success: false };
    const run = await readHistoricalProbe(); if (!run) return { success: false };
    const lifecycle = run.activeStartedAt ? "PAUSING" : "PAUSED";
    const updated = { ...run, lifecycle } as HistoricalAtsProbeRun; await writeHistoricalProbe(updated); return { success: true, run: updated };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_RESUME") {
    if (!isProbeExtensionPage(sender)) return { success: false };
    const run = await readStoredHistoricalProbe(); if (!run || run.lifecycle !== "PAUSED") return { success: false };
    const uid = await requireAuthenticatedUid(); if (uid !== run.uid) return { success: false, error: "Account changed." };
    const updated = { ...run, lifecycle: "RUNNING" as const }; await writeHistoricalProbe(updated); await advanceHistoricalProbe(updated); return { success: true, run: updated };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_STATUS") {
    if (!isProbeExtensionPage(sender)) return { success: false };
    return { success: true, run: await readHistoricalProbe() };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_LEDGER") {
    if (!isProbeExtensionPage(sender)) return { success: false };
    try {
      const uid = await requireAuthenticatedUid();
      const checkpoint = await readStoredHistoricalProbe();
      return { success: true, documentIds: Object.entries((await readHistoricalProbeLedger(uid)).entries).filter(([documentId, entry]) => !canRetryHistoricalProbeEntry(entry, documentId, checkpoint?.uid === uid ? checkpoint : null)).map(([documentId]) => documentId) };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : "Sign in through AppliedYet first." }; }
  }
  if (message.type === "HISTORICAL_ATS_BACKFILL_PREPARE") {
    logHistoricalBackfillStage("prepare-received");
    if (!isProbeExtensionPage(sender) || typeof message.runId !== "string") { logHistoricalBackfillStage("prepare-rejected", { reason: "invalid-sender-or-run" }); return { success: false, error: "Development-only backfill is unavailable from this page." }; }
    const run = await readStoredHistoricalProbe();
    let uid: string;
    try { uid = await requireAuthenticatedUid(); } catch (error) { logHistoricalBackfillStage("prepare-rejected", { reason: "authentication" }); return { success: false, error: error instanceof Error ? error.message : "Sign in through AppliedYet first." }; }
    if (!run || run.runId !== message.runId || run.uid !== uid) { logHistoricalBackfillStage("prepare-rejected", { reason: "checkpoint-or-account" }); return { success: false, error: "The reviewed discovery evidence is no longer available for this account." }; }
    const results = verifiedHistoricalBackfillResults(run, message.documentIds);
    if (!results) { logHistoricalBackfillStage("prepare-rejected", { reason: "invalid-evidence" }); return { success: false, error: "Selected results are no longer verified, complete, or fresh." }; }
    const confirmation: HistoricalAtsBackfillConfirmation = {
      confirmationId: probeRunId(), uid, runId: run.runId, documentIds: results.map((result) => result.documentId), expiresAt: Date.now() + HISTORICAL_ATS_BACKFILL_CONFIRMATION_TTL_MS,
    };
    await writeHistoricalBackfillConfirmation(confirmation);
    logHistoricalBackfillStage("prepare-accepted", { count: confirmation.documentIds.length });
    return { success: true, confirmationId: confirmation.confirmationId, count: confirmation.documentIds.length };
  }
  if (message.type === "HISTORICAL_ATS_BACKFILL_CONFIRM") {
    logHistoricalBackfillStage("confirm-received");
    if (!isProbeExtensionPage(sender) || typeof message.runId !== "string" || typeof message.confirmationId !== "string" || historicalBackfillPersistenceInFlight) { logHistoricalBackfillStage("confirm-rejected", { reason: "invalid-request-or-in-flight" }); return { success: false, error: "Backfill persistence is unavailable or already in progress." }; }
    const confirmation = await readHistoricalBackfillConfirmation();
    let uid: string;
    try { uid = await requireAuthenticatedUid(); } catch (error) { logHistoricalBackfillStage("confirm-rejected", { reason: "authentication" }); return { success: false, error: error instanceof Error ? error.message : "Sign in through AppliedYet first." }; }
    if (!confirmation || confirmation.confirmationId !== message.confirmationId || confirmation.runId !== message.runId || confirmation.uid !== uid) { logHistoricalBackfillStage("confirm-rejected", { reason: "missing-or-mismatched-confirmation" }); return { success: false, error: "The explicit confirmation is missing, expired, or belongs to another account." }; }
    // Consume the one-time confirmation before any asynchronous writes so a
    // duplicate UI event cannot replay the reviewed selection.
    await writeHistoricalBackfillConfirmation(null);
    const run = await readStoredHistoricalProbe();
    if (!run || run.runId !== confirmation.runId || run.uid !== uid) { logHistoricalBackfillStage("confirm-rejected", { reason: "checkpoint-or-account" }); return { success: false, error: "The reviewed discovery checkpoint has changed." }; }
    const results = verifiedHistoricalBackfillResults(run, confirmation.documentIds);
    if (!results) { logHistoricalBackfillStage("confirm-rejected", { reason: "invalid-evidence" }); return { success: false, error: "The reviewed evidence is stale or no longer valid." }; }
    historicalBackfillPersistenceInFlight = true;
    logHistoricalBackfillStage("persistence-started", { count: results.length });
    try {
      const persisted = [] as Array<{ documentId: string; outcome: string }>;
      for (const result of results) {
        const currentUid = await requireAuthenticatedUid();
        if (currentUid !== uid) {
          persisted.push({ documentId: result.documentId, outcome: "CANCELLED" });
          continue;
        }
        const outcome = await persistVerifiedHistoricalLinkedInAssociation(uid, {
          documentId: result.documentId,
          linkedInPostingId: result.linkedInPostingId,
          atsJobId: result.proposedAtsJobId!,
          canonicalUrl: result.canonicalUrl!,
          company: result.company,
          title: result.title,
        });
        persisted.push({ documentId: result.documentId, outcome });
      }
      const outcomes = persisted.map((result) => result.outcome);
      logHistoricalBackfillStage(outcomes.includes("FAILED") ? "persistence-failed" : "persistence-committed", { outcomes });
      return { success: true, results: persisted };
    } catch (error) {
      logHistoricalBackfillStage("persistence-failed", { reason: "exception" });
      return { success: false, error: error instanceof Error ? error.message : "Historical backfill persistence failed." };
    } finally {
      historicalBackfillPersistenceInFlight = false;
    }
  }
  if (message.type === "HISTORICAL_ATS_PROBE_MODE") {
    const stored = await readStoredHistoricalProbe();
    const active = stored && sender.tab?.id === stored.tabId ? activeProbeRequest(stored) : null;
    // A stopped run remains an inert dry-run tab until its short TTL expires;
    // reloading it must never revive normal pre-navigation persistence.
    const isolated = await isProbeTabIsolated(sender.tab?.id);
    return { dryRun: isolated, runId: stored?.runId, requestedPostingId: isolated ? active?.linkedInPostingId : undefined, documentId: isolated ? active?.documentId : undefined };
  }
  if (message.type === "HISTORICAL_ATS_PROBE_EVIDENCE") {
    const run = await readHistoricalProbe();
    const active = run && sender.tab?.id === run.tabId ? activeProbeRequest(run) : null;
    if (!run || !active || message.runId !== run.runId || message.documentId !== active.documentId || message.linkedInPostingId !== active.linkedInPostingId) return { accepted: false };
    const result: HistoricalAtsProbeResult = {
      ...active,
      observedPostingId: typeof message.observedPostingId === "string" ? message.observedPostingId : undefined,
      proposedAtsJobId: typeof message.proposedAtsJobId === "string" ? message.proposedAtsJobId : undefined,
      canonicalUrl: typeof message.canonicalUrl === "string" ? message.canonicalUrl : undefined,
      destinationSource: message.destinationSource === "NATIVE_APPLY" || message.destinationSource === "NATIVE_APPLIED_COMPANY_SITE" || message.destinationSource === "BOTH" ? message.destinationSource : undefined,
      unsupportedDestinationHostname: typeof message.unsupportedDestinationHostname === "string" && /^[a-z0-9.-]{1,253}$/.test(message.unsupportedDestinationHostname) ? message.unsupportedDestinationHostname : undefined,
      unsupportedDestinationPath: typeof message.unsupportedDestinationPath === "string" && /^\/(?:[a-z]+|:[a-z]+)(?:\/(?:[a-z]+|:[a-z]+))*$/.test(message.unsupportedDestinationPath) ? message.unsupportedDestinationPath : undefined,
      unsupportedReason: message.unsupportedReason === "unsupported_host" || message.unsupportedReason === "unsupported_url_format" ? message.unsupportedReason : undefined,
      redirectDiagnostic: message.redirectDiagnostic === "permission_not_granted" || message.redirectDiagnostic === "resolver_not_invoked" || message.redirectDiagnostic === "opaque_redirect" || message.redirectDiagnostic === "unsupported_final_destination" || message.redirectDiagnostic === "timeout_or_network_failure" || message.redirectDiagnostic === "resolved" ? message.redirectDiagnostic : undefined,
      outcome: message.outcome as HistoricalAtsProbeResult["outcome"],
      reason: typeof message.reason === "string" ? message.reason : "No reason supplied.",
      durationMs: typeof message.durationMs === "number" ? message.durationMs : undefined,
    };
    const updated = appendProbeResult(run, result);
    if (updated === run) return { accepted: false };
    // Access challenges are terminal for the full run. Do not retry, skip,
    // or navigate to another historical posting after one is observed.
    const terminal = result.outcome === "ACCESS_RESTRICTED";
    const finalized = terminal ? { ...updated, lifecycle: "BLOCKED" as const } : updated.lifecycle === "PAUSING" ? { ...updated, lifecycle: "PAUSED" as const } : updated.activeIndex >= updated.requested.length ? { ...updated, lifecycle: "COMPLETED" as const } : updated;
    await writeHistoricalProbe(finalized);
    await recordHistoricalProbeLedger(run.uid, result);
    if (finalized.lifecycle === "RUNNING") await advanceHistoricalProbe(finalized);
    return { accepted: true };
  }
  return null;
}

function diagnosticRequestId(message: unknown): string {
  if (message && typeof message === "object" && "requestId" in message && typeof message.requestId === "string") {
    return message.requestId;
  }
  return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`;
}

function logMessageStage(requestId: string, stage: string, details: Record<string, unknown> = {}): void {
  console.info("[AppliedYet Background] Greenhouse message.", { requestId, stage, ...details });
}

async function readDiscoverySessions(): Promise<DiscoverySession[]> {
  const stored = await chrome.storage.session.get(DISCOVERY_STORAGE_KEY);
  const sessions = Array.isArray(stored[DISCOVERY_STORAGE_KEY])
    ? (stored[DISCOVERY_STORAGE_KEY] as DiscoverySession[])
    : [];
  const active = removeExpiredSessions(sessions, Date.now());
  if (active.length !== sessions.length) {
    await chrome.storage.session.set({ [DISCOVERY_STORAGE_KEY]: active });
  }
  return active;
}

async function writeDiscoverySessions(sessions: DiscoverySession[]): Promise<void> {
  await chrome.storage.session.set({
    [DISCOVERY_STORAGE_KEY]: removeExpiredSessions(sessions, Date.now()),
  });
}

function createSessionId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function requireAuthenticatedUid(requestId?: string): Promise<string> {
  const startedAt = Date.now();
  if (auth) await auth.authStateReady();
  if (requestId) {
    logMessageStage(requestId, "auth-ready", {
      durationMs: Date.now() - startedAt,
      signedIn: Boolean(auth?.currentUser),
    });
  }
  if (!auth?.currentUser) await attemptSilentSync();
  if (!auth?.currentUser) {
    throw new Error("Sign in through AppliedYet before linking this job.");
  }
  return auth.currentUser.uid;
}

async function linkDiscoverySession(
  sessions: DiscoverySession[],
  session: DiscoverySession,
  targetTabId: number,
  message: GreenhouseDetectedMessage | GreenhouseConfirmLinkMessage
): Promise<GreenhouseAssociationResponse> {
  try {
    // Navigation matching is session-only. Explicit historical repair uses the
    // separate, reviewed backfill confirmation message below.
    const updated = markSessionLinked(session, targetTabId, message.atsJobId);
    await writeDiscoverySessions(
      sessions.map((candidate) =>
        candidate.sessionId === session.sessionId ? updated : candidate
      )
    );
    return {
      status: "linked",
      atsJobId: message.atsJobId,
      linkedInPostingId: session.sourceJob.externalJobId,
    };
  } catch (error) {
    return {
      status: "error",
      atsJobId: message.atsJobId,
      error: error instanceof Error ? error.message : "Could not link this job.",
    };
  }
}

async function handleDiscoveryMessage(
  message:
    | LinkedInApplyStartedMessage
    | GreenhouseDetectedMessage
    | GreenhouseConfirmLinkMessage
    | GreenhouseProfileGetMessage
    | GreenhouseProfileSaveMessage,
  sender: chrome.runtime.MessageSender,
  requestId = diagnosticRequestId(message)
): Promise<GreenhouseAssociationResponse | GreenhouseProfileResponse | { success: boolean; outcome?: "persisted" | "already_linked" | "rejected" | "conflict" | "invalid_evidence" | "failed"; errorCode?: string; retryAfterMs?: number }> {
  if (sender.tab?.id !== undefined && await isProbeTabIsolated(sender.tab.id) && message.type === "LINKEDIN_APPLY_STARTED") {
    return { success: false, outcome: "rejected" };
  }
  if (message.type === "GREENHOUSE_PROFILE_GET") {
    try {
      const uid = await requireAuthenticatedUid(requestId);
      logMessageStage(requestId, "profile-read-started");
      const profile = await getApplicantProfile(uid);
      logMessageStage(requestId, "profile-read-completed", { exists: Boolean(profile) });
      if (!profile) return { status: "ok", profile: null };
      const {
        firstName,
        lastName,
        email,
        phone,
        city,
        region,
        country,
        linkedinUrl,
        githubUrl,
        portfolioUrl,
      } = profile;
      const safeProfile: ApplicantProfileInput = {
        firstName,
        lastName,
        email,
        ...(phone ? { phone } : {}),
        ...(city ? { city } : {}),
        ...(region ? { region } : {}),
        ...(country ? { country } : {}),
        ...(linkedinUrl ? { linkedinUrl } : {}),
        ...(githubUrl ? { githubUrl } : {}),
        ...(portfolioUrl ? { portfolioUrl } : {}),
      };
      return { status: "ok", profile: safeProfile };
    } catch (error) {
      logMessageStage(requestId, "profile-read-failed", {
        code: typeof error === "object" && error && "code" in error ? String(error.code) : "unknown",
      });
      const text = error instanceof Error ? error.message : "Could not load profile.";
      return text.includes("Sign in")
        ? { status: "signed_out", error: text }
        : { status: "error", error: text };
    }
  }

  if (message.type === "GREENHOUSE_PROFILE_SAVE") {
    try {
      const uid = await requireAuthenticatedUid(requestId);
      logMessageStage(requestId, "profile-write-started");
      await upsertApplicantProfile(uid, message.profile);
      logMessageStage(requestId, "profile-write-completed");
      return { status: "ok", profile: message.profile };
    } catch (error) {
      logMessageStage(requestId, "profile-write-failed", {
        code: typeof error === "object" && error && "code" in error ? String(error.code) : "unknown",
      });
      const text = error instanceof Error ? error.message : "Could not save profile.";
      return text.includes("Sign in")
        ? { status: "signed_out", error: text }
        : { status: "error", error: text };
    }
  }

  if (message.type === "LINKEDIN_APPLY_STARTED") {
    if (sender.tab?.id === undefined) { logMessageStage(requestId, "session-rejected", { reason: "missing-source-tab" }); return { success: false }; }
    // This is session-only navigation evidence and performs no Firestore work.
    const sessions = await readDiscoverySessions();
    sessions.push(
      createDiscoverySession(createSessionId(), sender.tab.id, message.job, Date.now())
    );
    await writeDiscoverySessions(sessions);
    logMessageStage(requestId, "session-created", { postingId: message.job.externalJobId, sessionCount: sessions.length });
    return { success: true };
  }

  const targetTabId = sender.tab?.id;
  if (targetTabId === undefined) {
    return { status: "unlinked", atsJobId: message.atsJobId };
  }
  const sessions = await readDiscoverySessions();

  if (message.type === "GREENHOUSE_CONFIRM_LINK") {
    const session = sessions.find((candidate) => candidate.sessionId === message.sessionId);
    if (!session) {
      return {
        status: "unlinked",
        atsJobId: message.atsJobId,
        error: "The LinkedIn discovery session expired.",
      };
    }
    return linkDiscoverySession(sessions, session, targetTabId, message);
  }

  const resolution = resolveAssociation(
    sessions,
    targetTabId,
    sender.tab?.openerTabId,
    message.atsJobId,
    Date.now()
  );
  logMessageStage(requestId, "session-match", { kind: resolution.kind, atsJobId: message.atsJobId, candidates: resolution.candidates.length });
  if (resolution.kind === "linked" && resolution.session) {
    return {
      status: "linked",
      atsJobId: message.atsJobId,
      linkedInPostingId: resolution.session.sourceJob.externalJobId,
    };
  }
  if (resolution.kind === "automatic" && resolution.session) {
    const updated = markSessionLinked(resolution.session, targetTabId, message.atsJobId);
    await writeDiscoverySessions(sessions.map((candidate) => candidate.sessionId === updated.sessionId ? updated : candidate));
    return { status: "linked", atsJobId: message.atsJobId, linkedInPostingId: resolution.session.sourceJob.externalJobId };
  }
  if (resolution.kind === "ambiguous") {
    return {
      status: "needs_confirmation",
      atsJobId: message.atsJobId,
      candidates: resolution.candidates.map((session) => ({
        sessionId: session.sessionId,
        linkedInPostingId: session.sourceJob.externalJobId,
        title: session.sourceJob.title,
        company: session.sourceJob.company,
      })),
    };
  }
  return { status: "unlinked", atsJobId: message.atsJobId };
}

// Track active content script ports and their subscriptions
interface PortSubscription {
  source: string;
  externalJobId: string;
  unsubscribe: () => void;
}

interface PortState {
  subscriptionGeneration: number;
  subscription: PortSubscription | null;
  requested?: { source: string; externalJobId: string };
}

const activePorts = new Map<chrome.runtime.Port, PortState>();

/**
 * Attempts silent token sync using cached Chrome identity credentials
 */
let silentSyncInFlight: Promise<boolean> | null = null;

function attemptSilentSync(): Promise<boolean> {
  if (silentSyncInFlight) return silentSyncInFlight;
  silentSyncInFlight = performSilentSync().finally(() => {
    silentSyncInFlight = null;
  });
  return silentSyncInFlight;
}

async function performSilentSync(): Promise<boolean> {
  if (!isFirebaseConfigured() || !auth) {
    return false;
  }
  if (auth.currentUser) {
    return true;
  }

  if (typeof chrome === "undefined" || !chrome.identity?.getAuthToken) {
    return false;
  }

  try {
    const token = await new Promise<string | undefined>((resolve) => {
      chrome.identity.getAuthToken({ interactive: false }, (tok) => {
        if (chrome.runtime.lastError || !tok) {
          resolve(undefined);
        } else {
          resolve(tok);
        }
      });
    });

    if (token) {
      try {
        const credential = GoogleAuthProvider.credential(null, token);
        await signInWithCredential(auth, credential);
        return true;
      } catch (signErr) {
        if (isInvalidCredentialError(signErr)) {
          console.warn(
            "[AppliedYet Background] Silent auth rejected invalid credential, evicting cached token"
          );
          await evictCachedAuthToken(token);
        } else {
          console.warn("[AppliedYet Background] Silent auth sync error:", signErr);
        }
        return false;
      }
    }
  } catch (err) {
    console.warn("[AppliedYet Background] Silent auth sync error:", err);
  }
  return false;
}

// Initialize auth state tracking
if (auth) {
  onAuthStateChanged(auth, (user) => {
    // Broadcast updated auth status to all connected content script ports
    const isAuthenticated = !!user;
    const uid = user?.uid;
    for (const port of activePorts.keys()) {
      try {
        port.postMessage({
          type: "AUTH_STATE_RESPONSE",
          isAuthenticated,
          uid,
        } as ExtensionMessage);
      } catch {
        // Port may be closing
      }
    }
  });

  // Attempt initial silent sync in background
  attemptSilentSync();
}

// Short-lived LinkedIn → Greenhouse discovery messages use one-off requests so
// they survive either page replacing its content script during navigation.
if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (message && typeof message === "object" && "type" in message && message.type === "FIRESTORE_QUOTA_STATUS") {
      void isProjectQuotaSuspended().then((suspended) => sendResponse({ suspended, retryAfterMs: firestoreQuotaGate.remainingMs() }));
      return true;
    }
    if (message && typeof message === "object" && "type" in message && message.type === "FIRESTORE_QUOTA_REPORT") {
      if ("code" in message && message.code === "resource-exhausted") activateFirestoreQuotaProtection();
      sendResponse({ accepted: true });
      return false;
    }
    if (isHistoricalProbeMessage(message)) {
      handleHistoricalProbeMessage(message as Record<string, unknown>, sender)
        .then((response) => {
          sendResponse(response);
          if (String(message.type).startsWith("HISTORICAL_ATS_BACKFILL_")) logHistoricalBackfillStage("response-sent", { type: String(message.type), success: Boolean(response && typeof response === "object" && "success" in response && response.success) });
        })
        .catch((error) => {
          if (String(message.type).startsWith("HISTORICAL_ATS_BACKFILL_")) logHistoricalBackfillStage("response-sent", { type: String(message.type), success: false, reason: "handler-exception" });
          sendResponse({ success: false, error: error instanceof Error ? error.message : "Historical probe failed." });
        });
      return true;
    }
    if (
      !message ||
      typeof message !== "object" ||
      !("type" in message) ||
      ![
        "LINKEDIN_APPLY_STARTED",
        "GREENHOUSE_JOB_DETECTED",
        "GREENHOUSE_CONFIRM_LINK",
        "GREENHOUSE_PROFILE_GET",
        "GREENHOUSE_PROFILE_SAVE",
      ].includes(String(message.type))
    ) {
      return false;
    }
    const requestId = diagnosticRequestId(message);
    logMessageStage(requestId, "received", { type: String(message.type) });
    handleDiscoveryMessage(
      message as
        | LinkedInApplyStartedMessage
        | GreenhouseDetectedMessage
        | GreenhouseConfirmLinkMessage
        | GreenhouseProfileGetMessage
        | GreenhouseProfileSaveMessage,
      sender,
      requestId
    )
      .then((response) => {
        sendResponse(response);
        logMessageStage(requestId, "response-delivered", {
          status: "status" in response ? response.status : ("success" in response && response.success ? "success" : "failed"),
        });
      })
      .catch((error) => {
        sendResponse({
          status: "error",
          atsJobId: "atsJobId" in message ? String(message.atsJobId) : "",
          error: error instanceof Error ? error.message : "Discovery failed.",
        });
        logMessageStage(requestId, "response-delivered-after-error");
      });
    return true;
  });
}

if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    void isolatedProbeTabs().then((tabs) => chrome.storage.session.set({ [HISTORICAL_ATS_PROBE_ISOLATED_TABS_KEY]: tabs.filter((id) => id !== tabId) }));
  });
}

/**
 * Listen for long-lived port connections from content script widget
 */
if (typeof chrome !== "undefined" && chrome.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "appliedyet-widget") {
      return;
    }

    activePorts.set(port, {
      subscriptionGeneration: 0,
      subscription: null,
    });

    // Initial auth check
    const sendAuthStatus = async () => {
      let isAuthed = !!auth?.currentUser;
      if (!isAuthed) {
        isAuthed = await attemptSilentSync();
      }
      try {
        port.postMessage({
          type: "AUTH_STATE_RESPONSE",
          isAuthenticated: isAuthed,
          uid: auth?.currentUser?.uid,
        } as ExtensionMessage);
      } catch {
        // Port closed
      }
    };

    sendAuthStatus();

    port.onMessage.addListener(async (msg: ExtensionMessage) => {
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "AUTH_STATE_REQUEST") {
        await sendAuthStatus();
        return;
      }

      if (msg.type === "APPLICATION_SUBSCRIBE") {
        const { source, externalJobId } = msg;
        const atsCanonicalUrl = verifiedSubscriptionCanonicalUrl(source, externalJobId, msg.atsCanonicalUrl, msg.atsCanonicalForExternalJobId, msg.activePostingUrl, port.sender?.url);
        const initialState = activePorts.get(port);
        if (!initialState) return;
        initialState.requested = { source, externalJobId };
        const generation = beginSubscription(initialState);

        if (await isProjectQuotaSuspended()) {
          try { port.postMessage({ type: "APPLICATION_ERROR", source, externalJobId, error: QUOTA_STATUS_MESSAGE, resolutionKind: "quota_exceeded" } as ExtensionMessage); } catch { /* closed */ }
          return;
        }

        // Verify auth
        if (!auth?.currentUser) {
          const synced = await attemptSilentSync();
          const currentState = activePorts.get(port);
          if (!isCurrentSubscription(currentState, generation)) {
            return;
          }
          if (!synced || !auth?.currentUser) {
            try {
              port.postMessage({
                type: "AUTH_STATE_RESPONSE",
                isAuthenticated: false,
              } as ExtensionMessage);
            } catch {
              // Port closed
            }
            return;
          }
        }

        const currentState = activePorts.get(port);
        if (!currentState || !isCurrentSubscription(currentState, generation)) {
          return;
        }

        // Only the latest subscribe request may replace the active listener.
        currentState.subscription?.unsubscribe();
        currentState.subscription = null;

        const uid = auth.currentUser.uid;
        const resolvedSubscription = subscribeToResolvedApplicationStatus(
          uid,
          { source: source as Job["source"], externalJobId, atsCanonicalUrl, atsCanonicalForExternalJobId: atsCanonicalUrl ? externalJobId : undefined },
          (resolution) => {
            if (!isCurrentSubscription(activePorts.get(port), generation)) return;
            if (resolution.kind === "error" && firebaseErrorCode(resolution.error) === "resource-exhausted") activateFirestoreQuotaProtection();
            try {
              port.postMessage(createApplicationStatusResponse(source, externalJobId, resolution));
            } catch {
              // Port closed
            }
          },
          (error: Error) => {
            if (!isCurrentSubscription(activePorts.get(port), generation)) return;
            if (firebaseErrorCode(error) === "resource-exhausted") activateFirestoreQuotaProtection();
            try {
              port.postMessage({
                type: "APPLICATION_ERROR",
                source,
                externalJobId,
                error: firebaseErrorCode(error) === "resource-exhausted" ? QUOTA_STATUS_MESSAGE : error.message || "Failed to load application status.",
                resolutionKind: firebaseErrorCode(error) === "resource-exhausted" ? "quota_exceeded" : "error",
              } as ExtensionMessage);
            } catch {
              // Port closed
            }
          },
        );

        const stateAfterSetup = activePorts.get(port);
        if (!stateAfterSetup || !isCurrentSubscription(stateAfterSetup, generation)) {
          resolvedSubscription.dispose();
          return;
        }
        stateAfterSetup.subscription = {
          source,
          externalJobId,
          unsubscribe: resolvedSubscription.dispose,
        };
        return;
      }

      if (msg.type === "APPLICATION_UNSUBSCRIBE") {
        const state = activePorts.get(port);
        if (state) {
          invalidateSubscriptions(state);
          state.subscription?.unsubscribe();
          state.subscription = null;
          state.requested = undefined;
        }
        return;
      }

      if (msg.type === "MARK_JOB_APPLIED") {
        const job = msg.job as Job;
        const { requestId, source, externalJobId } = msg;
        if (!auth?.currentUser) {
          const synced = await attemptSilentSync();
          if (!synced || !auth?.currentUser) {
            port.postMessage({
              type: "MARK_JOB_APPLIED_RESPONSE",
              requestId,
              source,
              externalJobId,
              success: false,
              error: "Not authenticated. Please sign in via the AppliedYet extension.",
            } as ExtensionMessage);
            return;
          }
        }

        if (await isProjectQuotaSuspended()) {
          port.postMessage({ type: "MARK_JOB_APPLIED_RESPONSE", requestId, source, externalJobId, success: false, error: QUOTA_STATUS_MESSAGE } as ExtensionMessage);
          return;
        }
        try {
          await markJobAsApplied(auth.currentUser.uid, job);
          port.postMessage({
            type: "MARK_JOB_APPLIED_RESPONSE",
            requestId,
            source,
            externalJobId,
            success: true,
          } as ExtensionMessage);
        } catch (err) {
          if (firebaseErrorCode(err) === "resource-exhausted") activateFirestoreQuotaProtection();
          port.postMessage({
            type: "MARK_JOB_APPLIED_RESPONSE",
            requestId,
            source,
            externalJobId,
            success: false,
            error: err instanceof Error ? err.message : "Failed to mark job as applied.",
          } as ExtensionMessage);
        }
        return;
      }

      if (msg.type === "DELETE_APPLICATION") {
        const { requestId, source, externalJobId } = msg;
        if (!auth?.currentUser) {
          const synced = await attemptSilentSync();
          if (!synced || !auth?.currentUser) {
            port.postMessage({
              type: "DELETE_APPLICATION_RESPONSE",
              requestId,
              source,
              externalJobId,
              success: false,
              error: "Not authenticated. Please sign in via the AppliedYet extension.",
            } as ExtensionMessage);
            return;
          }
        }

        if (await isProjectQuotaSuspended()) {
          port.postMessage({ type: "DELETE_APPLICATION_RESPONSE", requestId, source, externalJobId, success: false, error: QUOTA_STATUS_MESSAGE } as ExtensionMessage);
          return;
        }

        try {
          await deleteApplication(auth.currentUser.uid, source, externalJobId);
          port.postMessage({
            type: "DELETE_APPLICATION_RESPONSE",
            requestId,
            source,
            externalJobId,
            success: true,
          } as ExtensionMessage);
        } catch (err) {
          if (firebaseErrorCode(err) === "resource-exhausted") activateFirestoreQuotaProtection();
          port.postMessage({
            type: "DELETE_APPLICATION_RESPONSE",
            requestId,
            source,
            externalJobId,
            success: false,
            error: err instanceof Error ? err.message : "Failed to remove application.",
          } as ExtensionMessage);
        }
        return;
      }
    });

    port.onDisconnect.addListener(() => {
      const state = activePorts.get(port);
      if (state) {
        invalidateSubscriptions(state);
        state.subscription?.unsubscribe();
        state.subscription = null;
      }
      activePorts.delete(port);
    });
  });
}
