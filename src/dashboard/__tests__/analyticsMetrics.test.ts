import { strict as assert } from "node:assert";
import type { Application, ApplicationStatus } from "../../types/application";
import { buildApplicationCohortPeriods, aggregateCompanyPerformance, calculateApplicationAging, calculateDurationStatistics, sortCompanyPerformance } from "../utils/analyticsMetrics";
import type { ApplicationDateFilter } from "../utils/dashboardFilter";

function ts(date: Date | null): any {
  return date ? { seconds: Math.floor(date.getTime() / 1000), nanoseconds: (date.getTime() % 1000) * 1_000_000, toMillis: () => date.getTime(), toDate: () => date } : null;
}
function app(id: string, status: ApplicationStatus, appliedAt: Date | null, extras: Partial<Application> = {}): Application {
  const timestamp = ts(new Date(2026, 0, 1));
  return {
    source: "linkedin", externalJobId: id, company: "Acme", title: "Engineer", location: "Remote", url: `https://example.test/${id}`,
    status, appliedAt: ts(appliedAt), createdAt: timestamp, updatedAt: timestamp, ...extras,
  };
}
const custom = (from: string, to: string): ApplicationDateFilter => ({ preset: "custom", from, to });
const reference = new Date(2026, 2, 10, 12);

// Daily, weekly (Monday-start), monthly, year transition, DST, and zero periods.
{
  const daily = buildApplicationCohortPeriods([
    app("jan31", "applied", new Date(2026, 0, 31, 9)),
    app("feb2", "interview", new Date(2026, 1, 2, 9)),
  ], "daily", custom("2026-01-31", "2026-02-02"), reference);
  assert.equal(daily.length, 3);
  assert.deepEqual(daily.map((period) => period.submitted), [1, 0, 1]);
  assert.equal(daily[0].startAt.getDate(), 31);
  assert.equal(daily[1].startAt.getMonth(), 1);

  const weekly = buildApplicationCohortPeriods([
    app("sun", "applied", new Date(2026, 0, 11, 23)),
    app("mon", "offer", new Date(2026, 0, 12, 1)),
  ], "weekly", custom("2026-01-05", "2026-01-18"), reference);
  assert.equal(weekly.length, 2);
  assert.equal(weekly[0].startAt.getDay(), 1, "weekly cohorts begin Monday");
  assert.deepEqual(weekly.map((period) => period.submitted), [1, 1]);

  const monthly = buildApplicationCohortPeriods([
    app("dec", "applied", new Date(2025, 11, 31, 23)),
    app("jan", "applied", new Date(2026, 0, 1, 1)),
  ], "monthly", custom("2025-12-01", "2026-01-31"), reference);
  assert.equal(monthly.length, 2);
  assert.deepEqual(monthly.map((period) => period.key), ["2025-12", "2026-01"]);

  const dst = buildApplicationCohortPeriods([
    app("before-dst", "applied", new Date(2026, 2, 7, 23, 30)),
    app("after-dst", "applied", new Date(2026, 2, 9, 0, 15)),
  ], "daily", custom("2026-03-07", "2026-03-09"), reference);
  assert.equal(dst.length, 3);
  assert.deepEqual(dst.map((period) => period.submitted), [1, 0, 1]);

  const emptyBounded = buildApplicationCohortPeriods([], "daily", custom("2026-03-01", "2026-03-03"), reference);
  assert.deepEqual(emptyBounded.map((period) => period.submitted), [0, 0, 0]);
  const allTimeSparse = buildApplicationCohortPeriods([
    app("old", "applied", new Date(2000, 0, 1)),
    app("new", "applied", new Date(2026, 0, 1)),
  ], "daily", { preset: "all_time", from: "", to: "" }, reference);
  assert.equal(allTimeSparse.length, 2, "All Time avoids empty buckets across long gaps");
}

// Cohort conversion uses the same interview classification, including Offer
// and reliable interviewAt evidence; periods without submitted applications
// have no fabricated zero-percent rate.
{
  const periods = buildApplicationCohortPeriods([
    app("applied", "applied", new Date(2026, 1, 2)),
    app("interview", "interview", new Date(2026, 1, 2)),
    app("offer", "offer", new Date(2026, 1, 2)),
    app("legacy-rejected", "rejected", new Date(2026, 1, 2)),
    app("event-evidence", "applied", new Date(2026, 1, 2), { interviewAt: ts(new Date(2026, 1, 5)) }),
  ], "weekly", custom("2026-02-02", "2026-02-08"), reference);
  assert.equal(periods[0].submitted, 5);
  assert.equal(periods[0].interviewed, 3);
  assert.equal(periods[0].interviewRate, 60);
  const zero = buildApplicationCohortPeriods([], "weekly", custom("2026-02-02", "2026-02-08"), reference);
  assert.equal(zero[0].interviewRate, null);
}

