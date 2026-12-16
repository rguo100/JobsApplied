import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApplicationDocument } from "../../types/application";
import { FilterBar } from "../FilterBar";
import {
  getApplicationDateRange,
  getAppliedAtTimestampMillis,
  matchesApplicationDateFilter,
  filterAndSortApplications,
  deduplicateVerifiedAtsApplications,
  type ApplicationDateFilter,
} from "../utils/dashboardFilter";

const localDate = (year: number, month: number, day: number, hour = 12, minute = 0) => new Date(year, month - 1, day, hour, minute);
const localStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const at = (date: Date) => ({ seconds: Math.floor(date.getTime() / 1000), nanoseconds: (date.getTime() % 1000) * 1_000_000 });
const filter = (preset: ApplicationDateFilter["preset"], from = "", to = ""): ApplicationDateFilter => ({ preset, from, to });
const reference = localDate(2026, 3, 10, 15); // Tuesday, after the North American spring DST transition.

assert.deepEqual(getApplicationDateRange(filter("all_time"), reference), {});
assert.deepEqual(getApplicationDateRange(filter("today"), reference), { startInclusiveMs: localStart(reference), endExclusiveMs: localStart(localDate(2026, 3, 11)) });
assert.deepEqual(getApplicationDateRange(filter("yesterday"), reference), { startInclusiveMs: localStart(localDate(2026, 3, 9)), endExclusiveMs: localStart(reference) });
assert.deepEqual(getApplicationDateRange(filter("this_week"), reference), { startInclusiveMs: localStart(localDate(2026, 3, 9)), endExclusiveMs: localStart(localDate(2026, 3, 16)) });
assert.deepEqual(getApplicationDateRange(filter("last_week"), reference), { startInclusiveMs: localStart(localDate(2026, 3, 2)), endExclusiveMs: localStart(localDate(2026, 3, 9)) });
assert.deepEqual(getApplicationDateRange(filter("last_7_days"), reference), { startInclusiveMs: localStart(localDate(2026, 3, 4)), endExclusiveMs: localStart(localDate(2026, 3, 11)) });
assert.deepEqual(getApplicationDateRange(filter("last_30_days"), reference), { startInclusiveMs: localStart(localDate(2026, 2, 9)), endExclusiveMs: localStart(localDate(2026, 3, 11)) });
assert.deepEqual(getApplicationDateRange(filter("this_month"), reference), { startInclusiveMs: localStart(localDate(2026, 3, 1)), endExclusiveMs: localStart(localDate(2026, 4, 1)) });
assert.deepEqual(getApplicationDateRange(filter("last_month"), reference), { startInclusiveMs: localStart(localDate(2026, 2, 1)), endExclusiveMs: localStart(localDate(2026, 3, 1)) });
assert.deepEqual(getApplicationDateRange(filter("last_month"), localDate(2026, 1, 1)), { startInclusiveMs: localStart(localDate(2025, 12, 1)), endExclusiveMs: localStart(localDate(2026, 1, 1)) }, "month range crosses the year boundary");

const custom = getApplicationDateRange(filter("custom", "2026-03-09", "2026-03-10"), reference);
assert.deepEqual(custom, { startInclusiveMs: localStart(localDate(2026, 3, 9)), endExclusiveMs: localStart(localDate(2026, 3, 11)) });
assert.equal(getApplicationDateRange(filter("custom", "2026-03-10", "2026-03-09"), reference).error, "From date must be on or before To date.");
assert.equal(getApplicationDateRange(filter("custom", "2026-02-30", ""), reference).error, "Enter a valid From date.");
assert.deepEqual(getApplicationDateRange(filter("custom", "2026-03-09", ""), reference), { startInclusiveMs: localStart(localDate(2026, 3, 9)) });
assert.deepEqual(getApplicationDateRange(filter("custom", "", "2026-03-09"), reference), { endExclusiveMs: localStart(localDate(2026, 3, 10)) });

const springRange = getApplicationDateRange(filter("custom", "2026-03-08", "2026-03-08"), reference);
assert.equal(new Date(springRange.startInclusiveMs!).getDate(), 8);
assert.equal(new Date(springRange.endExclusiveMs!).getDate(), 9, "custom range ends at next local midnight across DST");
assert.equal(new Date(springRange.startInclusiveMs!).getHours(), 0);
assert.equal(new Date(springRange.endExclusiveMs!).getHours(), 0);

assert.equal(getAppliedAtTimestampMillis(new Date(NaN)), null);
assert.equal(getAppliedAtTimestampMillis("2026-03-10"), null);
assert.equal(getAppliedAtTimestampMillis({}), null);
assert.equal(getAppliedAtTimestampMillis(at(reference)), Math.floor(reference.getTime() / 1000) * 1000);
assert.equal(getAppliedAtTimestampMillis(reference), reference.getTime());

