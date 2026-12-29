import type { ApplicationStatusResolution } from "../services/applicationStatusResolver";
import { canTakeVisiblePostingAction } from "../services/applicationStatusResolver";
import type { ExtensionMessage } from "../types/job";

/** Converts internal resolver outcomes into the existing content-script
 * protocol without collapsing an inherited status into a null application. */
export function createApplicationStatusResponse(
  source: string,
  externalJobId: string,
  resolution: ApplicationStatusResolution,
): ExtensionMessage {
  if (resolution.kind === "direct") {
    return {
      type: "APPLICATION_DATA", source, externalJobId,
      application: resolution.application,
      resolvedStatus: resolution.status,
      resolvedAppliedAt: resolution.appliedAt,
      ...(resolution.canonicalInherited ? { canonicalInherited: true } : {}),
      safeMutation: canTakeVisiblePostingAction(resolution),
      resolutionKind: resolution.kind,
    };
  }
  if (resolution.kind === "canonical") {
    return {
      type: "APPLICATION_DATA", source, externalJobId,
      application: resolution.application ?? null,
      resolvedStatus: resolution.status,
      resolvedAppliedAt: resolution.appliedAt,
      canonicalInherited: true,
      safeMutation: canTakeVisiblePostingAction(resolution),
      resolutionKind: resolution.kind,
    };
  }
  if (resolution.kind === "not_found" || resolution.kind === "unresolved") {
    return {
      type: "APPLICATION_DATA", source, externalJobId,
      application: null,
      safeMutation: canTakeVisiblePostingAction(resolution),
      resolutionKind: resolution.kind,
    };
  }

  const error = resolution.kind === "error"
    ? (resolution.error && typeof resolution.error === "object" && "code" in resolution.error && resolution.error.code === "resource-exhausted"
      ? "Firestore usage quota exceeded. Application status is temporarily unavailable."
      : "Could not load the application status. Try again shortly.")
    : resolution.kind === "status_conflict"
      ? "Linked applications have conflicting statuses; the status could not be confirmed."
      : resolution.kind === "identity_conflict"
        ? "This posting has conflicting ATS identity evidence; the status could not be confirmed."
        : "The application status could not be verified. Try again shortly.";
  return {
    type: "APPLICATION_ERROR", source, externalJobId, error,
    resolutionKind: resolution.kind === "error" && resolution.error && typeof resolution.error === "object" && "code" in resolution.error && resolution.error.code === "resource-exhausted"
      ? "quota_exceeded" : resolution.kind,
  };
}
