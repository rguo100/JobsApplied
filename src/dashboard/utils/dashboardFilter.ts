import { Application, ApplicationStatus } from "../../types/application";
import { Timestamp } from "firebase/firestore";
import { parseAtsJobId } from "../../types/ats";
import { selectCanonicalApplicationStatus } from "../../services/canonicalApplicationStatus";

export type SortOption = "newest" | "oldest" | "company_asc";
export type ApplicationDatePreset = "all_time" | "today" | "yesterday" | "this_week" | "last_week" | "last_7_days" | "last_30_days" | "this_month" | "last_month" | "custom";

export interface ApplicationDateFilter {
  preset: ApplicationDatePreset;
  from: string;
  to: string;
}

export interface DateRangeBounds {
  startInclusiveMs?: number;
  endExclusiveMs?: number;
  error?: string;
}

export interface DashboardFilterState {
  searchQuery: string;
  statusFilter: ApplicationStatus | "all";
  companyFilter: string; // "all" or specific company name
  sortBy: SortOption;
  dateFilter?: ApplicationDateFilter;
}

export interface ConversionAnalyticsFilterState {
  searchQuery: string;
  companyFilter: string;
  dateFilter?: ApplicationDateFilter;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addLocalDays(date: Date, days: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

function parseDateInput(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

/** Builds local-calendar boundaries. The exclusive end is always the next
 * local midnight, including across DST and month/year transitions. */
export function getApplicationDateRange(
  filter: ApplicationDateFilter | undefined,
  referenceDate: Date = new Date(),
): DateRangeBounds {
  const preset = filter?.preset || "all_time";
  if (preset === "all_time") return {};
  const today = startOfLocalDay(referenceDate);
  const tomorrow = addLocalDays(today, 1);
  if (preset === "today") return { startInclusiveMs: today.getTime(), endExclusiveMs: tomorrow.getTime() };
  if (preset === "yesterday") return { startInclusiveMs: addLocalDays(today, -1).getTime(), endExclusiveMs: today.getTime() };
  const monday = addLocalDays(today, -((today.getDay() + 6) % 7));
  if (preset === "this_week") return { startInclusiveMs: monday.getTime(), endExclusiveMs: addLocalDays(monday, 7).getTime() };
  if (preset === "last_week") return { startInclusiveMs: addLocalDays(monday, -7).getTime(), endExclusiveMs: monday.getTime() };
  if (preset === "last_7_days") return { startInclusiveMs: addLocalDays(today, -6).getTime(), endExclusiveMs: tomorrow.getTime() };
  if (preset === "last_30_days") return { startInclusiveMs: addLocalDays(today, -29).getTime(), endExclusiveMs: tomorrow.getTime() };
  if (preset === "this_month") {
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    return { startInclusiveMs: start.getTime(), endExclusiveMs: new Date(today.getFullYear(), today.getMonth() + 1, 1).getTime() };
  }
  if (preset === "last_month") {
    const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    return { startInclusiveMs: start.getTime(), endExclusiveMs: new Date(today.getFullYear(), today.getMonth(), 1).getTime() };
  }
  if (preset === "custom") {
    const from = filter?.from ? parseDateInput(filter.from) : null;
    const to = filter?.to ? parseDateInput(filter.to) : null;
    if (filter?.from && !from) return { error: "Enter a valid From date." };
    if (filter?.to && !to) return { error: "Enter a valid To date." };
    if (from && to && from.getTime() > to.getTime()) return { error: "From date must be on or before To date." };
    return {
      ...(from ? { startInclusiveMs: from.getTime() } : {}),
      ...(to ? { endExclusiveMs: addLocalDays(to, 1).getTime() } : {}),
    };
  }
  return {};
}

/** Reads only appliedAt; unlike dashboard sort order, no createdAt fallback. */
export function getAppliedAtTimestampMillis(value: unknown): number | null {
  if (value == null) return null;
  try {
    let millis: number;
    if (value instanceof Date) millis = value.getTime();
    else if (typeof value === "number") millis = value;
    else if (typeof value === "object" && value !== null && "toMillis" in value && typeof value.toMillis === "function") millis = value.toMillis();
    else if (typeof value === "object" && value !== null && "toDate" in value && typeof value.toDate === "function") millis = value.toDate().getTime();
    else if (typeof value === "object" && value !== null && "seconds" in value && typeof value.seconds === "number") {
      const nanos = "nanoseconds" in value && typeof value.nanoseconds === "number" ? value.nanoseconds : 0;
      millis = value.seconds * 1000 + nanos / 1_000_000;
    } else return null;
    return Number.isFinite(millis) && Number.isFinite(new Date(millis).getTime()) ? millis : null;
  } catch { return null; }
}

export function matchesApplicationDateFilter(
  appliedAt: unknown,
  filter: ApplicationDateFilter | undefined,
  referenceDate: Date = new Date(),
): boolean {
  const range = getApplicationDateRange(filter, referenceDate);
  if (range.error) return false;
  if ((range.startInclusiveMs === undefined && range.endExclusiveMs === undefined)) return true;
  const millis = getAppliedAtTimestampMillis(appliedAt);
  if (millis === null) return false;
  return (range.startInclusiveMs === undefined || millis >= range.startInclusiveMs)
    && (range.endExclusiveMs === undefined || millis < range.endExclusiveMs);
}

/** Search, company, and application-date filters shared by the Dashboard table
 * and conversion analytics. Status is deliberately excluded from this cohort. */
export function filterApplicationsForConversionAnalytics<T extends Application>(
  applications: T[],
  filterState: ConversionAnalyticsFilterState,
  referenceDate: Date = new Date(),
): T[] {
  const normalizedQuery = (filterState.searchQuery || "").trim().toLowerCase();
  const normalizedCompany = (filterState.companyFilter || "all").trim();
  return applications.filter((app) => {
    if (normalizedQuery.length > 0) {
      const companyMatch = (app.company || "").toLowerCase().includes(normalizedQuery);
      const titleMatch = (app.title || "").toLowerCase().includes(normalizedQuery);
      if (!companyMatch && !titleMatch) return false;
    }
    if (normalizedCompany !== "all" && (app.company || "").trim().toLowerCase() !== normalizedCompany.toLowerCase()) return false;
    return matchesApplicationDateFilter(app.appliedAt, filterState.dateFilter, referenceDate);
  });
}

export interface SummaryCounts {
  total: number;
  applied: number;
  interview: number;
  rejected: number;
  rejectedAfterInterview: number;
  offer: number;
}

/**
 * A LinkedIn document joins a Greenhouse job only through a verified ATS
 * association. When both representations exist, keep one dashboard row and
 * one statistics contribution while leaving both historical documents intact.
 */
export function deduplicateVerifiedAtsApplications<T extends Application>(applications: T[]): T[] {
  const result: T[] = [];
  const byAtsJobId = new Map<string, { index: number; applications: T[] }>();
  for (const app of applications) {
    let atsJobId: string | null = null;
    try {
      if (app.atsProvider && app.atsJobId && parseAtsJobId(app.atsJobId).provider === app.atsProvider) atsJobId = app.atsJobId;
    } catch { /* invalid metadata is intentionally not deduplicated */ }
    if (!atsJobId || (app.source !== "linkedin" && app.source !== "greenhouse")) {
      result.push(app);
      continue;
    }
    const group = byAtsJobId.get(atsJobId);
    if (group === undefined) {
      byAtsJobId.set(atsJobId, { index: result.length, applications: [app] });
      result.push(app);
      continue;
    }
    group.applications.push(app);
    const existing = result[group.index];
    let representative = existing;
    if (getApplicationTimestampMillis(app) > getApplicationTimestampMillis(existing)) {
      representative = app;
    }
    const selection = selectCanonicalApplicationStatus(group.applications);
    result[group.index] = selection.kind === "resolved"
      ? { ...representative, status: selection.status, canonicalStatusConflict: false, canonicalStatusInherited: group.applications.length > 1 } as T
      : { ...representative, canonicalStatusConflict: true } as T;
  }
  return result;
}

/** Snapshot-only inventory; this helper never fetches or repairs identity. */
export function applicationsMissingCanonicalIdentity<T extends Application>(applications: T[]): T[] {
  return applications.filter((application) =>
    (application.source === "linkedin" || application.source === "greenhouse") &&
    (!application.atsJobId || !application.atsProvider)
  );
}

/**
 * Extracts a comparable timestamp in milliseconds from an application record.
 * Prioritizes `appliedAt`, falling back to `createdAt` or 0 if neither is set.
 */
export function getApplicationTimestampMillis(
  app: Application | { appliedAt?: any; createdAt?: any }
): number {
  const ts = app.appliedAt || app.createdAt;
  if (!ts) return 0;

  try {
    if (typeof (ts as Timestamp).toMillis === "function") {
      return (ts as Timestamp).toMillis();
    }
    if (typeof (ts as Timestamp).toDate === "function") {
      return (ts as Timestamp).toDate().getTime();
    }
    if (ts instanceof Date) {
      return ts.getTime();
    }
    if (typeof (ts as any).seconds === "number") {
      const nanos = typeof (ts as any).nanoseconds === "number" ? (ts as any).nanoseconds : 0;
      return (ts as any).seconds * 1000 + Math.floor(nanos / 1e6);
    }
    if (typeof ts === "number") {
      return ts;
    }
  } catch {
    return 0;
  }

  return 0;
}

/**
 * Dynamically extracts all unique company names from existing applications,
 * trimmed, non-empty, and sorted alphabetically (A-Z).
 * Never hardcodes company names.
 */
export function extractUniqueCompanies(applications: Application[]): string[] {
  const companySet = new Set<string>();

  for (const app of applications) {
    const raw = app.company;
    if (raw && typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        companySet.add(trimmed);
      }
    }
  }

  return Array.from(companySet).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

/**
 * Computes summary counts across ALL user applications.
 * Filters and search queries must NOT alter these overall counts.
 */
export function calculateSummaryCounts(applications: Application[]): SummaryCounts {
  let applied = 0;
  let interview = 0;
  let rejected = 0;
  let rejectedAfterInterview = 0;
  let offer = 0;

  for (const app of applications) {
    if ((app as Application & { canonicalStatusConflict?: boolean }).canonicalStatusConflict) continue;
    switch (app.status) {
      case "applied":
        applied++;
        break;
      case "interview":
        interview++;
        break;
      case "rejected":
        rejected++;
        break;
      case "rejected_after_interview":
        rejectedAfterInterview++;
        break;
      case "offer":
        offer++;
        break;
      default:
        break;
    }
  }

  return {
    total: applications.length,
    applied,
    interview,
    rejected,
    rejectedAfterInterview,
    offer,
  };
}

/**
 * Filters and sorts applications based on user criteria:
 * - Search query (company or job title, case-insensitive, whitespace ignored)
 * - Status filter (all, applied, interview, rejected, offer)
 * - Company filter (all, or specific company name)
 * - Sort order (newest, oldest, company_asc)
 */
export function filterAndSortApplications<T extends Application>(
  applications: T[],
  filterState: DashboardFilterState,
  referenceDate: Date = new Date(),
): T[] {
  const normalizedStatus = filterState.statusFilter;

  // 1. Filter applications
  const cohort = filterApplicationsForConversionAnalytics(applications, filterState, referenceDate);
  const filtered = normalizedStatus === "all" ? cohort : cohort.filter((app) => !("canonicalStatusConflict" in app && app.canonicalStatusConflict) && app.status === normalizedStatus);

  // 2. Sort applications
  return filtered.sort((a, b) => {
    if (filterState.sortBy === "newest") {
      const timeA = getApplicationTimestampMillis(a);
      const timeB = getApplicationTimestampMillis(b);
      if (timeB !== timeA) return timeB - timeA;
      return (a.company || "").localeCompare(b.company || "", undefined, { sensitivity: "base" });
    }

    if (filterState.sortBy === "oldest") {
      const timeA = getApplicationTimestampMillis(a);
      const timeB = getApplicationTimestampMillis(b);
      if (timeA !== timeB) return timeA - timeB;
      return (a.company || "").localeCompare(b.company || "", undefined, { sensitivity: "base" });
    }

    if (filterState.sortBy === "company_asc") {
      const compA = (a.company || "").trim();
      const compB = (b.company || "").trim();
      const compComparison = compA.localeCompare(compB, undefined, { sensitivity: "base" });
      if (compComparison !== 0) return compComparison;
      // Secondary sort: newest first
      const timeA = getApplicationTimestampMillis(a);
      const timeB = getApplicationTimestampMillis(b);
      return timeB - timeA;
    }

    return 0;
  });
}

/**
 * Sanitizes Firestore or auth errors into clear, friendly messages without
 * exposing raw Firebase internals, code paths, or error objects to end users.
 */
export function sanitizeDashboardErrorMessage(error: unknown): string {
  if (!error) {
    return "An unexpected error occurred while synchronizing your applications.";
  }

  const rawMsg =
    typeof error === "string"
      ? error
      : (error as any)?.message || String(error);

  const lower = rawMsg.toLowerCase();

  if (lower.includes("permission-denied") || lower.includes("insufficient permissions")) {
    return "You do not have permission to access these applications. Please ensure you are signed in to the correct account.";
  }

  if (lower.includes("unauthenticated") || lower.includes("auth/")) {
    return "Your session has expired or authentication failed. Please sign in again.";
  }

  if (lower.includes("network") || lower.includes("unavailable") || lower.includes("failed to fetch")) {
    return "Unable to connect to the server. Please check your internet connection and try again.";
  }

  if (lower.includes("quota") || lower.includes("resource-exhausted")) {
    return "Application service is temporarily experiencing high load. Please try again shortly.";
  }

  return "Unable to synchronize applications. Please try again.";
}
