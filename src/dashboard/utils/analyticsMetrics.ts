import type { Application } from "../../types/application";
import {
  getAppliedAtTimestampMillis,
  getApplicationDateRange,
  type ApplicationDateFilter,
} from "./dashboardFilter";
import { calculateApplicationConversionAnalytics, hasReachedInterview, isSubmittedApplication } from "./conversionAnalytics";

const DAY_MS = 86_400_000;

export type AnalyticsGranularity = "daily" | "weekly" | "monthly";
export type DurationEventField = "firstResponseAt" | "rejectedAt";
export type DurationDistributionBand = { label: string; count: number };

export interface DurationStatistics {
  averageDays: number | null;
  medianDays: number | null;
  sampleCount: number;
  distribution: DurationDistributionBand[];
}

export interface ApplicationCohortPeriod {
  key: string;
  label: string;
  startAt: Date;
  submitted: number;
  interviewed: number;
  interviewRate: number | null;
}

export interface AgingBucket {
  label: string;
  count: number;
}

export interface ApplicationAgingStatistics {
  totalPending: number;
  olderThan30Days: number;
  buckets: AgingBucket[];
}

export type CompanySortKey = "company" | "submitted" | "interviewed" | "interviewRate" | "rejected" | "pending" | "averageResponseDays" | "averageRejectionDays";
export interface CompanyPerformance {
  company: string;
  submitted: number;
  interviewed: number;
  interviewRate: number | null;
  rejected: number;
  pending: number;
  response: DurationStatistics;
  rejection: DurationStatistics;
}

function localDayStart(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addLocalDays(date: Date, amount: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + amount);
  return result;
}

function periodStart(date: Date, granularity: AnalyticsGranularity): Date {
  if (granularity === "daily") return localDayStart(date);
  if (granularity === "weekly") return addLocalDays(date, -((date.getDay() + 6) % 7));
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function nextPeriod(date: Date, granularity: AnalyticsGranularity): Date {
  if (granularity === "daily") return addLocalDays(date, 1);
  if (granularity === "weekly") return addLocalDays(date, 7);
  return new Date(date.getFullYear(), date.getMonth() + 1, 1);
}

function periodKey(date: Date, granularity: AnalyticsGranularity): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return granularity === "monthly" ? `${year}-${month}` : `${year}-${month}-${day}`;
}

function periodLabel(date: Date, granularity: AnalyticsGranularity): string {
  if (granularity === "monthly") return new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" }).format(date);
  if (granularity === "daily") return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
  const end = addLocalDays(date, 6);
  const left = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
  const right = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(date.getFullYear() !== end.getFullYear() ? { year: "numeric" } : {}) }).format(end);
  return `${left}–${right}`;
}

function minMaxAppliedDate(applications: Application[]): { min: Date | null; max: Date | null } {
  const millis = applications
    .filter(isSubmittedApplication)
    .map((app) => getAppliedAtTimestampMillis(app.appliedAt))
    .filter((value): value is number => value !== null);
  if (!millis.length) return { min: null, max: null };
  return {
    min: new Date(Math.min(...millis)),
    max: new Date(Math.max(...millis)),
  };
}

/**
 * Groups submitted records by local appliedAt cohorts. Bounded date selections
 * include empty periods; All Time only emits occupied periods, preventing an
 * unbounded run of empty buckets for long historical ranges.
 */
