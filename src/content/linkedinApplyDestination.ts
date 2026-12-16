import { detectAtsJob, AtsDetection } from "./atsDetection";

const LINKEDIN_HOSTS = new Set(["www.linkedin.com", "linkedin.com"]);
const SUPPORTED_ATS_HOSTS = new Set(["job-boards.greenhouse.io", "boards.greenhouse.io", "jobs.ashbyhq.com", "app.careerpuck.com", "jobs.lever.co", "stripe.com", "instacart.careers"]);
const RECRUITMENT_REDIRECT_HOSTS = new Set(["grnh.se", "tnl2.jometer.com"]);

export interface UnsupportedAtsDestinationDiagnostic {
  hostname: string;
  path: string;
  reason: "unsupported_host" | "unsupported_url_format";
}

/** Parses only a direct supported ATS URL or LinkedIn's known safety/go wrapper. */
export function parseLinkedInExternalApplyDestination(rawUrl: string): AtsDetection | null {
  try {
    const outer = new URL(rawUrl);
    const direct = detectAtsJob(outer.href);
    if (direct) return direct;
    if (!LINKEDIN_HOSTS.has(outer.hostname) || outer.pathname !== "/safety/go/") return null;
    const destinations = outer.searchParams.getAll("url");
    if (destinations.length !== 1 || !destinations[0]) return null;
    // URLSearchParams has already decoded the one wrapper encoding layer.
    return detectAtsJob(destinations[0]);
  } catch {
    return null;
  }
}

/** Finds one unambiguous native external Apply link inside the active detail pane. */
export function extractLinkedInApplyDestination(scope: Element): AtsDetection | null {
  const inspection = inspectLinkedInApplyDestination(scope);
  return inspection.kind === "verified" ? inspection.detection : null;
}

export type LinkedInApplyDestinationInspection =
  | { kind: "verified"; detection: AtsDetection; source: "NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE" | "BOTH" }
  | { kind: "unsupported"; diagnostic?: UnsupportedAtsDestinationDiagnostic }
  | { kind: "ambiguous" | "easy_apply" | "none" };

/** More detailed read-only evidence used only by the historical PoC. */
export function inspectLinkedInApplyDestination(scope: Element): LinkedInApplyDestinationInspection {
  const anchors = [...scope.querySelectorAll("a[aria-label*='Apply' i][href]")];
  const easy = anchors.some((anchor) => /easy\s+apply/i.test(`${anchor.textContent || ""} ${anchor.getAttribute("aria-label") || ""}`));
  const nativeApply = anchors.filter((anchor) => /apply on company website/i.test(anchor.getAttribute("aria-label") || ""));
  const appliedCompanySite = appliedCompanySiteAnchors(scope);
  const candidates = [...nativeApply.map((anchor) => ({ source: "NATIVE_APPLY" as const, detection: parseLinkedInExternalApplyDestination((anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || "") })), ...appliedCompanySite.map((anchor) => ({ source: "NATIVE_APPLIED_COMPANY_SITE" as const, detection: parseLinkedInExternalApplyDestination((anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || "") }))]
    .filter((candidate): candidate is { source: "NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE"; detection: AtsDetection } => candidate.detection !== null);
  if (!nativeApply.length && !appliedCompanySite.length) return easy ? { kind: "easy_apply" } : { kind: "none" };
  const byId = new Map<string, { detection: AtsDetection; sources: Set<"NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE"> }>();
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
  const diagnostics = [...nativeApply, ...appliedCompanySite]
    .map((anchor) => sanitizeUnsupportedAtsDestination((anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || ""))
    .filter((value): value is UnsupportedAtsDestinationDiagnostic => value !== null);
  const unique = [...new Map(diagnostics.map((value) => [`${value.hostname}|${value.path}|${value.reason}`, value])).values()];
  return unique.length === 1 ? { kind: "unsupported", diagnostic: unique[0] } : { kind: "unsupported" };
}

/** Returns one raw allowlisted short-link only for the isolated, explicitly
 * user-started historical probe. It is never persisted or logged. */
export function extractAllowedRecruitmentRedirect(scope: Element): string | null {
  const anchors = [
    ...[...scope.querySelectorAll("a[aria-label*='Apply' i][href]")].filter((anchor) => /apply on company website/i.test(anchor.getAttribute("aria-label") || "")),
    ...appliedCompanySiteAnchors(scope),
  ];
  const matches = new Set<string>();
  for (const anchor of anchors) {
    const raw = (anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || "";
    const destination = unwrapLinkedInDestination(raw);
    if (!destination) continue;
    try {
      const url = new URL(destination);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port && RECRUITMENT_REDIRECT_HOSTS.has(url.hostname)) matches.add(url.href);
    } catch { /* strict reject */ }
  }
  return matches.size === 1 ? [...matches][0] : null;
}

function unwrapLinkedInDestination(rawUrl: string): string | null {
  try {
    const outer = new URL(rawUrl);
    if (!LINKEDIN_HOSTS.has(outer.hostname) || outer.pathname !== "/safety/go/") return outer.href;
    const values = outer.searchParams.getAll("url");
    return values.length === 1 && values[0] ? values[0] : null;
  } catch { return null; }
}

/** Decodes only LinkedIn's documented safety/go wrapper and emits no query,
 * fragment, credential, or raw URL data. */
export function sanitizeUnsupportedAtsDestination(rawUrl: string): UnsupportedAtsDestinationDiagnostic | null {
  try {
    const outer = new URL(rawUrl);
    let destination = outer;
    if (LINKEDIN_HOSTS.has(outer.hostname) && outer.pathname === "/safety/go/") {
      const values = outer.searchParams.getAll("url");
      if (values.length !== 1 || !values[0]) return null;
      destination = new URL(values[0]);
    }
    if ((destination.protocol !== "http:" && destination.protocol !== "https:") || destination.username || destination.password || destination.port) return null;
    const hostname = destination.hostname.toLowerCase();
    const path = `/${destination.pathname.split("/").filter(Boolean).map((segment) => {
      if (/^(jobs?|job-board|application)$/i.test(segment)) return segment.toLowerCase();
      if (/^\d+$/.test(segment) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment)) return ":id";
      return ":segment";
    }).join("/")}`;
    return { hostname, path, reason: SUPPORTED_ATS_HOSTS.has(hostname) || /^[a-z0-9_-]+\.wd\d+\.myworkdayjobs\.com$/i.test(hostname) ? "unsupported_url_format" : "unsupported_host" };
  } catch {
    return null;
  }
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
