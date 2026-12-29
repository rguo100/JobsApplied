import { Application } from "./application";

export interface Job {
  source: "linkedin" | "greenhouse" | "web";
  externalJobId: string;
  title: string;
  company: string;
  location: string;
  url: string;
  /** Ephemeral, locally verified canonical job URL. Never persisted by discovery. */
  atsCanonicalUrl?: string;
  /** Posting identity the local destination was extracted from; guards SPA staleness. */
  atsCanonicalForExternalJobId?: string;
  /** Explicit contradictory/unsupported native destination evidence clears a prior same-posting URL. */
  atsCanonicalEvidenceInvalidated?: boolean;
}

export interface MutationIdentity {
  requestId: string;
  source: string;
  externalJobId: string;
}

export type ExtensionMessage =
  | { type: "GET_CURRENT_JOB" }
  | { type: "CURRENT_JOB_RESPONSE"; job: Job | null; dryRun?: boolean }
  | { type: "GET_GREENHOUSE_JOB" }
  | { type: "GREENHOUSE_JOB_RESPONSE"; job: Job | null }
  | { type: "JOB_UPDATED"; job: Job | null }
  // Content ↔ Background Bridge messages for Day 4 Inline Widget
  | { type: "AUTH_STATE_REQUEST" }
  | { type: "AUTH_STATE_RESPONSE"; isAuthenticated: boolean; uid?: string }
  | { type: "APPLICATION_SUBSCRIBE"; source: string; externalJobId: string; atsCanonicalUrl?: string; atsCanonicalForExternalJobId?: string; activePostingUrl?: string }
  | { type: "APPLICATION_UNSUBSCRIBE"; source: string; externalJobId: string }
  | { type: "APPLICATION_DATA"; source: string; externalJobId: string; application: Application | null; safeMutation?: boolean; resolutionKind?: string; resolvedStatus?: Application["status"]; resolvedAppliedAt?: Application["appliedAt"]; canonicalInherited?: boolean }
  | { type: "APPLICATION_ERROR"; source: string; externalJobId: string; error: string; resolutionKind?: string }
  | ({ type: "MARK_JOB_APPLIED"; job: Job } & MutationIdentity)
  | ({ type: "MARK_JOB_APPLIED_RESPONSE"; success: boolean; error?: string } & MutationIdentity)
  | ({ type: "DELETE_APPLICATION" } & MutationIdentity)
  | ({ type: "DELETE_APPLICATION_RESPONSE"; success: boolean; error?: string } & MutationIdentity);

export function matchesMutationIdentity(
  message: MutationIdentity,
  expected: MutationIdentity
): boolean {
  return (
    message.requestId === expected.requestId &&
    message.source === expected.source &&
    message.externalJobId === expected.externalJobId
  );
}

