import type { Application } from "../../types/application";
import {
  getAppliedAtTimestampMillis,
  filterApplicationsForConversionAnalytics,
  type ConversionAnalyticsFilterState,
} from "./dashboardFilter";

export interface ConversionAnalytics {
  submitted: number;
  reachedInterview: number;
  receivedOffer: number;
  interviewAndOffer: number;
  interviewConversionRate: number | null;
  offerConversionRate: number | null;
  interviewToOfferRate: number | null;
}

function isConfirmedSubmissionSummary(app: Application): boolean {
  const summary = app.submissionSummary;
  return Boolean(summary && Number.isInteger(summary.confirmedCount) && summary.confirmedCount > 0);
}

export function isSubmittedApplication(app: Application): boolean {
  if ("canonicalStatusConflict" in app && app.canonicalStatusConflict) return false;
  switch (app.status) {
    case "saved":
      // A Saved record is normally unsubmitted. A confirmed attempt is
      // authoritative evidence that it was submitted despite the current label.
      return isConfirmedSubmissionSummary(app);
    case "applied":
    case "interview":
    case "rejected":
    case "rejected_after_interview":
    case "offer":
      return true;
    default:
      return false;
  }
}

export function hasReachedInterview(app: Application, now: Date = new Date()): boolean {
  // The persisted application model stores only the latest status. Offer is
  // treated as having reached interview so a transition from Interview to
  // Offer does not reduce the interview conversion count.
  const recordedInterview = getAppliedAtTimestampMillis(app.interviewAt);
  return app.status === "interview" || app.status === "rejected_after_interview" || app.status === "offer"
    || (recordedInterview !== null && recordedInterview <= now.getTime());
}

function hasOfferEvidence(app: Application): boolean {
  return app.status === "offer";
}

export function calculateApplicationConversionAnalytics(applications: Application[]): ConversionAnalytics {
  const submittedApplications = applications.filter((application) =>
    !("canonicalStatusConflict" in application && application.canonicalStatusConflict) && isSubmittedApplication(application)
  );
  const interviewApplications = submittedApplications.filter((app) => hasReachedInterview(app));
  const offerApplications = submittedApplications.filter(hasOfferEvidence);
  const interviewAndOffer = submittedApplications.filter((app) => hasReachedInterview(app) && hasOfferEvidence(app)).length;
  const percent = (numerator: number, denominator: number): number | null => denominator === 0 ? null : numerator / denominator * 100;

  return {
    submitted: submittedApplications.length,
    reachedInterview: interviewApplications.length,
    receivedOffer: offerApplications.length,
    interviewAndOffer,
    interviewConversionRate: percent(interviewApplications.length, submittedApplications.length),
    offerConversionRate: percent(offerApplications.length, submittedApplications.length),
    interviewToOfferRate: percent(interviewAndOffer, interviewApplications.length),
  };
}

export function getFilteredApplicationConversionAnalytics<T extends Application>(
  deduplicatedApplications: T[],
  filters: ConversionAnalyticsFilterState,
  referenceDate: Date = new Date(),
): ConversionAnalytics {
  const cohort = filterApplicationsForConversionAnalytics(deduplicatedApplications, filters, referenceDate);
  return calculateApplicationConversionAnalytics(cohort);
}

export function formatConversionPercentage(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)}%`;
}
