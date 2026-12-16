import { AtsJobIdentity, createGreenhouseAtsIdentity, getCanonicalAtsUrl, parseAtsJobId } from "../types/ats";

export interface AtsDetection {
  identity: AtsJobIdentity;
  canonicalUrl: string;
}

/** Strict, request-free recognition of supported public ATS job URL shapes. */
export function detectAtsJob(rawUrl: string): AtsDetection | null {
  try {
    const url = new URL(rawUrl);
    // Identity parsing never navigates or fetches the destination. Legacy
    // HTTP is accepted only for boards.greenhouse.io, then normalized to the
    // established HTTPS job-boards.greenhouse.io canonical URL.
    const authority = rawUrl.match(/^https?:\/\/([^/?#]+)/i)?.[1] || "";
    if (url.username || url.password || url.port || authority.includes("@") || /:\d+$/.test(authority)) return null;
    let identity: AtsJobIdentity | null = null;
    const greenhouseHost = url.hostname === "job-boards.greenhouse.io" || url.hostname === "boards.greenhouse.io";
    const legacyGreenhouseHttp = url.protocol === "http:" && url.hostname === "boards.greenhouse.io";
    if ((url.protocol === "https:" && greenhouseHost) || legacyGreenhouseHttp) {
      const match = url.pathname.match(/^\/([^/]+)\/jobs\/(\d+)\/?$/);
      identity = match ? createGreenhouseAtsIdentity(decodeURIComponent(match[1]), match[2]) : null;
    } else if (url.protocol === "https:" && url.hostname === "jobs.ashbyhq.com") {
      const match = url.pathname.match(/^\/([^/]+)\/([0-9a-fA-F-]{36})(?:\/application)?\/?$/);
      identity = match ? parseAtsJobId(`ashby:${decodeURIComponent(match[1])}:${match[2]}`) : null;
    } else if (url.protocol === "https:" && url.hostname === "app.careerpuck.com") {
      const match = url.pathname.match(/^\/job-board\/([^/]+)\/job\/(\d+)\/?$/);
      // Deliberately ignore gh_jid and every other query parameter: a
      // CareerPuck URL establishes a CareerPuck identity, never Greenhouse.
      identity = match ? parseAtsJobId(`careerpuck:${decodeURIComponent(match[1])}:${match[2]}`) : null;
    } else if (url.protocol === "https:" && url.hostname === "jobs.lever.co") {
      const match = url.pathname.match(/^\/([^/]+)\/([0-9a-fA-F-]{36})\/?$/);
      identity = match ? parseAtsJobId(`lever:${decodeURIComponent(match[1])}:${match[2]}`) : null;
    } else if (url.protocol === "https:" && url.hostname === "stripe.com") {
      const match = url.pathname.match(/^\/careers\/listing\/([a-z0-9-]+)\/(\d+)\/?$/i);
      identity = match ? parseAtsJobId(`career:stripe:${match[2]}`) : null;
    } else if (url.protocol === "https:" && url.hostname === "instacart.careers" && url.pathname === "/job/") {
      const ids = url.searchParams.getAll("gh_jid");
      identity = ids.length === 1 && /^\d+$/.test(ids[0]) ? parseAtsJobId(`career:instacart:${ids[0]}`) : null;
    } else if (url.protocol === "https:" && /^[a-z0-9_-]+\.wd\d+\.myworkdayjobs\.com$/i.test(url.hostname)) {
      const host = url.hostname.match(/^([a-z0-9_-]+)\.(wd\d+)\.myworkdayjobs\.com$/i);
      const segments = url.pathname.split("/").filter(Boolean);
      const jobIndex = segments.findIndex((segment) => segment.toLowerCase() === "job");
      const site = jobIndex > 0 ? segments[jobIndex - 1] : null;
      const jobSegment = jobIndex >= 0 ? segments.at(-1) : null;
      const requisition = jobSegment?.match(/_JOBREQ-(\d+)$/i)?.[1];
      identity = host && site && requisition
        ? parseAtsJobId(`workday:${host[1]}-${host[2]}-${decodeURIComponent(site)}:jobreq-${requisition}`)
        : null;
    }
    if (!identity) return null;
    // Stripe and Workday URLs retain a valid descriptive route; it is not
    // part of canonical identity, but is persisted as sanitized URL evidence.
    const observedUrl = new URL(url.href);
    observedUrl.search = ""; observedUrl.hash = "";
    const canonicalUrl = identity.provider === "career" && identity.boardToken === "instacart"
      ? getCanonicalAtsUrl(identity)
      : identity.provider === "career" || identity.provider === "workday"
        ? observedUrl.href
        : getCanonicalAtsUrl(identity);
    return { identity, canonicalUrl };
  } catch {
    return null;
  }
}
