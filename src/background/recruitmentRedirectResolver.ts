import { detectAtsJob, type AtsDetection } from "../content/atsDetection";

export const RECRUITMENT_REDIRECT_HOSTS = new Set(["grnh.se", "tnl2.jometer.com"]);
const MAX_REDIRECTS = 3;
const REDIRECT_TIMEOUT_MS = 5_000;

export type RecruitmentRedirectResolution =
  | { kind: "resolved"; detection: AtsDetection }
  | { kind: "unsupported_destination" }
  | { kind: "rejected"; reason: string; diagnostic: "rejected" }
  | { kind: "failed"; reason: string; diagnostic: "opaque_redirect" | "timeout_or_network_failure" | "other_failure" };

export type RedirectFetch = (input: string, init: RequestInit) => Promise<Response>;

function safeRedirectUrl(value: string, allowlistedOnly: boolean): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hostname === "localhost") return null;
    // Literal IP destinations are refused; DNS rebinding cannot be safely
    // vetted in an extension fetch without a trusted resolver.
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(url.hostname) || url.hostname.includes(":")) return null;
    if (allowlistedOnly && !RECRUITMENT_REDIRECT_HOSTS.has(url.hostname)) return null;
    return url;
  } catch { return null; }
}

/**
 * Follows a tiny, allowlisted redirect chain with no cookies or credentials.
 * Callers must invoke this only from an explicit user-authorized workflow;
 * the raw short-link is intentionally never returned or persisted.
 */
export async function resolveRecruitmentRedirect(rawUrl: string, fetchImpl: RedirectFetch = fetch): Promise<RecruitmentRedirectResolution> {
  let current = safeRedirectUrl(rawUrl, true);
  if (!current) return { kind: "rejected", reason: "The redirect URL is not an allowlisted HTTPS recruitment redirect.", diagnostic: "rejected" };
  let redirectCount = 0;
  while (true) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REDIRECT_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchImpl(current.href, { method: "GET", redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal });
    } catch {
      return { kind: "failed", reason: "The allowlisted redirect could not be resolved safely.", diagnostic: "timeout_or_network_failure" };
    } finally { clearTimeout(timeout); }
    if (response.type === "opaqueredirect" || response.status === 0) {
      return { kind: "failed", reason: "Chrome Fetch did not expose the redirect destination.", diagnostic: "opaque_redirect" };
    }
    if (response.status >= 300 && response.status < 400) {
      redirectCount += 1;
      if (redirectCount > MAX_REDIRECTS) return { kind: "failed", reason: "The redirect chain exceeded its safety limit.", diagnostic: "other_failure" };
      const location = response.headers.get("location");
      if (!location) return { kind: "failed", reason: "The redirect response omitted its destination.", diagnostic: "other_failure" };
      let locationUrl: string;
      try {
        locationUrl = new URL(location, current).href;
      } catch {
        return { kind: "failed", reason: "The redirect response contained a malformed destination.", diagnostic: "other_failure" };
      }
      const next = safeRedirectUrl(locationUrl, false);
      if (!next) return { kind: "rejected", reason: "The redirect pointed to an unsafe destination.", diagnostic: "rejected" };
      const detected = detectAtsJob(next.href);
      if (detected) return { kind: "resolved", detection: detected };
      // Never turn this into a broad web fetcher. An intermediate must itself
      // be one of the two reviewed redirect hosts; all other destinations are
      // reported as unsupported without a request to that host.
      if (!RECRUITMENT_REDIRECT_HOSTS.has(next.hostname)) return { kind: "unsupported_destination" };
      current = next;
      continue;
    }
    if (!response.ok) return { kind: "failed", reason: "The redirect host returned an unsuccessful response.", diagnostic: "timeout_or_network_failure" };
    const detection = detectAtsJob(current.href);
    return detection ? { kind: "resolved", detection } : { kind: "unsupported_destination" };
  }
}
