import assert from "node:assert/strict";
import { appendProbeResult, activeProbeRequest, HISTORICAL_ATS_PROBE_MAX_ITEMS, type HistoricalAtsProbeRun } from "../../background/historicalAtsBackfillProbe";
import { assessProbePage } from "../historicalAtsBackfillProbe";

const requested = { documentId: "linkedin_123", linkedInPostingId: "123" };
const job = { source: "linkedin" as const, externalJobId: "123", title: "Engineer", company: "Acme", location: "Remote", url: "https://www.linkedin.com/jobs/view/123/" };
const verified = { kind: "verified" as const, source: "NATIVE_APPLIED_COMPANY_SITE" as const, detection: { identity: { canonicalId: "greenhouse:acme:123", documentId: "greenhouse%3Aacme%3A123", provider: "greenhouse" as const, boardToken: "acme", jobId: "123" }, canonicalUrl: "https://job-boards.greenhouse.io/acme/jobs/123" } };

assert.equal(assessProbePage("123", job, verified, false, false, false, true)?.outcome, "VERIFIED_DESTINATION");
assert.equal(assessProbePage("123", job, verified, false, false, false, false)?.destinationSource, "NATIVE_APPLIED_COMPANY_SITE");
assert.equal(assessProbePage("123", { ...job, externalJobId: "999" }, { kind: "none" }, false, false, false, false)?.outcome, "IDENTITY_MISMATCH");
assert.equal(assessProbePage("123", job, { kind: "ambiguous" }, false, false, false, false)?.outcome, "AMBIGUOUS_DESTINATION");
assert.equal(assessProbePage("123", job, { kind: "easy_apply" }, false, false, false, false)?.outcome, "EASY_APPLY");
const unsupported = assessProbePage("123", job, { kind: "unsupported", diagnostic: { hostname: "careers.example.test", path: "/:segment/:id", reason: "unsupported_host" } }, false, false, false, false);
assert.equal(unsupported?.outcome, "UNSUPPORTED_ATS");
assert.equal(unsupported?.unsupportedDestinationHostname, "careers.example.test");
assert.equal(unsupported?.unsupportedDestinationPath, "/:segment/:id");
assert.equal(unsupported?.unsupportedReason, "unsupported_host");
assert.equal(assessProbePage("123", job, { kind: "none" }, true, false, false, false)?.outcome, "ACCESS_RESTRICTED");
assert.equal(assessProbePage("123", null, { kind: "none" }, false, false, true, false)?.outcome, "JOB_UNAVAILABLE");
assert.equal(assessProbePage("123", job, { kind: "none" }, false, true, false, false)?.outcome, "ALREADY_APPLIED_NO_DESTINATION");
assert.equal(assessProbePage("123", job, { kind: "none" }, false, false, false, true)?.outcome, "JOB_CLOSED_NO_DESTINATION");
assert.equal(assessProbePage("123", job, { kind: "none" }, false, false, false, false), null, "missing destination is not closure evidence");

const run: HistoricalAtsProbeRun = { runId: "r", tabId: 7, uid: "test", lifecycle: "RUNNING", requested: [requested], results: [], activeIndex: 0, expiresAt: Date.now() + 1000 };
assert.deepEqual(activeProbeRequest(run), requested, "only the armed tab's active item is eligible");
const wrong = appendProbeResult(run, { ...requested, linkedInPostingId: "999", outcome: "ERROR", reason: "wrong page" });
assert.equal(wrong, run, "stale evidence cannot advance the queue");
const complete = appendProbeResult(run, { ...requested, outcome: "CANCELLED", reason: "stopped" });
assert.equal(complete.results.length, 1);
assert.equal(activeProbeRequest(complete), null);
assert.equal(HISTORICAL_ATS_PROBE_MAX_ITEMS, 10);
console.log("Historical ATS browser probe tests passed.");
