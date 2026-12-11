import type { Job } from "../types/job";

export interface LinkedInApplyStartedMessage {
  type: "LINKEDIN_APPLY_STARTED";
  job: Job;
}

export interface LinkedInAtsDiscoveredMessage {
  type: "LINKEDIN_ATS_DISCOVERED";
  job: Job;
  atsJobId: string;
  canonicalUrl: string;
}

export interface ExternalApplyClassification {
  matches: boolean;
  reason: "no-action" | "not-apply" | "easy-apply" | "missing-external-marker" | "external-apply";
  action?: Element;
}

export function classifyExternalApplyAction(element: Element): ExternalApplyClassification {
  const action = element.closest("a, button, [role='button']");
  if (!action) return { matches: false, reason: "no-action" };
  const label = [
    action.textContent || "",
    action.getAttribute("aria-label") || "",
    action.getAttribute("data-live-test-job-apply-button") || "",
  ].join(" ").replace(/\s+/g, " ").trim();
  if (/\beasy\s+apply\b/i.test(label)) return { matches: false, reason: "easy-apply", action };
  if (!/\bapply\b/i.test(label)) return { matches: false, reason: "not-apply", action };
  const external =
    action.matches(".jobs-apply-button, .jobs-apply-button--top-card") ||
    String(action.className || "").toLowerCase().includes("apply") ||
    action.getAttribute("data-control-name")?.toLowerCase().includes("apply") === true ||
    action.hasAttribute("data-live-test-job-apply-button") ||
    action.getAttribute("data-job-apply-button") === "true";
  return external
    ? { matches: true, reason: "external-apply", action }
    : { matches: false, reason: "missing-external-marker", action };
}

export function isExternalApplyAction(element: Element): boolean {
  return classifyExternalApplyAction(element).matches;
}
