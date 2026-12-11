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
import { extractLinkedInApplyDestination } from "./linkedinApplyDestination";

console.log("[AppliedYet] content script initialized");

let lastJobId: string | null = null;
let lastExtractedJob: Job | null = null;
const preNavigationDiscoveries = new Set<string>();
let destinationDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;

function discoverVisibleAtsDestination(job: Job): void {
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

// Initialize the Day 4 Inline Widget Manager
const widgetManager = new WidgetManager();

// Capture the user's explicit external Apply action before same-tab navigation
// can tear down this content script. Easy Apply stays entirely out of scope.
let lastDiscoveryPostingId: string | null = null;
let lastDiscoveryAt = 0;

function beginExternalApplyDiscovery(event: Event) {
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
  const job = extractLinkedInJob(document, window.location.href);

  // Notify the inline widget manager of current job detection
  widgetManager.onJobDetected(job);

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
  return job;
}

// 1. Listen for requests from extension popup (Day 1 functionality preserved)
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
    if (message.type === "GET_CURRENT_JOB") {
      const currentJob = extractLinkedInJob(document, window.location.href);
      sendResponse({ type: "CURRENT_JOB_RESPONSE", job: currentJob });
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

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    initObserver();
    updateJobExtraction();
  });
} else {
  initObserver();
  updateJobExtraction();
}
