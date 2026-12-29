import { detectAtsJob } from "../content/atsDetection";

function linkedinPostingId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["linkedin.com", "www.linkedin.com"].includes(url.hostname) || url.username || url.password || url.port) return undefined;
    return url.pathname.match(/^\/jobs\/view\/(\d+)(?:\/|$)/i)?.[1] || url.searchParams.get("currentJobId") || undefined;
  } catch { return undefined; }
}

function isLinkedInJobsSender(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ["linkedin.com", "www.linkedin.com"].includes(url.hostname) && !url.username && !url.password && !url.port && /^\/jobs(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
}

/** Revalidates content-script evidence against the active SPA URL in this
 * subscription request. Port.sender.url is captured when the port is opened
 * and may still describe the previously selected posting after SPA navigation. */
export function verifiedSubscriptionCanonicalUrl(
  source: string,
  externalJobId: string,
  rawUrl: string | undefined,
  boundPostingId: string | undefined,
  activePostingUrl: string | undefined,
  senderUrl: string | undefined,
): string | undefined {
  if (!rawUrl || boundPostingId !== externalJobId) return undefined;
  const detection = detectAtsJob(rawUrl);
  if (!detection) return undefined;
  if (source === "greenhouse") return detection.identity.provider === "greenhouse" && detection.identity.canonicalId === externalJobId ? detection.canonicalUrl : undefined;
  if (source !== "linkedin" || !isLinkedInJobsSender(senderUrl) || linkedinPostingId(activePostingUrl) !== externalJobId) return undefined;
  return detection.canonicalUrl;
}