// Response and rejection timing use first event timestamps, elapsed days,
// and reject missing, invalid, negative, or future samples.
{
  const start = new Date(2026, 1, 1, 12);
  const responseSamples = [
    app("one-day", "interview", start, { firstResponseAt: ts(new Date(start.getTime() + 86_400_000)) }),
    app("three-day", "rejected_after_interview", start, { firstResponseAt: ts(new Date(start.getTime() + 3 * 86_400_000)) }),
    app("negative", "interview", start, { firstResponseAt: ts(new Date(start.getTime() - 1)) }),
    app("future", "interview", start, { firstResponseAt: ts(new Date(reference.getTime() + 1)) }),
    app("missing", "applied", start),
    app("invalid", "interview", start, { firstResponseAt: { seconds: Number.NaN } as any }),
    app("future-applied", "interview", new Date(reference.getTime() + 1), { firstResponseAt: ts(new Date(reference.getTime() + 2)) }),
  ];
  const response = calculateDurationStatistics(responseSamples, "firstResponseAt", reference);
  assert.equal(response.sampleCount, 2);
  assert.equal(response.averageDays, 2);
  assert.equal(response.medianDays, 2);
  assert.deepEqual(response.distribution.map((bucket) => bucket.count), [0, 1, 1, 0, 0]);

  const rejectionSamples = [
    app("direct", "rejected", start, { rejectedAt: ts(new Date(start.getTime() + 2 * 86_400_000)) }),
    app("post-interview", "rejected_after_interview", start, { interviewAt: ts(new Date(start.getTime() + 3 * 86_400_000)), rejectedAt: ts(new Date(start.getTime() + 5 * 86_400_000)) }),
  ];
  const rejection = calculateDurationStatistics(rejectionSamples, "rejectedAt", reference);
  assert.equal(rejection.sampleCount, 2);
  assert.equal(rejection.averageDays, 3.5);
  assert.equal(rejection.medianDays, 3.5);
  assert.equal(calculateDurationStatistics([app("legacy", "rejected", start)], "rejectedAt", reference).averageDays, null);
  assert.equal(calculateDurationStatistics([], "firstResponseAt", reference).sampleCount, 0);
}

// Aging uses non-overlapping local calendar-day buckets, only pending Applied
// statuses, and excludes future dates or records with a recorded outcome.
{
  const atAge = (id: string, age: number, status: ApplicationStatus = "applied", extras: Partial<Application> = {}) => {
    const date = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate() - age, 10);
    return app(id, status, date, extras);
  };
  const aging = calculateApplicationAging([
    ...[0, 7, 8, 14, 15, 30, 31, 60, 61].map((days) => atAge(`age-${days}`, days)),
    atAge("interview", 2, "interview"), atAge("rejected", 2, "rejected"),
    atAge("offer", 2, "offer"), atAge("saved", 2, "saved"),
    atAge("responded", 2, "applied", { firstResponseAt: ts(new Date(2026, 2, 9)) }),
    app("future-age", "applied", new Date(2026, 2, 12)),
    app("missing-age", "applied", null),
  ], reference);
  assert.equal(aging.totalPending, 9);
  assert.deepEqual(aging.buckets.map((bucket) => bucket.count), [2, 2, 2, 2, 1]);
  assert.equal(aging.olderThan30Days, 3);
}

// Company normalization, submitted/interview/rejected/pending totals, shared
// timing metrics, and numeric/company sorting.
{
  const rows = aggregateCompanyPerformance([
    app("a1", "applied", new Date(2026, 2, 1), { company: "Acme", firstResponseAt: ts(new Date(2026, 2, 2)) }),
    app("a2", "interview", new Date(2026, 2, 2), { company: " acme ", firstResponseAt: ts(new Date(2026, 2, 4)) }),
    app("a3", "rejected_after_interview", new Date(2026, 2, 3), { company: "Acme", rejectedAt: ts(new Date(2026, 2, 5)) }),
    app("a4", "applied", new Date(2026, 2, 4), { company: "Acme" }),
    app("b1", "offer", new Date(2026, 2, 1), { company: "Beta" }),
  ], reference);
  assert.equal(rows.length, 2, "trimmed/case-normalized company labels share a row");
  const acme = rows.find((row) => row.company.toLowerCase() === "acme")!;
  assert.equal(acme.submitted, 4);
  assert.equal(acme.interviewed, 2);
  assert.equal(acme.rejected, 1);
  assert.equal(acme.pending, 1);
  assert.equal(acme.response.sampleCount, 2);
  assert.equal(acme.rejection.sampleCount, 1);
  assert.equal(sortCompanyPerformance(rows, "submitted")[0].submitted, 4);
  assert.equal(sortCompanyPerformance(rows, "company", "asc")[0].company, "Acme");
}

console.log("Analytics metrics tests passed.");
