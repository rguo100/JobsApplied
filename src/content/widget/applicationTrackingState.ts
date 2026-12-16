import type { Application, ApplicationStatus } from "../../types/application";

export interface ApplicationTrackingState {
  mode: "applied" | "not_applied";
  application: Application | null;
  displayStatus?: ApplicationStatus;
  displayAppliedAt?: Application["appliedAt"];
  canonicalInherited?: boolean;
}

/** A Firestore application document represents a tracked job, regardless of workflow status. */
export function deriveApplicationTrackingState(
  application: Application | null,
  resolved: { status?: ApplicationStatus; appliedAt?: Application["appliedAt"]; canonicalInherited?: boolean } = {},
): ApplicationTrackingState {
  if (application) return {
    mode: "applied", application,
    displayStatus: resolved.status ?? application.status,
    displayAppliedAt: resolved.appliedAt ?? application.appliedAt,
    canonicalInherited: resolved.canonicalInherited ?? false,
  };
  if (resolved.canonicalInherited && resolved.status) return {
    mode: "applied", application: null,
    displayStatus: resolved.status,
    displayAppliedAt: resolved.appliedAt,
    canonicalInherited: true,
  };
  return { mode: "not_applied", application: null, displayStatus: undefined, displayAppliedAt: undefined, canonicalInherited: false };
}
