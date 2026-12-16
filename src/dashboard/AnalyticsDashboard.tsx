import React, { useMemo, useState } from "react";
import type { Application, ApplicationStatus } from "../types/application";
import { FilterBar } from "./FilterBar";
import {
  ApplicationDateFilter,
  filterApplicationsForConversionAnalytics,
  extractUniqueCompanies,
} from "./utils/dashboardFilter";
import {
  calculateApplicationConversionAnalytics,
  formatConversionPercentage,
} from "./utils/conversionAnalytics";
import {
  aggregateCompanyPerformance,
  buildApplicationCohortPeriods,
  calculateApplicationAging,
  calculateDurationStatistics,
  formatAnalyticsDays,
  sortCompanyPerformance,
  type AnalyticsGranularity,
  type CompanyPerformance,
  type CompanySortKey,
  type DurationStatistics,
} from "./utils/analyticsMetrics";

interface AnalyticsDashboardProps {
  applications: Application[];
}

const granularityOptions: Array<{ value: AnalyticsGranularity; label: string }> = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
];

function MetricCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return <article className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs">
    <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">{label}</p>
    <p className="mt-2 text-2xl font-bold text-gray-900">{value}</p>
    <p className="mt-1 text-xs text-gray-500">{detail}</p>
  </article>;
}

function Distribution({ stats }: { stats: DurationStatistics }) {
  const max = Math.max(1, ...stats.distribution.map((band) => band.count));
  return <div className="mt-3 space-y-2">
    {stats.distribution.map((band) => <div key={band.label} className="grid grid-cols-[5.5rem_minmax(3rem,1fr)_2rem] items-center gap-2">
      <span className="text-[11px] text-gray-500">{band.label}</span>
      <div className="h-2 overflow-hidden rounded-full bg-gray-100"><div className="h-full rounded-full bg-violet-500" style={{ width: `${band.count / max * 100}%` }} /></div>
      <span className="text-right text-xs tabular-nums text-gray-700">{band.count}</span>
    </div>)}
  </div>;
}

function ActivityChart({ periods }: { periods: ReturnType<typeof buildApplicationCohortPeriods> }) {
  const max = Math.max(1, ...periods.map((period) => period.submitted));
  if (!periods.length) return <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">No dated submitted applications in this range.</p>;
  return <div className="overflow-x-auto pb-2">
    <div className="flex h-52 min-w-max items-end gap-2 border-b border-gray-200 px-2">
      {periods.map((period) => <div key={period.key} title={`${period.label}: ${period.submitted} submitted`} className="flex h-full w-9 flex-col items-center justify-end gap-1">
        <span className="text-[10px] tabular-nums text-gray-500">{period.submitted}</span>
        <div className="w-5 rounded-t bg-violet-500" style={{ height: `${period.submitted === 0 ? 0 : Math.max(2, period.submitted / max * 100)}%` }} />
        <span className="w-12 -rotate-45 origin-top-right truncate text-[9px] text-gray-500">{period.label}</span>
      </div>)}
    </div>
  </div>;
}