function app(id: string, company: string, title: string, appliedAt: unknown, status: ApplicationDocument["status"] = "applied"): ApplicationDocument {
  return {
    documentId: id, source: "linkedin", externalJobId: id, company, title, location: "Remote",
    url: `https://www.linkedin.com/jobs/view/${id}/`, status, appliedAt: appliedAt as ApplicationDocument["appliedAt"],
    createdAt: at(localDate(2020, 1, 1)) as any, updatedAt: at(localDate(2020, 1, 1)) as any,
  };
}
const records = [
  app("today", "Affirm", "Backend Engineer", at(localDate(2026, 3, 10, 0))),
  app("yesterday", "Affirm", "Platform Engineer", localDate(2026, 3, 9, 23, 59)),
  app("last-month", "Stripe", "Backend Engineer", localDate(2026, 2, 28)),
  app("missing", "Affirm", "Backend Engineer", null),
  app("invalid", "Affirm", "Backend Engineer", new Date(NaN)),
];
const idsFor = (dateFilter: ApplicationDateFilter) => filterAndSortApplications(records, { searchQuery: "", statusFilter: "all", companyFilter: "all", sortBy: "newest", dateFilter }, reference).map((item) => item.documentId);
assert.deepEqual(idsFor(filter("all_time")), ["today", "yesterday", "last-month", "missing", "invalid"], "All Time retains missing and invalid appliedAt records");
assert.deepEqual(idsFor(filter("today")), ["today"]);
assert.deepEqual(idsFor(filter("yesterday")), ["yesterday"]);
assert.deepEqual(idsFor(filter("custom", "2026-03-09", "2026-03-10")), ["today", "yesterday"], "both custom calendar dates are inclusive");
assert.deepEqual(idsFor(filter("custom", "2026-03-10", "")), ["today"]);
assert.deepEqual(idsFor(filter("custom", "", "2026-03-09")), ["yesterday", "last-month"]);
assert.deepEqual(idsFor(filter("custom", "2026-03-11", "2026-03-09")), [], "invalid custom ranges match no records");

const combined = filterAndSortApplications(records, { searchQuery: "backend", statusFilter: "applied", companyFilter: "Affirm", sortBy: "newest", dateFilter: filter("last_7_days") }, reference);
assert.deepEqual(combined.map((item) => item.documentId), ["today"], "search, status, company, and date filters use AND semantics");

const canonicalLinkedIn: ApplicationDocument = { ...app("li-old", "Acme", "Engineer", localDate(2026, 3, 9)), atsJobId: "greenhouse:acme:123", atsProvider: "greenhouse" };
const canonicalGreenhouse: ApplicationDocument = { ...app("gh-new", "Acme", "Engineer", localDate(2026, 3, 10)), source: "greenhouse", externalJobId: "123", atsJobId: "greenhouse:acme:123", atsProvider: "greenhouse" };
const deduplicated = deduplicateVerifiedAtsApplications([canonicalLinkedIn, canonicalGreenhouse]);
assert.equal(deduplicated.length, 1);
assert.equal(deduplicated[0].documentId, "gh-new", "existing canonical representative selection stays unchanged before date filtering");
assert.deepEqual(filterAndSortApplications(deduplicated, { searchQuery: "", statusFilter: "all", companyFilter: "all", sortBy: "newest", dateFilter: filter("today") }, reference).map((item) => item.documentId), ["gh-new"]);
assert.deepEqual(filterAndSortApplications(deduplicated, { searchQuery: "", statusFilter: "all", companyFilter: "all", sortBy: "newest", dateFilter: filter("yesterday") }, reference), [], "date filtering does not expose the hidden duplicate record");

const filterBar = renderToStaticMarkup(React.createElement(FilterBar, {
  searchQuery: "", onSearchChange: () => {}, statusFilter: "all", onStatusChange: () => {}, companyFilter: "all", onCompanyChange: () => {},
  dateFilter: filter("custom", "2026-03-12", "2026-03-10"), onDateFilterChange: () => {}, sortBy: "newest", onSortChange: () => {},
  companies: [], totalCount: 0, filteredCount: 0, onClearFilters: () => {},
}));
assert.ok(filterBar.includes("aria-label=\"Application Date\""));
assert.ok(filterBar.includes("aria-label=\"From\""));
assert.ok(filterBar.includes("aria-label=\"To\""));
assert.ok(filterBar.includes("From date must be on or before To date."));
assert.ok(filterBar.includes("All Time"));

console.log("Application date filter tests passed.");
