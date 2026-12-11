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
  const candidates = [...scope.querySelectorAll("a[aria-label*='Apply on company website' i][href], a[href*='/safety/go/']")]
    .filter((anchor) => !/easy\s+apply/i.test(`${anchor.textContent || ""} ${anchor.getAttribute("aria-label") || ""}`))
    .map((anchor) => parseLinkedInExternalApplyDestination((anchor as HTMLAnchorElement).href || anchor.getAttribute("href") || ""))
    .filter((value): value is GreenhouseDetection => value !== null);
  const byId = new Map(candidates.map((candidate) => [candidate.identity.canonicalId, candidate]));
  return byId.size === 1 ? [...byId.values()][0] : null;
}