export function buildApplicationCohortPeriods(
  applications: Application[],
  granularity: AnalyticsGranularity,
  dateFilter: ApplicationDateFilter,
  referenceDate: Date = new Date(),
): ApplicationCohortPeriod[] {
  const range = getApplicationDateRange(dateFilter, referenceDate);
  if (range.error) return [];
  const cohorts = applications.filter(isSubmittedApplication).flatMap((app) => {
    const millis = getAppliedAtTimestampMillis(app.appliedAt);
    if (millis === null) return [];
    const startAt = periodStart(new Date(millis), granularity);
    return [{ key: periodKey(startAt, granularity), startAt, interviewed: hasReachedInterview(app, referenceDate) ? 1 : 0 }];
  });
  const counts = new Map<string, { startAt: Date; submitted: number; interviewed: number }>();
  for (const cohort of cohorts) {
    const current = counts.get(cohort.key) || { startAt: cohort.startAt, submitted: 0, interviewed: 0 };
    current.submitted++;
    current.interviewed += cohort.interviewed;
    counts.set(cohort.key, current);
  }

  const hasBound = range.startInclusiveMs !== undefined || range.endExclusiveMs !== undefined;
  if (!hasBound) {
    return [...counts.entries()].sort((a, b) => a[1].startAt.getTime() - b[1].startAt.getTime()).map(([key, value]) => ({
      key,
      label: periodLabel(value.startAt, granularity),
      startAt: value.startAt,
      submitted: value.submitted,
      interviewed: value.interviewed,
      interviewRate: value.submitted ? value.interviewed / value.submitted * 100 : null,
    }));
  }

  const minMax = minMaxAppliedDate(applications);
  const startRaw = range.startInclusiveMs !== undefined
    ? new Date(range.startInclusiveMs)
    : minMax.min;
  let endRaw = range.endExclusiveMs !== undefined ? new Date(range.endExclusiveMs) : null;
  if (!endRaw && range.startInclusiveMs !== undefined) endRaw = addLocalDays(localDayStart(referenceDate), 1);
  if (!startRaw || !endRaw) return [];
  const start = periodStart(startRaw, granularity);
  const endExclusive = periodStart(endRaw, granularity);
  const endLimit = endExclusive.getTime() < endRaw.getTime() ? nextPeriod(endExclusive, granularity) : endExclusive;
  const output: ApplicationCohortPeriod[] = [];
  for (let cursor = start; cursor.getTime() < endLimit.getTime(); cursor = nextPeriod(cursor, granularity)) {
    const key = periodKey(cursor, granularity);
    const value = counts.get(key) || { startAt: cursor, submitted: 0, interviewed: 0 };
    output.push({
      key,
      label: periodLabel(cursor, granularity),
      startAt: cursor,
      submitted: value.submitted,
      interviewed: value.interviewed,
      interviewRate: value.submitted ? value.interviewed / value.submitted * 100 : null,
    });
  }
  return output;
}

const DURATION_BANDS = [
  { label: "Under 1 day", upperExclusive: 1 },
  { label: "1–3 days", upperExclusive: 3 },
  { label: "3–7 days", upperExclusive: 7 },
  { label: "7–14 days", upperExclusive: 14 },
  { label: "14+ days", upperExclusive: Number.POSITIVE_INFINITY },
];

export function calculateDurationStatistics(
  applications: Application[],
  eventField: DurationEventField,
  referenceDate: Date = new Date(),
): DurationStatistics {
  const now = referenceDate.getTime();
  const durations = applications.flatMap((app) => {
    const appliedAt = getAppliedAtTimestampMillis(app.appliedAt);
    const eventAt = getAppliedAtTimestampMillis(app[eventField]);
    if (appliedAt === null || eventAt === null || appliedAt > now || eventAt > now || eventAt < appliedAt) return [];
    return [(eventAt - appliedAt) / DAY_MS];
  }).sort((a, b) => a - b);
  const sampleCount = durations.length;
  const averageDays = sampleCount ? durations.reduce((sum, value) => sum + value, 0) / sampleCount : null;
  const medianDays = sampleCount
    ? sampleCount % 2 ? durations[(sampleCount - 1) / 2] : (durations[sampleCount / 2 - 1] + durations[sampleCount / 2]) / 2
    : null;
  return {
    averageDays,
    medianDays,
    sampleCount,
    distribution: DURATION_BANDS.map((band, index) => ({
      label: band.label,
      count: durations.filter((value) => value >= (index === 0 ? 0 : DURATION_BANDS[index - 1].upperExclusive) && value < band.upperExclusive).length,
    })),
  };
}

