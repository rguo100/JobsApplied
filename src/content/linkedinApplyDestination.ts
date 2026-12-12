import { detectGreenhouseJob, GreenhouseDetection } from "./greenhouse/greenhouseDetection";

const LINKEDIN_HOSTS = new Set(["www.linkedin.com", "linkedin.com"]);

/** Parses only a direct Greenhouse URL or LinkedIn's known safety/go wrapper. */
export function parseLinkedInExternalApplyDestination(rawUrl: string): GreenhouseDetection | null {
  try {
    const outer = new URL(rawUrl);
    const direct = detectGreenhouseJob(outer.href);
    if (direct) return direct;
    if (!LINKEDIN_HOSTS.has(outer.hostname) || outer.pathname !== "/safety/go/") return null;
    const destinations = outer.searchParams.getAll("url");
    if (destinations.length !== 1 || !destinations[0]) return null;
    // URLSearchParams has already decoded the one wrapper encoding layer.
    return detectGreenhouseJob(destinations[0]);
  } catch {
    return null;
  }
}

/** Finds one unambiguous native external Apply link inside the active detail pane. */
export function extractLinkedInApplyDestination(scope: Element): GreenhouseDetection | null {
  const inspection = inspectLinkedInApplyDestination(scope);
  return inspection.kind === "verified" ? inspection.detection : null;
}

export type LinkedInApplyDestinationInspection =
  | { kind: "verified"; detection: GreenhouseDetection; source: "NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE" | "BOTH" }
  | { kind: "ambiguous" | "unsupported" | "easy_apply" | "none" };

/** More detailed read-only evidence used only by the historical PoC. */
export function inspectLinkedInApplyDestination(scope: Element): LinkedInApplyDestinationInspection {
  const anchors = [...scope.querySelectorAll("a[aria-label*='Apply' i][href]")];
  const easy = anchors.some((anchor) => /easy\s+apply/i.test(`${anchor.textContent || ""} ${anchor.getAttribute("aria-label") || ""}`));
  const nativeApply = anchors.filter((anchor) => /apply on company website/i.test(anchor.getAttribute("aria-label") || ""));
  const appliedCompanySite = appliedCompanySiteAnchors(scope);
  const candidates = [...nativeApply.map((anchor) => ({ source: "NATIVE_APPLY" as const, detection: parseLinkedInExternalApplyDestination((anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || "") })), ...appliedCompanySite.map((anchor) => ({ source: "NATIVE_APPLIED_COMPANY_SITE" as const, detection: parseLinkedInExternalApplyDestination((anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || "") }))]
    .filter((candidate): candidate is { source: "NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE"; detection: GreenhouseDetection } => candidate.detection !== null);
  if (!nativeApply.length && !appliedCompanySite.length) return easy ? { kind: "easy_apply" } : { kind: "none" };
  const byId = new Map<string, { detection: GreenhouseDetection; sources: Set<"NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE"> }>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.detection.identity.canonicalId);
    if (existing) existing.sources.add(candidate.source);
    else byId.set(candidate.detection.identity.canonicalId, { detection: candidate.detection, sources: new Set([candidate.source]) });
  }
  if (byId.size === 1) {
    const value = [...byId.values()][0];
    return { kind: "verified", detection: value.detection, source: value.sources.size === 2 ? "BOTH" : [...value.sources][0] };
  }
  if (byId.size > 1) return { kind: "ambiguous" };
  return { kind: "unsupported" };
}

function appliedCompanySiteAnchors(scope: Element): Element[] {
  const matches = new Set<Element>();
  for (const label of scope.querySelectorAll("h1,h2,h3,h4,span,div,p")) {
    if (!/^\s*application status\s*$/i.test(label.textContent || "")) continue;
    let container: Element | null = label.parentElement;
    for (let depth = 0; container && container !== scope && depth < 4; depth += 1, container = container.parentElement) {
      if (!/applied on company site/i.test(container.textContent || "")) continue;
      for (const anchor of container.querySelectorAll("a[href]")) {
        if (/go to company site/i.test(`${anchor.textContent || ""} ${anchor.getAttribute("aria-label") || ""}`)) matches.add(anchor);
      }
      break;
    }
  }
  return [...matches];
}
