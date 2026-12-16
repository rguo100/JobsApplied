import { extractLinkedInJob, getActiveDetailPane } from "./linkedinJobExtractor";
import {
  ExtensionMessage,
  Job,
} from "../types/job";
import {
  hasBetterJobMetadata,
  mergeJobMetadata,
} from "./widget/jobMetadata";
import { WidgetManager } from "./widget/widgetManager";
import { createAnimationFrameCoalescer } from "./animationFrameCoalescer";
import {
  classifyExternalApplyAction,
  LinkedInApplyStartedMessage,
  LinkedInAtsDiscoveredMessage,
} from "./linkedinApplyDiscovery";
import { extractAllowedRecruitmentRedirect, extractLinkedInApplyDestination } from "./linkedinApplyDestination";
import { inspectLinkedInApplyDestination } from "./linkedinApplyDestination";
import { assessProbePage } from "./historicalAtsBackfillProbe";

console.log("[AppliedYet] content script initialized");

let lastJobId: string | null = null;
let lastExtractedJob: Job | null = null;
const preNavigationDiscoveries = new Set<string>();
let destinationDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;
let dryRunProbe: { runId: string; documentId: string; requestedPostingId: string; firstStableKey?: string; firstStableAt?: number; reported?: boolean; redirectResolving?: boolean } | null = null;
let probeTimeout: ReturnType<typeof setTimeout> | null = null;
let discoveryInitializationComplete = false;
let dryRunIsolation = false;

function discoverVisibleAtsDestination(job: Job): void {
  if (dryRunIsolation) return;
  const pane = getActiveDetailPane(document);
  if (!pane) return;
  const detection = extractLinkedInApplyDestination(pane);
  if (!detection) return;
  const key = `${job.externalJobId}:${detection.identity.canonicalId}`;
  if (preNavigationDiscoveries.has(key)) return;
  preNavigationDiscoveries.add(key);
  console.info("[AppliedYet Discovery] pre-navigation-destination-detected", { postingId: job.externalJobId, atsJobId: detection.identity.canonicalId });
  const message: LinkedInAtsDiscoveredMessage = { type: "LINKEDIN_ATS_DISCOVERED", job, atsJobId: detection.identity.canonicalId, canonicalUrl: detection.canonicalUrl };
  chrome.runtime.sendMessage(message).then((response) => {
    if (response?.success) {
      console.info("[AppliedYet Discovery] pre-navigation-association-succeeded", { postingId: job.externalJobId, atsJobId: detection.identity.canonicalId, outcome: response.outcome || "persisted" });
    } else {
      preNavigationDiscoveries.delete(key);
      console.warn("[AppliedYet Discovery] pre-navigation-association-failed", { postingId: job.externalJobId, atsJobId: detection.identity.canonicalId, outcome: response?.outcome || "failed" });
    }
  }).catch((error) => {
    preNavigationDiscoveries.delete(key);
    console.warn("[AppliedYet Discovery] pre-navigation-association-failed", { postingId: job.externalJobId, atsJobId: detection.identity.canonicalId, error: error instanceof Error ? error.message : "delivery-failed" });
  });
}

function notifyJobUpdated(job: Job) {
  try {
    if (chrome?.runtime?.sendMessage) {
      const msg: ExtensionMessage = {
        type: "JOB_UPDATED",
        job,
      };
      chrome.runtime.sendMessage(msg).catch(() => {
        // Popup may not be open, safe to ignore
      });
    }
  } catch {
    // Runtime context unavailable
  }
}

// PoC tabs intentionally do not construct a widget: no status subscription,
// Undo, Save, or Mark Applied control is available in an isolated run.
let widgetManager: WidgetManager | null = null;

// Capture the user's explicit external Apply action before same-tab navigation
// can tear down this content script. Easy Apply stays entirely out of scope.
let lastDiscoveryPostingId: string | null = null;
let lastDiscoveryAt = 0;

function beginExternalApplyDiscovery(event: Event) {
  if (!discoveryInitializationComplete || dryRunIsolation) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const classification = classifyExternalApplyAction(target);
  if (!classification.matches) return;
  const job = extractLinkedInJob(document, window.location.href);
  if (!job) { console.warn("[AppliedYet Discovery] apply-click-rejected", { reason: "no-linkedin-job" }); return; }
  const now = Date.now();
  if (lastDiscoveryPostingId === job.externalJobId && now - lastDiscoveryAt < 5_000) return;
  lastDiscoveryPostingId = job.externalJobId;
  lastDiscoveryAt = now;
  console.info("[AppliedYet Discovery] apply-click-detected", { postingId: job.externalJobId });
  const message: LinkedInApplyStartedMessage = {
    type: "LINKEDIN_APPLY_STARTED",
    job,
  };
  chrome.runtime.sendMessage(message).then(() => {
    console.info("[AppliedYet Discovery] session-message-delivered", { postingId: job.externalJobId });
  }).catch((error) => {
    console.warn("[AppliedYet Discovery] session-message-failed", { postingId: job.externalJobId, error: error instanceof Error ? error.message : "delivery-failed" });
    // Navigation may dispose the page immediately; the background owns persistence.
  });
}

