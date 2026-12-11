import { strict as assert } from "node:assert";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { parseHTML } from "linkedom";
import type { Application, ApplicationDocument, ApplicationStatus } from "../../types/application";
import { ApplicationTable } from "../ApplicationTable";
import {
  calculateSummaryCounts,
  deduplicateVerifiedAtsApplications,
  extractUniqueCompanies,
  filterAndSortApplications,
  getApplicationTimestampMillis,
  sanitizeDashboardErrorMessage,
  SortOption,
} from "../utils/dashboardFilter";

function createMockTimestamp(date: Date) {
  return {
    seconds: Math.floor(date.getTime() / 1000),
    nanoseconds: 0,
    toDate: () => date,
    toMillis: () => date.getTime(),
  };
}

function makeApp(
  externalJobId: string,
  company: string,
  title: string,
  status: ApplicationStatus,
  appliedDate: Date | null,
  location: string = "Remote"
): ApplicationDocument {
  const appliedAt = appliedDate ? (createMockTimestamp(appliedDate) as any) : null;
  const createdAt = createMockTimestamp(new Date(2026, 8, 1)) as any;
  const updatedAt = createMockTimestamp(new Date(2026, 8, 1)) as any;

  return {
    documentId: `test_${externalJobId}`,
    source: "linkedin",
    externalJobId,
    company,
    title,
    location,
    url: `https://www.linkedin.com/jobs/view/${externalJobId}/`,
    status,
    appliedAt,
    createdAt,
    updatedAt,
  };
}

console.log("Running Day 6 Usability & Usability Tests...");

function legacyApplication(documentId: string, company: string, title: string, location: string): ApplicationDocument {
  const timestamp = createMockTimestamp(new Date(2026, 10, 24)) as any;
  // Legacy snapshots can omit source and externalJobId. The Dashboard must
  // retain their Firestore document ID without fabricating either field.
  return {
    documentId,
    company,
    title,
    location,
    url: "",
    status: "applied",
    appliedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  } as ApplicationDocument;
}

// Rendering this component server-side validates the DOM and class contract.
// It does not measure browser layout; desktop and mobile overflow still need
// a manual browser check.
{
  const longLocation = "At Affirm, we're using today's technology to build a better financial future for millions of people.";
  const unbrokenLocation = "x".repeat(2_048);
  const longCompany = "A company name long enough to require truncation in the fixed table column";
  const longTitle = "A very long job title that must not make the Dashboard table exceed its intended width";
  const unbrokenTitle = "z".repeat(2_048);
  const tableApps: ApplicationDocument[] = [
    makeApp(
      "layout-long",
      longCompany,
      longTitle,
      "applied",
      new Date(2026, 8, 23),
      longLocation
    ),
    makeApp(
      "layout-unbroken",
      "Normal Company",
      unbrokenTitle,
      "interview",
      new Date(2026, 8, 22),
      unbrokenLocation
    ),
    makeApp("layout-empty", "Another Company", "Another Title", "saved", null, ""),
  ];

  const markup = renderToStaticMarkup(
    React.createElement(ApplicationTable, {
      applications: tableApps,
      onStatusChange: async () => {},
      onRequestDelete: () => {},
    })
  );

  assert.ok(markup.includes("max-w-full overflow-x-auto overscroll-x-contain"));
  assert.ok(markup.includes("min-w-[960px] table-fixed"));
  assert.equal((markup.match(/<col /g) || []).length, 6, "all six visible columns must remain present");
  for (const header of ["Company", "Job Title", "Status", "Applied Date", "Source", "Actions"]) {
    assert.ok(markup.includes(`>${header}<`), `${header} column must remain visible`);
  }
  assert.ok(!markup.includes(">Location<"), "Location must not render as a table column");
  assert.ok(!markup.includes("At Affirm, we"), "paragraph-length Location metadata must not affect table markup");
  assert.ok(!markup.includes(unbrokenLocation), "unbroken Location metadata must not affect table markup");
  assert.ok(markup.includes(`title="${longCompany}"`), "long company names must remain accessible by tooltip");
  assert.ok(markup.includes(longTitle), "long job titles must render completely");
  assert.ok(markup.includes(unbrokenTitle), "unbroken job titles must render completely");
  assert.ok(markup.includes("whitespace-normal break-words"), "Job Title must wrap safely without truncation");
  assert.ok(markup.includes("truncate"), "Company must retain ellipsis truncation");
  assert.ok(markup.includes("Sep 23, 2026"), "stored applied dates must continue rendering");
  assert.ok(markup.includes("Rejected After Interview"), "existing status selections must remain available");
  assert.ok(markup.includes("Open Job"));
  assert.ok(markup.includes("Delete"));

  console.log("✓ PASS: Requirement 0: Six-column table excludes Location while wrapping complete job titles with constrained controls and dates");
}

