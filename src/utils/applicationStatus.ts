import { ApplicationStatus } from "../types/application";

/**
 * Maps an ApplicationStatus enum value to its canonical user-facing label.
 * Preserves strict cross-surface consistency across Dashboard,
 * Chrome Extension Popup, and LinkedIn Inline Widget.
 *
 * Persisted enum values:
 * - "applied"   -> "Applied"
 * - "interview" -> "Interview"
 * - "rejected"  -> "Rejected"
 * - "rejected_after_interview" -> "Rejected After Interview"
 * - "offer"     -> "Offer"
 * - "saved"     -> "Saved"
 */
export function getApplicationStatusLabel(
  status: ApplicationStatus | string | null | undefined
): string {
  switch (status) {
    case "applied":
      return "Applied";
    case "interview":
      return "Interview";
    case "rejected":
      return "Rejected";
    case "rejected_after_interview":
      return "Rejected After Interview";
    case "offer":
      return "Offer";
    case "saved":
      return "Saved";
    default:
      return "Applied";
  }
}