// pointerdown runs before LinkedIn's click/navigation handlers. click remains
// as a keyboard/accessibility fallback; deduplication avoids two sessions.
document.addEventListener("pointerdown", beginExternalApplyDiscovery, true);
document.addEventListener("click", beginExternalApplyDiscovery, true);

function updateJobExtraction(): Job | null {
  if (!discoveryInitializationComplete) return null;
  const job = extractLinkedInJob(document, window.location.href);

  // Notify the inline widget manager of current job detection
  widgetManager?.onJobDetected(job);

  if (job) {
    const isNewJob = job.externalJobId !== lastJobId || !lastExtractedJob;
    if (isNewJob) {
      lastJobId = job.externalJobId;
      lastExtractedJob = job;
      notifyJobUpdated(lastExtractedJob);
      if (destinationDiscoveryTimer) clearTimeout(destinationDiscoveryTimer);
      destinationDiscoveryTimer = setTimeout(() => {
        const current = extractLinkedInJob(document, window.location.href);
        if (current?.externalJobId === job.externalJobId) discoverVisibleAtsDestination(current);
      }, 150);
    } else if (lastExtractedJob && hasBetterJobMetadata(lastExtractedJob, job)) {
      lastExtractedJob = mergeJobMetadata(lastExtractedJob, job);
      notifyJobUpdated(lastExtractedJob);
    }
    if (!isNewJob) discoverVisibleAtsDestination(job);
  }
  evaluateDryRunProbe(job);
  return job;
}

function reportDryRunProbe(assessment: ReturnType<typeof assessProbePage>): void {
  if (!dryRunProbe || dryRunProbe.reported || !assessment) return;
  dryRunProbe.reported = true;
  if (probeTimeout) clearTimeout(probeTimeout);
  chrome.runtime.sendMessage({ type: "HISTORICAL_ATS_PROBE_EVIDENCE", runId: dryRunProbe.runId, documentId: dryRunProbe.documentId, linkedInPostingId: dryRunProbe.requestedPostingId, ...assessment }).catch(() => { /* tab may be closing */ });
}

function evaluateDryRunProbe(job: Job | null): void {
  if (!dryRunProbe || dryRunProbe.reported) return;
  const pane = getActiveDetailPane(document);
  const inspection = pane ? inspectLinkedInApplyDestination(pane) : { kind: "none" } as const;
  const assessment = assessProbePage(dryRunProbe.requestedPostingId, job, inspection, hasNativeAccessRestriction(document), hasNativeAppliedOnCompanySite(pane), hasNativeJobUnavailable(document), hasNativeClosedPosting(pane));
  if (!assessment) return;
  if (assessment.outcome === "UNSUPPORTED_ATS" && pane && !dryRunProbe.redirectResolving) {
    const redirectUrl = extractAllowedRecruitmentRedirect(pane);
    if (redirectUrl) {
      dryRunProbe.redirectResolving = true;
      chrome.runtime.sendMessage({ type: "HISTORICAL_ATS_RESOLVE_REDIRECT", runId: dryRunProbe.runId, documentId: dryRunProbe.documentId, linkedInPostingId: dryRunProbe.requestedPostingId, redirectUrl }).then((response) => {
        if (!dryRunProbe || dryRunProbe.reported || !job || job.externalJobId !== dryRunProbe.requestedPostingId) return;
        if (response?.success && response.outcome === "resolved" && typeof response.atsJobId === "string" && typeof response.canonicalUrl === "string") {
          reportDryRunProbe({ outcome: "VERIFIED_DESTINATION", observedPostingId: job.externalJobId, proposedAtsJobId: response.atsJobId, canonicalUrl: response.canonicalUrl, destinationSource: "NATIVE_APPLY", redirectDiagnostic: "resolved", reason: "The user-authorized allowlisted recruitment redirect resolved to a strict supported ATS destination." });
        } else {
          const redirectDiagnostic = response?.outcome === "permission_not_granted" || response?.outcome === "opaque_redirect" || response?.outcome === "unsupported_final_destination" || response?.outcome === "timeout_or_network_failure"
            ? response.outcome : "resolver_not_invoked";
          reportDryRunProbe({ ...assessment, redirectDiagnostic, reason: typeof response?.reason === "string" ? response.reason : assessment.reason });
        }
      }).catch(() => reportDryRunProbe({ ...assessment, redirectDiagnostic: "timeout_or_network_failure", reason: "The allowlisted recruitment redirect could not be resolved safely." }));
      return;
    }
    if (assessment.unsupportedDestinationHostname === "grnh.se" || assessment.unsupportedDestinationHostname === "tnl2.jometer.com") {
      return reportDryRunProbe({ ...assessment, redirectDiagnostic: "resolver_not_invoked", reason: "The allowlisted recruitment redirect was unavailable for safe resolution." });
    }
  }
  // A terminal restriction/mismatch is safe immediately. A destination needs
  // the same active posting + destination in two render passes to reject SPA
  // leftovers rather than relying on a fixed delay.
  if (assessment.outcome !== "VERIFIED_DESTINATION") return reportDryRunProbe(assessment);
  const key = `${assessment.observedPostingId}:${assessment.proposedAtsJobId}`;
  const now = Date.now();
  if (dryRunProbe.firstStableKey === key && now - (dryRunProbe.firstStableAt || now) >= 200) return reportDryRunProbe(assessment);
  dryRunProbe.firstStableKey = key;
  dryRunProbe.firstStableAt = now;
}