function InterviewTrendChart({ periods }: { periods: ReturnType<typeof buildApplicationCohortPeriods> }) {
  if (!periods.length) return <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">No dated submitted applications in this range.</p>;
  const width = Math.max(640, periods.length * 54 + 48);
  const height = 210;
  const plotTop = 18;
  const plotBottom = 150;
  const plotHeight = plotBottom - plotTop;
  const x = (index: number) => periods.length === 1 ? width / 2 : 36 + index * (width - 72) / (periods.length - 1);
  const y = (rate: number) => plotBottom - rate / 100 * plotHeight;
  let previousWasGap = true;
  const path = periods.map((period, index) => {
    if (period.interviewRate === null) { previousWasGap = true; return ""; }
    const command = previousWasGap ? "M" : "L";
    previousWasGap = false;
    return `${command}${x(index)},${y(period.interviewRate)}`;
  }).filter(Boolean).join(" ");
  return <>
    <div className="overflow-x-auto">
      <svg role="img" aria-label="Interview conversion rate by application cohort" viewBox={`0 0 ${width} ${height}`} className="h-56 min-w-[640px] w-full">
        {[0, 50, 100].map((rate) => <g key={rate}>
          <line x1="36" y1={y(rate)} x2={width - 36} y2={y(rate)} stroke="#e5e7eb" strokeDasharray="3 4" />
          <text x="4" y={y(rate) + 4} fontSize="10" fill="#6b7280">{rate}%</text>
        </g>)}
        {path && <path d={path} fill="none" stroke="#7c3aed" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />}
        {periods.map((period, index) => period.interviewRate === null ? null : <g key={period.key}>
          <circle cx={x(index)} cy={y(period.interviewRate)} r="4" fill="#7c3aed" />
          <text x={x(index)} y={height - 8} textAnchor="middle" fontSize="9" fill="#6b7280">{period.label}</text>
        </g>)}
      </svg>
    </div>
    <div className="mt-2 max-h-36 overflow-auto rounded-lg border border-gray-100">
      <table className="w-full text-left text-xs"><thead className="sticky top-0 bg-gray-50 text-gray-500"><tr><th className="p-2">Application cohort</th><th className="p-2">Reached interview / submitted</th><th className="p-2">Rate</th></tr></thead>
        <tbody>{periods.map((period) => <tr key={period.key} className="border-t border-gray-100"><td className="p-2">{period.label}</td><td className="p-2 tabular-nums">{period.interviewed} / {period.submitted}</td><td className="p-2">{formatConversionPercentage(period.interviewRate)}</td></tr>)}</tbody>
      </table>
    </div>
  </>;
}

function CompanyPerformanceTable({ rows, onSelectCompany }: { rows: CompanyPerformance[]; onSelectCompany: (company: string) => void }) {
  const [sortKey, setSortKey] = useState<CompanySortKey>("submitted");
  const [direction, setDirection] = useState<"asc" | "desc">("desc");
  const sorted = useMemo(() => sortCompanyPerformance(rows, sortKey, direction), [rows, sortKey, direction]);
  const columns: Array<{ label: string; key: CompanySortKey }> = [
    { label: "Company", key: "company" },
    { label: "Submitted", key: "submitted" },
    { label: "Reached Interview", key: "interviewed" },
    { label: "Interview Rate", key: "interviewRate" },
    { label: "Rejected", key: "rejected" },
    { label: "Pending", key: "pending" },
    { label: "Avg Response", key: "averageResponseDays" },
    { label: "Avg to Rejection", key: "averageRejectionDays" },
  ];
  const requestSort = (key: CompanySortKey) => {
    if (sortKey === key) setDirection((current) => current === "asc" ? "desc" : "asc");
    else { setSortKey(key); setDirection(key === "company" ? "asc" : "desc"); }
  };
  return <div className="overflow-x-auto">
    <table className="min-w-[1040px] w-full text-left text-xs">
      <thead className="border-b border-gray-200 text-gray-500"><tr>{columns.map((column) => <th key={column.key} className="p-2"><button type="button" onClick={() => requestSort(column.key)} className="font-semibold hover:text-violet-700">{column.label}{sortKey === column.key ? (direction === "asc" ? " ↑" : " ↓") : ""}</button></th>)}</tr></thead>
      <tbody>{sorted.map((row) => <tr key={row.company} className="border-b border-gray-100 text-gray-700">
        <td className="p-2"><button type="button" onClick={() => onSelectCompany(row.company)} className="font-semibold text-violet-700 hover:underline">{row.company}</button></td>
        <td className="p-2 tabular-nums">{row.submitted}</td><td className="p-2 tabular-nums">{row.interviewed}</td><td className="p-2">{formatConversionPercentage(row.interviewRate)}</td>
        <td className="p-2 tabular-nums">{row.rejected}</td><td className="p-2 tabular-nums">{row.pending}</td>
        <td className="p-2">{formatAnalyticsDays(row.response.averageDays)} <span className="text-gray-400">(n={row.response.sampleCount})</span></td>
        <td className="p-2">{formatAnalyticsDays(row.rejection.averageDays)} <span className="text-gray-400">(n={row.rejection.sampleCount})</span></td>
      </tr>)}</tbody>
    </table>
    {!rows.length && <p className="p-4 text-sm text-gray-500">No company results match these filters.</p>}
  </div>;
}

