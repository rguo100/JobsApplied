import type { Application, ApplicationStatus } from "../types/application";

export type CanonicalStatusSelection =
  | { kind: "resolved"; status: ApplicationStatus }
  | { kind: "conflict"; reason: "incompatible_lifecycle_outcomes" | "verified_newer_attempt_ambiguous" };

function timestampMillis(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value && typeof value === "object") {
    const candidate = value as { toMillis?: () => number; toDate?: () => Date; seconds?: number; nanoseconds?: number };
    try {
      if (typeof candidate.toMillis === "function") {
        const millis = candidate.toMillis();
        return Number.isFinite(millis) ? millis : null;
      }
      if (typeof candidate.toDate === "function") {
        const millis = candidate.toDate().getTime();
        return Number.isFinite(millis) ? millis : null;
      }
      if (typeof candidate.seconds === "number") {
        const millis = candidate.seconds * 1000 + Math.floor((candidate.nanoseconds || 0) / 1e6);
        return Number.isFinite(millis) ? millis : null;
      }
    } catch { return null; }
  }
  return null;
}

const compatibleLifecyclePaths: ApplicationStatus[][] = [
  ["saved", "applied", "interview", "rejected_after_interview"],
  ["saved", "applied", "interview", "offer"],
  ["saved", "applied", "rejected"],
  ["saved", "applied", "offer"],
];

function statusOnOneCompatiblePath(statuses: Set<ApplicationStatus>): ApplicationStatus | null {
  for (const path of compatibleLifecyclePaths) {
    if ([...statuses].every((status) => path.includes(status))) {
      const matching = path.filter((status) => statuses.has(status));
      return matching[matching.length - 1] ?? null;
    }
  }
  return null;
}

/**
 * Chooses a canonical display status without mutating or merging application
 * records. `updatedAt`, `createdAt`, and `appliedAt` are deliberately not used
 * to infer lifecycle order: association enrichment can update updatedAt, and
 * legacy/manual appliedAt values do not reliably prove submission chronology.
 */
export function selectCanonicalApplicationStatus(
  applications: Application[],
): CanonicalStatusSelection {
  const statuses = new Set(applications.map((application) => application.status));
  if (statuses.size === 0) return { kind: "conflict", reason: "incompatible_lifecycle_outcomes" };
  if (statuses.size === 1) return { kind: "resolved", status: applications[0].status };

  // A confirmed submission timestamp after a recorded rejection is explicit
  // evidence of an independent newer attempt. It may supersede that older
  // lifecycle only when the latest confirmed attempt points to one outcome.
  const rejections = applications
    .filter((application) => application.rejectedAt != null)
    .map((application) => timestampMillis(application.rejectedAt))
    .filter((time): time is number => time !== null);
  if (rejections.length > 0) {
    const latestRejection = Math.max(...rejections);
    const newerAttempts = applications.flatMap((application) => {
      const summary = application.submissionSummary;
      const submittedAt = summary?.latestOutcome === "confirmed" && summary.confirmedCount > 0
        ? timestampMillis(summary.latestSubmittedAt)
        : null;
      return submittedAt !== null && submittedAt > latestRejection
        ? [{ status: application.status, submittedAt }]
        : [];
    });
    if (newerAttempts.length > 0) {
      const latestSubmission = Math.max(...newerAttempts.map((attempt) => attempt.submittedAt));
      const latestStatuses = new Set(newerAttempts.filter((attempt) => attempt.submittedAt === latestSubmission).map((attempt) => attempt.status));
      if (latestStatuses.size === 1) return { kind: "resolved", status: [...latestStatuses][0] };
      return { kind: "conflict", reason: "verified_newer_attempt_ambiguous" };
    }
  }

  // Interview followed by an ordinary rejection is accepted only when both
  // recorded event timestamps establish that order. A status label alone is
  // insufficient to distinguish it from incompatible independent outcomes.
  if (statuses.has("interview") && statuses.has("rejected")) {
    const interviews = applications.filter((application) => application.status === "interview")
      .map((application) => timestampMillis(application.interviewAt)).filter((time): time is number => time !== null);
    const rejected = applications.filter((application) => application.status === "rejected")
      .map((application) => timestampMillis(application.rejectedAt)).filter((time): time is number => time !== null);
    if (interviews.length && rejected.length && Math.min(...interviews) <= Math.max(...rejected)) {
      const otherStatuses = new Set([...statuses].filter((status) => status !== "interview" && status !== "rejected"));
      if (otherStatuses.size === 0) return { kind: "resolved", status: "rejected" };
    }
  }

  const compatible = statusOnOneCompatiblePath(statuses);
  return compatible
    ? { kind: "resolved", status: compatible }
    : { kind: "conflict", reason: "incompatible_lifecycle_outcomes" };
}
