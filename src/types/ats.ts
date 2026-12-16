export type AtsProvider = "greenhouse" | "ashby" | "careerpuck" | "lever" | "career" | "workday";

export interface AtsJobIdentity {
  provider: AtsProvider;
  boardToken: string;
  jobId: string;
  canonicalId: string;
  documentId: string;
}

export interface AtsJob {
  atsJobId: string;
  provider: AtsProvider;
  boardToken: string;
  jobId: string;
  canonicalUrl: string;
  company: string;
  title: string;
  linkedInPostingIds: string[];
  createdAt: import("firebase/firestore").Timestamp;
  updatedAt: import("firebase/firestore").Timestamp;
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const NUMERIC_JOB_ID_PATTERN = /^\d+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertTenantKey(boardToken: string): string {
  const normalized = boardToken.trim().toLowerCase();
  if (!TENANT_PATTERN.test(normalized)) {
    throw new Error("Invalid ATS tenant key.");
  }
  return normalized;
}

function assertNumericJobId(jobId: string): string {
  const normalized = jobId.trim();
  if (!NUMERIC_JOB_ID_PATTERN.test(normalized)) {
    throw new Error("Invalid numeric ATS job ID.");
  }
  return normalized;
}

/** Creates a canonical identity from Greenhouse's board token and numeric job ID. */
export function createGreenhouseAtsIdentity(
  boardToken: string,
  jobId: string
): AtsJobIdentity {
  const normalizedBoardToken = assertTenantKey(boardToken);
  const normalizedJobId = assertNumericJobId(jobId);
  const canonicalId = `greenhouse:${normalizedBoardToken}:${normalizedJobId}`;

  return {
    provider: "greenhouse",
    boardToken: normalizedBoardToken,
    jobId: normalizedJobId,
    canonicalId,
    documentId: encodeURIComponent(canonicalId),
  };
}

function createProviderIdentity(provider: AtsProvider, tenant: string, jobId: string): AtsJobIdentity {
  const boardToken = assertTenantKey(tenant);
  const normalizedJobId = provider === "ashby" || provider === "lever"
    ? (() => { const value = jobId.trim().toLowerCase(); if (!UUID_PATTERN.test(value)) throw new Error("Invalid ATS UUID job ID."); return value; })()
    : provider === "workday"
      ? (() => { const value = jobId.trim().toLowerCase(); if (!/^jobreq-\d+$/.test(value)) throw new Error("Invalid Workday requisition ID."); return value; })()
      : assertNumericJobId(jobId);
  const canonicalId = `${provider}:${boardToken}:${normalizedJobId}`;
  return { provider, boardToken, jobId: normalizedJobId, canonicalId, documentId: encodeURIComponent(canonicalId) };
}

/** Parses and validates a canonical ATS job ID. Full URLs are not accepted. */
export function parseAtsJobId(value: string): AtsJobIdentity {
  const normalized = value.trim();
  const parts = normalized.split(":");
  if (parts.length !== 3 || !["greenhouse", "ashby", "careerpuck", "lever", "career", "workday"].includes(parts[0])) {
    throw new Error("Invalid or unsupported ATS job ID.");
  }
  const provider = parts[0] as AtsProvider;
  return provider === "greenhouse" ? createGreenhouseAtsIdentity(parts[1], parts[2]) : createProviderIdentity(provider, parts[1], parts[2]);
}

/** The only normalized URL accepted for a canonical ATS identity. */
export function getCanonicalAtsUrl(identity: AtsJobIdentity): string {
  switch (identity.provider) {
    case "greenhouse": return `https://job-boards.greenhouse.io/${identity.boardToken}/jobs/${identity.jobId}`;
    case "ashby": return `https://jobs.ashbyhq.com/${identity.boardToken}/${identity.jobId}`;
    case "careerpuck": return `https://app.careerpuck.com/job-board/${identity.boardToken}/job/${identity.jobId}`;
    case "lever": return `https://jobs.lever.co/${identity.boardToken}/${identity.jobId}`;
    case "career":
      if (identity.boardToken === "instacart") return `https://instacart.careers/job/?gh_jid=${identity.jobId}`;
      throw new Error("This career identity requires its verified normalized job-page URL.");
    case "workday":
      throw new Error("This Workday identity requires its verified normalized job-page URL.");
  }
}

/** Validates the persisted normalized URL without treating mutable title or
 * location slugs as part of identity equality. */
export function isCanonicalAtsUrl(identity: AtsJobIdentity, value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
    if (["greenhouse", "ashby", "careerpuck", "lever"].includes(identity.provider)) return value === getCanonicalAtsUrl(identity);
    if (identity.provider === "career") {
      if (identity.boardToken === "instacart") {
        return url.hostname === "instacart.careers" && url.pathname === "/job/"
          && url.searchParams.toString() === `gh_jid=${identity.jobId}`;
      }
      return identity.boardToken === "stripe" && url.hostname === "stripe.com"
        && new RegExp(`^/careers/listing/[a-z0-9-]+/${identity.jobId}/?$`, "i").test(url.pathname)
        && !url.search;
    }
    if (identity.provider === "workday") {
      const tenant = identity.boardToken.match(/^([a-z0-9_-]+)-(wd\d+)-([a-z0-9_-]+)$/);
      if (!tenant) return false;
      const [, tenantName, instance, site] = tenant;
      if (url.hostname !== `${tenantName}.${instance}.myworkdayjobs.com`) return false;
      const segments = url.pathname.split("/").filter(Boolean);
      const jobIndex = segments.indexOf("job");
      if (jobIndex < 0 || segments[jobIndex - 1]?.toLowerCase() !== site || jobIndex + 2 >= segments.length) return false;
      return new RegExp(`_JOBREQ-${identity.jobId.slice("jobreq-".length)}$`, "i").test(segments.at(-1) || "") && !url.search;
    }
    return false;
  } catch { return false; }
}

/** Encodes a validated canonical ATS ID as one deterministic Firestore document ID. */
export function getAtsJobDocumentId(atsJobId: string): string {
  return parseAtsJobId(atsJobId).documentId;
}

/** Reverses a Firestore ATS document ID and validates the recovered canonical ID. */
export function getAtsJobIdFromDocumentId(documentId: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(documentId);
  } catch {
    throw new Error("Invalid ATS job document ID.");
  }
  return parseAtsJobId(decoded).canonicalId;
}