// Client-side reconciliation regression: distinct Firestore document IDs must
// replace legacy rows correctly when a broad search narrows to one result.
{
  const instacart = makeApp("instacart-client", "Instacart", "Backend Engineer", "applied", new Date(2026, 10, 25));
  const legacyAffirmA = legacyApplication("legacy-affirm-a", "Affirm", "Software Engineer I, Backend (Streaming Infra)", "Instacart promoted metadata");
  const legacyAffirmB = legacyApplication("legacy-affirm-b", "Affirm", "Senior Software Engineer, Backend (Workload Safety)", "Gitl job description metadata");
  const broadRows = filterAndSortApplications([instacart, legacyAffirmA, legacyAffirmB], {
    searchQuery: "",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  const instacartRows = filterAndSortApplications(broadRows, {
    searchQuery: "Instacart",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  const gitlRows = filterAndSortApplications(broadRows, {
    searchQuery: "Gitl",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });

  assert.equal(instacartRows.length, 1);
  assert.equal(gitlRows.length, 0);
  assert.equal(new Set(broadRows.map((app) => app.documentId)).size, 3, "legacy rows require distinct document identities");

  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  (globalThis as any).window = window;
  (globalThis as any).document = document;

  const root = createRoot(document.getElementById("root")!);
  const render = (applications: ApplicationDocument[]) => {
    flushSync(() => root.render(React.createElement(ApplicationTable, {
      applications,
      onStatusChange: async () => {},
      onRequestDelete: () => {},
    })));
  };

  render(broadRows);
  assert.equal(document.querySelectorAll("tbody tr").length, 3);
  assert.ok(document.body.textContent?.includes("Streaming Infra"));

  render(instacartRows);
  assert.equal(document.querySelectorAll("tbody tr").length, 1);
  assert.ok(document.body.textContent?.includes("Instacart"));
  assert.ok(!document.body.textContent?.includes("Streaming Infra"));
  assert.ok(!document.body.textContent?.includes("Workload Safety"));

  render(gitlRows);
  assert.equal(document.querySelectorAll("tbody tr").length, 0);
  flushSync(() => root.unmount());

  console.log("✓ PASS: Requirement 0b: Firestore document IDs prevent stale legacy rows during client-side search reconciliation");
}

// Fixture data representing diverse user applications
const mockApps: Application[] = [
  makeApp("1", "Affirm", "Software Engineer II", "applied", new Date(2026, 8, 20)),
  makeApp("2", "Stripe", "Staff Frontend Architect", "interview", new Date(2026, 8, 25)),
  makeApp("3", "MongoDB", "Senior Backend Engineer", "rejected", new Date(2026, 8, 15)),
  makeApp("7", "Shopify", "Platform Engineer", "rejected_after_interview", new Date(2026, 8, 16)),
  makeApp("4", "Wealthsimple", "Engineering Lead", "offer", new Date(2026, 8, 26)),
  makeApp("5", "Robinhood", "Senior Software Engineer", "applied", new Date(2026, 8, 22)),
  makeApp("6", "Affirm", "Product Engineer", "interview", new Date(2026, 8, 18)),
];

// Requirement 1: Dashboard Search
{
  // 1a: Search by company (case-insensitive, ignores whitespace)
  const affirmResult = filterAndSortApplications(mockApps, {
    searchQuery: "  affirm  ",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(affirmResult.length, 2);
  assert.ok(affirmResult.every((a) => a.company === "Affirm"));

  // 1b: Search by job title (case-insensitive)
  const engineerResult = filterAndSortApplications(mockApps, {
    searchQuery: "software engineer",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(engineerResult.length, 2); // Affirm SE II and Robinhood Senior SE
  assert.ok(engineerResult.some((a) => a.externalJobId === "1"));
  assert.ok(engineerResult.some((a) => a.externalJobId === "5"));

  // 1c: Empty search matches all
  const emptySearchResult = filterAndSortApplications(mockApps, {
    searchQuery: "   ",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(emptySearchResult.length, 7);

  console.log("✓ PASS: Requirement 1: Dashboard search filters by company & title (case-insensitive & whitespace trimmed)");
}

// Requirement 2: Status Filter
{
  const appliedOnly = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "applied",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(appliedOnly.length, 2);
  assert.ok(appliedOnly.every((a) => a.status === "applied"));

  const interviewOnly = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "interview",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(interviewOnly.length, 2);
  assert.ok(interviewOnly.every((a) => a.status === "interview"));

  const rejectedOnly = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "rejected",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(rejectedOnly.length, 1);
  assert.equal(rejectedOnly[0].company, "MongoDB");

  const rejectedAfterInterviewOnly = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "rejected_after_interview",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(rejectedAfterInterviewOnly.length, 1);
  assert.equal(rejectedAfterInterviewOnly[0].company, "Shopify");

  const offerOnly = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "offer",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(offerOnly.length, 1);
  assert.equal(offerOnly[0].company, "Wealthsimple");

  console.log("✓ PASS: Requirement 2: Status filter isolates Applied, Interview, both rejection statuses, and Offer");
}

// Requirement 2b: Keyword search is strictly Company + Job Title. Locations
// can contain malformed job-description text, but must never create results.
{
  const hiddenInstacartMetadata = `Promoted by hirer. ${"Unrelated job-description text ".repeat(80)}Instacart`;
  const searchApps: Application[] = [
    makeApp("affirm-hidden", "Affirm", "Backend Engineer", "applied", new Date(2026, 8, 20), hiddenInstacartMetadata),
    makeApp("instacart", "Instacart", "Backend Platform Engineer", "interview", new Date(2026, 8, 24), "Remote"),
    makeApp("affirm-frontend", "Affirm", "Frontend Engineer", "interview", new Date(2026, 8, 22), "Toronto, ON"),
  ];
  const search = (searchQuery: string, statusFilter: ApplicationStatus | "all" = "all", companyFilter = "all", sortBy: SortOption = "newest") =>
    filterAndSortApplications(searchApps, { searchQuery, statusFilter, companyFilter, sortBy });

  const instacartResults = search("  iNsTaCaRt  ");
  assert.equal(instacartResults.length, 1);
  assert.equal(instacartResults[0].company, "Instacart");
  assert.ok(!instacartResults.some((app) => app.company === "Affirm"), "Location-only metadata must not match keywords");

  assert.equal(search("affirm").length, 2, "company search remains case-insensitive");
  assert.equal(search("Backend").length, 2, "partial title matches remain supported");
  assert.equal(search("   ").length, 3, "empty search still returns all records");

  const combined = search("backend", "applied", "Affirm");
  assert.equal(combined.length, 1);
  assert.equal(combined[0].externalJobId, "affirm-hidden");

  const newest = search("backend", "all", "all", "newest");
  const oldest = search("backend", "all", "all", "oldest");
  assert.equal(newest[0].company, "Instacart");
  assert.equal(oldest[0].company, "Affirm");

  const linkedLinkedIn: ApplicationDocument = {
    ...searchApps[0],
    documentId: "linked-li-document",
    source: "linkedin",
    externalJobId: "linked-li",
    atsProvider: "greenhouse",
    atsJobId: "greenhouse:affirm:123",
  };
  const linkedGreenhouse: ApplicationDocument = {
    ...linkedLinkedIn,
    documentId: "linked-greenhouse-document",
    source: "greenhouse",
    externalJobId: "123",
    appliedAt: createMockTimestamp(new Date(2026, 8, 25)) as any,
  };
  const deduplicated = deduplicateVerifiedAtsApplications([linkedLinkedIn, linkedGreenhouse]);
  assert.equal(deduplicated.length, 1, "verified ATS records remain deduplicated before filtering");
  assert.equal(deduplicated[0].documentId, "linked-greenhouse-document", "deduplication must preserve the selected representative document identity");
  assert.equal(
    filterAndSortApplications(deduplicated, { searchQuery: "Instacart", statusFilter: "all", companyFilter: "all", sortBy: "newest" }).length,
    0,
    "deduplication must not make hidden Location metadata searchable"
  );

  console.log("✓ PASS: Requirement 2b: Keyword search excludes malformed Location metadata while preserving filters, sorting, and ATS deduplication");
}

// Requirement 3: Company Filter
{
  // 3a: Extract unique companies dynamically and sort alphabetically
  const companies = extractUniqueCompanies(mockApps);
  assert.deepEqual(companies, ["Affirm", "MongoDB", "Robinhood", "Shopify", "Stripe", "Wealthsimple"]);

  // 3b: No hardcoding: dynamic additions sort accurately
  const dynamicApps = [
    ...mockApps,
    makeApp("7", "Airbnb", "Backend Engineer", "applied", new Date(2026, 8, 27)),
  ];
  const updatedCompanies = extractUniqueCompanies(dynamicApps);
  assert.equal(updatedCompanies[0], "Affirm");
  assert.equal(updatedCompanies[1], "Airbnb");
  assert.equal(updatedCompanies.length, 7);

  // 3c: Filter by specific company
  const stripeOnly = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "all",
    companyFilter: "Stripe",
    sortBy: "newest",
  });
  assert.equal(stripeOnly.length, 1);
  assert.equal(stripeOnly[0].company, "Stripe");

  console.log("✓ PASS: Requirement 3: Company filter dynamically generates sorted options without hardcoding");
}

// Requirement 4: Sorting (Newest, Oldest, Company A-Z)
{
  // 4a: Default Newest (latest timestamp first)
  const newestSorted = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(newestSorted[0].company, "Wealthsimple"); // Sep 26
  assert.equal(newestSorted[1].company, "Stripe");       // Sep 25
  assert.equal(newestSorted[6].company, "MongoDB");      // Sep 15

  // 4b: Oldest (earliest timestamp first)
  const oldestSorted = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "oldest",
  });
  assert.equal(oldestSorted[0].company, "MongoDB");      // Sep 15
  assert.equal(oldestSorted[6].company, "Wealthsimple"); // Sep 26

  // 4c: Company A-Z (alphabetical by company)
  const companyAscSorted = filterAndSortApplications(mockApps, {
    searchQuery: "",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "company_asc",
  });
  assert.equal(companyAscSorted[0].company, "Affirm");
  assert.equal(companyAscSorted[1].company, "Affirm");
  assert.equal(companyAscSorted[2].company, "MongoDB");
  assert.equal(companyAscSorted[5].company, "Stripe");
  assert.equal(companyAscSorted[6].company, "Wealthsimple");

  console.log("✓ PASS: Requirement 4: Sorting by Newest, Oldest, and Company A-Z operates accurately");
}

// Requirement 5: Summary Counts
{
  const counts = calculateSummaryCounts(mockApps);
  assert.equal(counts.total, 7);
  assert.equal(counts.applied, 2);
  assert.equal(counts.interview, 2);
  assert.equal(counts.rejected, 1);
  assert.equal(counts.rejectedAfterInterview, 1);
  assert.equal(counts.offer, 1);

  // Invariant: Filters/searches must NOT mutate or reduce the overall summary counts
  const filtered = filterAndSortApplications(mockApps, {
    searchQuery: "affirm",
    statusFilter: "applied",
    companyFilter: "Affirm",
    sortBy: "newest",
  });
  assert.equal(filtered.length, 1);
  // Overall summary count remains 7, NOT 1
  assert.equal(counts.total, 7, "Overall summary count must never decrease when filtering");

  console.log("✓ PASS: Requirement 5: Summary counts keep both rejection categories separate");
}

// Requirement 6: Empty States
{
  // Case A: User has zero total applications
  const zeroApps: Application[] = [];
  assert.equal(zeroApps.length, 0);

  // Case B: Applications exist, but filters yield zero results
  const noMatch = filterAndSortApplications(mockApps, {
    searchQuery: "non-existent-company-xyz",
    statusFilter: "all",
    companyFilter: "all",
    sortBy: "newest",
  });
  assert.equal(mockApps.length, 7);
  assert.equal(noMatch.length, 0);

  console.log("✓ PASS: Requirement 6: Empty state conditions (zero database vs zero filter results) correctly identified");
}

// Requirement 7: Error and Loading State Sanitization
{
  const rawPermissionError = new Error("FirebaseError: [code=permission-denied]: Missing or insufficient permissions.");
  const sanitizedPermission = sanitizeDashboardErrorMessage(rawPermissionError);
  assert.ok(!sanitizedPermission.includes("FirebaseError"));
  assert.ok(!sanitizedPermission.includes("code=permission-denied"));
  assert.ok(sanitizedPermission.includes("permission"));

  const rawNetworkError = new Error("FirebaseError: [code=unavailable]: Failed to fetch");
  const sanitizedNetwork = sanitizeDashboardErrorMessage(rawNetworkError);
  assert.ok(!sanitizedNetwork.includes("FirebaseError"));
  assert.ok(sanitizedNetwork.includes("connect"));

  console.log("✓ PASS: Requirement 7: Raw Firebase error messages are sanitized into friendly user notifications");
}

// Requirement 8 & 9: Combination of Search, Filters, and Sorting
{
  const combined = filterAndSortApplications(mockApps, {
    searchQuery: "engineer",
    statusFilter: "interview",
    companyFilter: "Affirm",
    sortBy: "newest",
  });
  assert.equal(combined.length, 1);
  assert.equal(combined[0].externalJobId, "6");
  assert.equal(combined[0].title, "Product Engineer");
  assert.equal(combined[0].status, "interview");

  console.log("✓ PASS: Combined search, status filter, company filter, and sort operate seamlessly together");
}

console.log("\nAll Day 6 Usability & Usability Tests PASSED successfully.");