export const AnalyticsDashboard: React.FC<AnalyticsDashboardProps> = ({ applications }) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [companyFilter, setCompanyFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState<ApplicationDateFilter>({ preset: "all_time", from: "", to: "" });
  const [granularity, setGranularity] = useState<AnalyticsGranularity>("weekly");
  const companies = useMemo(() => extractUniqueCompanies(applications), [applications]);
  const filteredApplications = useMemo(() => filterApplicationsForConversionAnalytics(applications, {
    searchQuery,
    companyFilter,
    dateFilter,
  }), [applications, searchQuery, companyFilter, dateFilter]);
  const conversion = useMemo(() => calculateApplicationConversionAnalytics(filteredApplications), [filteredApplications]);
  const response = useMemo(() => calculateDurationStatistics(filteredApplications, "firstResponseAt"), [filteredApplications]);
  const rejection = useMemo(() => calculateDurationStatistics(filteredApplications, "rejectedAt"), [filteredApplications]);
  const aging = useMemo(() => calculateApplicationAging(filteredApplications), [filteredApplications]);
  const periods = useMemo(() => buildApplicationCohortPeriods(filteredApplications, granularity, dateFilter), [filteredApplications, granularity, dateFilter]);
  const companiesPerformance = useMemo(() => aggregateCompanyPerformance(filteredApplications), [filteredApplications]);
  const handleClearFilters = () => {
    setSearchQuery("");
    setCompanyFilter("all");
    setDateFilter({ preset: "all_time", from: "", to: "" });
  };
  const noStatus: ApplicationStatus | "all" = "all";

  return <div className="space-y-6">
    <div>
      <h1 className="text-2xl font-bold text-gray-900">Analytics</h1>
      <p className="mt-1 text-sm text-gray-500">Application cohorts and response timing from your existing records.</p>
    </div>

    <FilterBar
      searchQuery={searchQuery} onSearchChange={setSearchQuery}
      statusFilter={noStatus} onStatusChange={() => {}}
      companyFilter={companyFilter} onCompanyChange={setCompanyFilter}
      dateFilter={dateFilter} onDateFilterChange={setDateFilter}
      sortBy="newest" onSortChange={() => {}}
      companies={companies} totalCount={applications.length} filteredCount={filteredApplications.length}
      onClearFilters={handleClearFilters} showStatusFilter={false} showSort={false}
    />

    <section aria-labelledby="analytics-summary-heading">
      <h2 id="analytics-summary-heading" className="mb-3 text-sm font-semibold text-gray-700">Summary</h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Total Submitted Applications" value={String(conversion.submitted)} detail="In the selected application cohort" />
        <MetricCard label="Interview Conversion Rate" value={formatConversionPercentage(conversion.interviewConversionRate)} detail={`${conversion.reachedInterview} / ${conversion.submitted} reached interview`} />
        <MetricCard label="Average Response Time" value={formatAnalyticsDays(response.averageDays)} detail={`${response.sampleCount} valid recorded responses`} />
        <MetricCard label="Average Time to Rejection" value={formatAnalyticsDays(rejection.averageDays)} detail={`${rejection.sampleCount} valid recorded rejections`} />
      </div>
    </section>

    <section className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs sm:p-5">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div><h2 className="text-sm font-semibold text-gray-900">Application Activity</h2><p className="mt-1 text-xs text-gray-500">Submitted application counts by appliedAt cohort.</p></div>
        <GranularitySelect value={granularity} onChange={setGranularity} />
      </div>
      <ActivityChart periods={periods} />
    </section>

    <section className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs sm:p-5">
      <div className="mb-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div><h2 className="text-sm font-semibold text-gray-900">Interview Conversion Trend</h2><p className="mt-1 text-xs text-gray-500">Grouped by appliedAt, not interview event date. Interview, Rejected After Interview, Offer, and reliable recorded interviewAt evidence count as reached interview; ordinary Rejected does not. Recent cohorts may still be awaiting responses.</p></div>
        <GranularitySelect value={granularity} onChange={setGranularity} />
      </div>
      <InterviewTrendChart periods={periods} />
    </section>

    <section className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs sm:p-5">
      <div className="mb-4"><h2 className="text-sm font-semibold text-gray-900">Company Performance</h2><p className="mt-1 text-xs text-gray-500">Timing averages show valid sample counts. Select a company name to filter analytics.</p></div>
      <CompanyPerformanceTable rows={companiesPerformance} onSelectCompany={setCompanyFilter} />
    </section>

    <section className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs sm:p-5">
      <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between"><div><h2 className="text-sm font-semibold text-gray-900">Application Aging</h2><p className="mt-1 text-xs text-gray-500">Applications still in Applied status, grouped by local calendar days since application.</p></div><div className="text-xs text-gray-600">Pending: <strong>{aging.totalPending}</strong> · Older than 30 days: <strong>{aging.olderThan30Days}</strong></div></div>
      <div className="space-y-3">{aging.buckets.map((bucket) => <div key={bucket.label} className="grid grid-cols-[5.5rem_minmax(4rem,1fr)_2rem] items-center gap-3"><span className="text-xs text-gray-600">{bucket.label}</span><div className="h-2.5 overflow-hidden rounded-full bg-gray-100"><div className="h-full rounded-full bg-amber-500" style={{ width: `${aging.totalPending ? bucket.count / aging.totalPending * 100 : 0}%` }} /></div><span className="text-right text-xs tabular-nums text-gray-800">{bucket.count}</span></div>)}</div>
    </section>

    <section className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <TimingSection title="Average Response Time" subtitle="firstResponseAt − appliedAt" stats={response} />
      <TimingSection title="Time to Rejection" subtitle="rejectedAt − appliedAt" stats={rejection} />
      <p className="text-xs leading-relaxed text-gray-500 xl:col-span-2">Response and rejection dates record when the corresponding status transition was saved in AppliedYet; they may differ from when the employer sent a message. Historical applications without reliable event timestamps are excluded.</p>
    </section>
  </div>;
};

