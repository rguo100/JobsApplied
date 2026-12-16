import type { ApplicationStatus } from "../types/application";

export interface ApplicationStatusUpdate<TUpdatedAt> {
  status: ApplicationStatus;
  updatedAt: TUpdatedAt;
  firstResponseAt?: TUpdatedAt;
  interviewAt?: TUpdatedAt;
  rejectedAt?: TUpdatedAt;
}

export interface ExistingApplicationStatusEvents {
  firstResponseAt?: unknown;
  interviewAt?: unknown;
  rejectedAt?: unknown;
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

/** Creates first-occurrence timestamps only for the specified status transitions. */
export function createApplicationStatusUpdate<TUpdatedAt>(
  status: ApplicationStatus,
  updatedAt: TUpdatedAt,
  previousStatus?: ApplicationStatus,
  existingEvents: ExistingApplicationStatusEvents = {},
): ApplicationStatusUpdate<TUpdatedAt> {
  const update: ApplicationStatusUpdate<TUpdatedAt> = { status, updatedAt };
  if (previousStatus === "applied" && status === "interview") {
    if (isAbsent(existingEvents.firstResponseAt)) update.firstResponseAt = updatedAt;
    if (isAbsent(existingEvents.interviewAt)) update.interviewAt = updatedAt;
  } else if (previousStatus === "applied" && status === "rejected") {
    if (isAbsent(existingEvents.firstResponseAt)) update.firstResponseAt = updatedAt;
    if (isAbsent(existingEvents.rejectedAt)) update.rejectedAt = updatedAt;
  } else if (previousStatus === "interview" && status === "rejected_after_interview") {
    if (isAbsent(existingEvents.rejectedAt)) update.rejectedAt = updatedAt;
  }
  return update;
}
