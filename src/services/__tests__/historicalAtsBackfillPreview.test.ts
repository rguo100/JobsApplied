import assert from "node:assert/strict";
import { classifyHistoricalAtsRecords } from "../historicalAtsBackfillPreview";

const t: any = { seconds: 1 }; const id = "greenhouse:affirm:8040753003";
const app = (posting: string, extra: any = {}) => ({ documentId: `linkedin_${posting}`, source: "linkedin", externalJobId: posting, company: "Affirm", title: "Engineer", location: "Remote", url: `https://www.linkedin.com/jobs/view/${posting}/`, status: "applied", appliedAt: t, createdAt: t, updatedAt: t, ...extra });
const association = (posting: string) => ({ documentId: encodeURIComponent(id), data: { atsJobId: id, provider: "greenhouse" as const, boardToken: "affirm", jobId: "8040753003", canonicalUrl: "https://job-boards.greenhouse.io/affirm/jobs/8040753003", company: "Affirm", title: "Engineer", linkedInPostingIds: [posting], createdAt: t, updatedAt: t } });
let preview = classifyHistoricalAtsRecords([app("1", { atsJobId: id, atsProvider: "greenhouse" })], [association("1")]);
assert.equal(preview.items[0].classification, "VERIFIED");
preview = classifyHistoricalAtsRecords([app("2", { atsUrl: "https://job-boards.greenhouse.io/affirm/jobs/8040753003?gh_src=x" })], []);
assert.equal(preview.items[0].classification, "RECOVERABLE_FROM_ATS_URL");
preview = classifyHistoricalAtsRecords([app("3")], [association("3")]);
assert.equal(preview.items[0].classification, "RECOVERABLE_FROM_ASSOCIATION");
preview = classifyHistoricalAtsRecords([app("4", { atsJobId: id, atsProvider: "greenhouse", atsUrl: "https://job-boards.greenhouse.io/affirm/jobs/999" })], []);
assert.equal(preview.items[0].classification, "CONFLICT");
preview = classifyHistoricalAtsRecords([app("5")], []);
assert.equal(preview.items[0].classification, "UNRESOLVED");
assert.equal(Object.values(preview.counts).reduce((a, b) => a + b, 0), preview.totalApplications);
console.log("Historical ATS backfill preview tests passed.");