function GranularitySelect({ value, onChange }: { value: AnalyticsGranularity; onChange: (value: AnalyticsGranularity) => void }) {
  return <label className="flex items-center gap-2 text-xs text-gray-500">Group by
    <select value={value} onChange={(event) => onChange(event.target.value as AnalyticsGranularity)} className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 focus:outline-hidden focus:ring-2 focus:ring-violet-500">
      {granularityOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>;
}

function TimingSection({ title, subtitle, stats }: { title: string; subtitle: string; stats: DurationStatistics }) {
  return <article className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs sm:p-5">
    <div><h2 className="text-sm font-semibold text-gray-900">{title}</h2><p className="mt-1 text-xs text-gray-500">{subtitle}</p></div>
    <div className="mt-4 grid grid-cols-3 gap-2">
      <div><p className="text-[10px] uppercase tracking-wide text-gray-400">Average</p><p className="mt-1 text-sm font-semibold text-gray-800">{formatAnalyticsDays(stats.averageDays)}</p></div>
      <div><p className="text-[10px] uppercase tracking-wide text-gray-400">Median</p><p className="mt-1 text-sm font-semibold text-gray-800">{formatAnalyticsDays(stats.medianDays)}</p></div>
      <div><p className="text-[10px] uppercase tracking-wide text-gray-400">Valid samples</p><p className="mt-1 text-sm font-semibold text-gray-800">{stats.sampleCount}</p></div>
    </div>
    <Distribution stats={stats} />
  </article>;
}
