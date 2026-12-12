import type { HistoricalAtsProbeOutcome } from "../background/historicalAtsBackfillProbe";
import type { Job } from "../types/job";
import type { LinkedInApplyDestinationInspection } from "./linkedinApplyDestination";

export interface ProbePageAssessment {
  outcome: HistoricalAtsProbeOutcome;
  observedPostingId?: string;
  proposedAtsJobId?: string;
  canonicalUrl?: string;
  destinationSource?: "NATIVE_APPLY" | "NATIVE_APPLIED_COMPANY_SITE" | "BOTH";
  reason: string;
}

/** Pure outcome mapping keeps the PoC evidence path independently testable. */
export function assessProbePage(
  requestedPostingId: string,
  job: Job | null,
  destination: LinkedInApplyDestinationInspection,
  accessRestriction: boolean,
  nativeAppliedOnCompanySite: boolean,
  jobUnavailable: boolean,
  nativeClosed: boolean,
): ProbePageAssessment | null {
  if (accessRestriction) {
    return { outcome: "ACCESS_RESTRICTED", observedPostingId: job?.externalJobId, reason: "LinkedIn displayed an access restriction." };
  }
  if (jobUnavailable) {
    return { outcome: "JOB_UNAVAILABLE", observedPostingId: job?.externalJobId, reason: "LinkedIn reported that the job is unavailable." };
  }
  if (job && job.externalJobId !== requestedPostingId) {
    return { outcome: "IDENTITY_MISMATCH", observedPostingId: job.externalJobId, reason: "The active LinkedIn posting does not match the requested posting." };
  }
  if (!job) return null;
  if (destination.kind === "ambiguous") return { outcome: "AMBIGUOUS_DESTINATION", observedPostingId: job.externalJobId, reason: "Multiple incompatible external Apply destinations were found." };
  if (destination.kind === "verified") return { outcome: "VERIFIED_DESTINATION", observedPostingId: job.externalJobId, proposedAtsJobId: destination.detection.identity.canonicalId, canonicalUrl: destination.detection.canonicalUrl, destinationSource: destination.source, reason: "Active posting and strict Greenhouse destination are stable." };
  if (destination.kind === "unsupported") return { outcome: "UNSUPPORTED_ATS", observedPostingId: job.externalJobId, reason: "An external Apply destination is present but is not a supported Greenhouse job." };
  if (destination.kind === "easy_apply") return { outcome: "EASY_APPLY", observedPostingId: job.externalJobId, reason: "This posting exposes LinkedIn Easy Apply, not an external Apply destination." };
  if (destination.kind === "none" && nativeClosed) return { outcome: "JOB_CLOSED_NO_DESTINATION", observedPostingId: job.externalJobId, reason: "LinkedIn explicitly indicates that this posting is not currently accepting applications and exposes no external destination." };
  if (destination.kind === "none" && nativeAppliedOnCompanySite) return { outcome: "ALREADY_APPLIED_NO_DESTINATION", observedPostingId: job.externalJobId, reason: "LinkedIn explicitly indicates that this posting was applied to on the company site; no external destination is currently exposed." };
  return null;
}