/** Restriction evidence is intentionally selector-scoped, never job-description text. */
export function hasNativeAccessRestriction(doc: Document): boolean {
  const explicit = [
    "iframe[title*='captcha' i]", "[data-test-id*='captcha' i]", "[class*='captcha' i]",
    "form[action*='/login'] input[name='session_key']", "[data-test-id*='challenge' i]",
  ];
  if (explicit.some((selector) => doc.querySelector(selector))) return true;
  const alert = doc.querySelector("[role='alert'], [role='dialog'][aria-label*='verification' i]")?.textContent?.toLowerCase() || "";
  return /verify (that )?you('re| are) (a )?human|unusual activity.*(verify|restricted)|too many requests|account has been restricted/.test(alert);
}

/** Native LinkedIn status only; AppliedYet's shadow widget is never inspected. */
export function hasNativeAppliedOnCompanySite(scope: Element | null): boolean {
  const text = scope?.textContent || "";
  return /applied on company site/i.test(text);
}

function hasNativeJobUnavailable(doc: Document): boolean {
  const main = doc.querySelector("main, [role='main']")?.textContent?.toLowerCase() || "";
  return /job (is )?no longer available|job has expired|this job is unavailable/.test(main);
}

function hasNativeClosedPosting(scope: Element | null): boolean {
  // Scope to native application/status affordances, not the job description.
  for (const node of scope?.querySelectorAll("[role='status'], [aria-label*='Application status' i], [data-test-id*='application' i]") || []) {
    if (/not currently accepting applications/i.test(node.textContent || "")) return true;
  }
  return false;
}

// 1. Listen for requests from extension popup (Day 1 functionality preserved)
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
    if (message.type === "GET_CURRENT_JOB") {
      const currentJob = extractLinkedInJob(document, window.location.href);
      sendResponse({ type: "CURRENT_JOB_RESPONSE", job: currentJob, dryRun: dryRunIsolation });
    }
    return true; // Keep channel open for async response
  });
}

// 2. Observe SPA DOM changes (LinkedIn job detail pane dynamic render)
const extractionFrame = createAnimationFrameCoalescer(updateJobExtraction);
const observer = new MutationObserver(() => extractionFrame.schedule());
window.addEventListener("pagehide", () => extractionFrame.cancel());

function initObserver() {
  const targetNode = document.body;
  if (targetNode) {
    observer.observe(targetNode, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-job-id", "class", "href"],
    });
  }
}

// 3. Hook SPA URL navigation (pushState / popstate)
window.addEventListener("popstate", () => {
  setTimeout(updateJobExtraction, 300);
});

// Periodic fallback poll to catch subtle SPA navigation without URL popstate
setInterval(() => {
  updateJobExtraction();
}, 1000);

async function initializeContentScript(): Promise<void> {
  try {
    const mode = await chrome.runtime.sendMessage({ type: "HISTORICAL_ATS_PROBE_MODE" });
    if (mode?.dryRun) dryRunIsolation = true;
    if (mode?.dryRun && typeof mode.runId === "string" && typeof mode.documentId === "string" && typeof mode.requestedPostingId === "string") {
      dryRunProbe = { runId: mode.runId, documentId: mode.documentId, requestedPostingId: mode.requestedPostingId };
      probeTimeout = setTimeout(() => {
        const current = extractLinkedInJob(document, window.location.href);
        if (current && current.externalJobId === dryRunProbe?.requestedPostingId) {
          const pane = getActiveDetailPane(document);
          reportDryRunProbe(hasNativeAppliedOnCompanySite(pane)
            ? { outcome: "ALREADY_APPLIED_NO_DESTINATION", observedPostingId: current.externalJobId, reason: "LinkedIn explicitly indicates that this posting was applied to on the company site; no external destination is currently exposed." }
            : { outcome: "NO_DESTINATION", observedPostingId: current.externalJobId, reason: "The requested posting became stable but no supported external Apply destination appeared." });
        } else {
          reportDryRunProbe({ outcome: "TIMEOUT", reason: "No stable requested posting and Apply destination appeared before the bounded timeout." });
        }
      }, 30_000);
    }
  } catch {
    // Fail closed: do not start automatic discovery until the background mode
    // check completes. The normal page remains usable after this returns.
  }
  if (!dryRunIsolation) widgetManager = new WidgetManager();
  discoveryInitializationComplete = true;
  initObserver();
  updateJobExtraction();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => { void initializeContentScript(); });
else void initializeContentScript();