function hasRecordedOutcome(app: Application, now: Date): boolean {
  return [app.firstResponseAt, app.interviewAt, app.rejectedAt]
    .some((value) => {
      const millis = getAppliedAtTimestampMillis(value);
      return millis !== null && millis <= now.getTime();
    });
}

function calendarDaysBetween(start: Date, end: Date): number {
  const startUtcDay = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endUtcDay = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.floor((endUtcDay - startUtcDay) / DAY_MS);
}

export function calculateApplicationAging(applications: Application[], referenceDate: Date = new Date()): ApplicationAgingStatistics {
  const now = referenceDate.getTime();
  const today = localDayStart(referenceDate);
  const buckets: AgingBucket[] = [
    { label: "0–7 Days", count: 0 },
    { label: "8–14 Days", count: 0 },
    { label: "15–30 Days", count: 0 },
    { label: "31–60 Days", count: 0 },
    { label: "61+ Days", count: 0 },
  ];
  let totalPending = 0;
  for (const app of applications) {
    if (app.status !== "applied" || !isSubmittedApplication(app) || hasRecordedOutcome(app, referenceDate)) continue;
    const appliedMillis = getAppliedAtTimestampMillis(app.appliedAt);
    if (appliedMillis === null || appliedMillis > now) continue;
    const days = calendarDaysBetween(new Date(appliedMillis), today);
    if (days < 0) continue;
    totalPending++;
    if (days <= 7) buckets[0].count++;
    else if (days <= 14) buckets[1].count++;
    else if (days <= 30) buckets[2].count++;
    else if (days <= 60) buckets[3].count++;
    else buckets[4].count++;
  }
  return { totalPending, olderThan30Days: buckets[3].count + buckets[4].count, buckets };
}

export function aggregateCompanyPerformance(applications: Application[], referenceDate: Date = new Date()): CompanyPerformance[] {
  const groups = new Map<string, { company: string; applications: Application[] }>();
  for (const app of applications) {
    const company = typeof app.company === "string" ? app.company.trim() : "";
    if (!company) continue;
    const key = company.toLocaleLowerCase();
    const group = groups.get(key) || { company, applications: [] };
    if (company.localeCompare(group.company, undefined, { sensitivity: "base" }) < 0) group.company = company;
    group.applications.push(app);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ company, applications: companyApps }) => {
    const submittedApps = companyApps.filter(isSubmittedApplication);
    const conversion = calculateApplicationConversionAnalytics(companyApps);
    const response = calculateDurationStatistics(companyApps, "firstResponseAt", referenceDate);
    const rejection = calculateDurationStatistics(companyApps, "rejectedAt", referenceDate);
    const aging = calculateApplicationAging(companyApps, referenceDate);
    return {
      company,
      submitted: submittedApps.length,
      interviewed: conversion.reachedInterview,
      interviewRate: conversion.interviewConversionRate,
      rejected: companyApps.filter((app) => app.status === "rejected" || app.status === "rejected_after_interview").length,
      pending: aging.totalPending,
      response,
      rejection,
    };
  });
}

export function sortCompanyPerformance(rows: CompanyPerformance[], key: CompanySortKey, direction: "asc" | "desc" = "desc"): CompanyPerformance[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === "company") return sign * a.company.localeCompare(b.company, undefined, { sensitivity: "base" });
    const numeric = (row: CompanyPerformance): number => {
      switch (key) {
        case "submitted": return row.submitted;
        case "interviewed": return row.interviewed;
        case "interviewRate": return row.interviewRate ?? Number.NEGATIVE_INFINITY;
        case "rejected": return row.rejected;
        case "pending": return row.pending;
        case "averageResponseDays": return row.response.averageDays ?? Number.NEGATIVE_INFINITY;
        case "averageRejectionDays": return row.rejection.averageDays ?? Number.NEGATIVE_INFINITY;
      }
    };
    const delta = numeric(a) - numeric(b);
    return delta === 0 ? a.company.localeCompare(b.company, undefined, { sensitivity: "base" }) : sign * delta;
  });
}

export function formatAnalyticsDays(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)} days`;
}
