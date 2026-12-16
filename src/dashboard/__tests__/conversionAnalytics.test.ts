import { strict as assert } from "node:assert";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApplicationDocument, ApplicationStatus } from "../../types/application";
import { ConversionAnalytics } from "../ConversionAnalytics";
import { deduplicateVerifiedAtsApplications, filterAndSortApplications } from "../utils/dashboardFilter";
import {
  calculateApplicationConversionAnalytics,
  formatConversionPercentage,
  getFilteredApplicationConversionAnalytics,
} from "../utils/conversionAnalytics";

function app(id: string, status: ApplicationStatus, appliedAt: Date | null, extras: Partial<ApplicationDocument> = {}): ApplicationDocument {
  const timestamp = appliedAt ? {
    seconds: Math.floor(appliedAt.getTime() / 1000),
    nanoseconds: 0,
    toDate: () => appliedAt,
    toMillis: () => appliedAt.getTime(),
  } as any : null;
  const createdAt = { seconds: 0, nanoseconds: 0, toMillis: () => 0 } as any;
  return {
    documentId: id,
    source: "linkedin",
    externalJobId: id,
    company: "Affirm",
    title: "Backend Engineer",
    location: "Remote",
    url: `https://www.linkedin.com/jobs/view/${id}`,
    status,
    appliedAt: timestamp,
    createdAt,
    updatedAt: createdAt,
    ...extras,
  };
}

const submittedAt = new Date(2026, 2, 10, 12);
const records: ApplicationDocument[] = [
  app("applied", "applied", submittedAt),
  app("interview", "interview", submittedAt),
  app("rejected-after-interview", "rejected_after_interview", submittedAt),
  app("rejected", "rejected", submittedAt),
  app("offer", "offer", submittedAt),
  app("saved", "saved", submittedAt),
  app("saved-confirmed", "saved", submittedAt, { submissionSummary: { confirmedCount: 1, latestAttemptId: "attempt-1", latestOutcome: "confirmed", latestSubmittedAt: null } }),
];

const result = calculateApplicationConversionAnalytics(records);
assert.equal(result.submitted, 6, "saved records are excluded unless a confirmed submission exists");
assert.equal(result.reachedInterview, 3, "Interview, Rejected After Interview, and Offer count as having reached interview");
assert.equal(result.receivedOffer, 1);
assert.equal(result.interviewAndOffer, 1, "Offer is included in the interview-to-offer numerator");
assert.equal(result.interviewConversionRate, 3 / 6 * 100);
assert.equal(result.offerConversionRate, 1 / 6 * 100);
assert.equal(result.interviewToOfferRate, 1 / 3 * 100);

const empty = calculateApplicationConversionAnalytics([]);
assert.deepEqual(empty, {
  submitted: 0,
  reachedInterview: 0,
  receivedOffer: 0,
  interviewAndOffer: 0,
  interviewConversionRate: null,
  offerConversionRate: null,
  interviewToOfferRate: null,
});
assert.equal(calculateApplicationConversionAnalytics([app("only-saved", "saved", submittedAt)]).submitted, 0);
assert.equal(calculateApplicationConversionAnalytics([app("only-applied", "applied", submittedAt)]).reachedInterview, 0);
assert.equal(calculateApplicationConversionAnalytics([app("only-rejected", "rejected", submittedAt)]).reachedInterview, 0, "ordinary rejection is not evidence of interview");
assert.equal(calculateApplicationConversionAnalytics([app("only-offer", "offer", submittedAt)]).reachedInterview, 1, "offer counts as having reached interview for analytics");
const interviewThenOffer = app("transitioned", "interview", submittedAt);
const interviewCountBeforeOffer = calculateApplicationConversionAnalytics([interviewThenOffer]).reachedInterview;
const interviewCountAfterOffer = calculateApplicationConversionAnalytics([{ ...interviewThenOffer, status: "offer" }]).reachedInterview;
assert.equal(interviewCountBeforeOffer, 1);
assert.equal(interviewCountAfterOffer, 1, "an Interview -> Offer transition does not reduce the interview count");
assert.equal(formatConversionPercentage(12.345), "12.35%");
assert.equal(formatConversionPercentage(null), "—");

// Search, company, and appliedAt date filters determine the analytics cohort.
// Status is intentionally absent from this API, so table status changes cannot
// alter analytics membership.
const cohortRecords = [
  app("affirm-interview", "interview", submittedAt, { company: "Affirm", title: "Backend Engineer" }),
  app("affirm-applied", "applied", submittedAt, { company: "Affirm", title: "Frontend Engineer" }),
  app("stripe-offer", "offer", submittedAt, { company: "Stripe", title: "Backend Engineer" }),
  app("affirm-old", "applied", new Date(2026, 1, 20), { company: "Affirm", title: "Backend Engineer" }),
];
const referenceDate = new Date(2026, 2, 10, 15);
const filters = { searchQuery: "backend", companyFilter: "Affirm", dateFilter: { preset: "last_7_days" as const, from: "", to: "" } };
const filtered = getFilteredApplicationConversionAnalytics(cohortRecords, filters, referenceDate);
assert.deepEqual({ submitted: filtered.submitted, interview: filtered.reachedInterview, offers: filtered.receivedOffer }, { submitted: 1, interview: 1, offers: 0 });
const statusFilteredTable = filterAndSortApplications(cohortRecords, {
  ...filters,
  statusFilter: "applied",
  sortBy: "newest",
}, referenceDate);
assert.equal(statusFilteredTable.length, 0, "the table status filter still applies to table rows");
assert.equal(getFilteredApplicationConversionAnalytics(cohortRecords, filters, referenceDate).reachedInterview, 1, "conversion population remains independent from the status filter");

const canonicalA = app("linkedin-a", "interview", submittedAt, { source: "linkedin", atsProvider: "greenhouse", atsJobId: "greenhouse:affirm:123" });
const canonicalB = app("greenhouse-a", "offer", new Date(submittedAt.getTime() + 1000), { source: "greenhouse", externalJobId: "123", atsProvider: "greenhouse", atsJobId: "greenhouse:affirm:123" });
const deduplicated = deduplicateVerifiedAtsApplications([canonicalA, canonicalB]);
assert.equal(deduplicated.length, 1, "canonical cross-posting remains one analytics record");
assert.equal(deduplicated[0].documentId, "greenhouse-a", "existing representative-selection semantics remain intact");
assert.equal(calculateApplicationConversionAnalytics(deduplicated).receivedOffer, 1);

const markup = renderToStaticMarkup(React.createElement(ConversionAnalytics, { analytics: result }));
for (const text of ["Interview Conversion Rate", "Interview Funnel", "Submitted Applications", "Reached Interview", "ignores Status"]) {
  assert.ok(markup.includes(text), `analytics UI should display ${text}`);
}
assert.ok(markup.includes("50.00%"));
assert.ok(markup.includes("3 / 6"));
assert.ok(!markup.includes("Offer Conversion Rate"), "offer conversion card remains hidden");
assert.ok(!markup.includes("Interview-to-Offer Rate"), "interview-to-offer card remains hidden");
assert.ok(!markup.includes("Received Offer"), "received offer funnel bar remains hidden");
assert.ok(markup.includes("Offer is treated as having reached the interview stage"));

console.log("Application conversion analytics tests passed.");
