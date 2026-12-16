import assert from "node:assert/strict";
import { HISTORICAL_ATS_PROBE_STORAGE_KEY, type HistoricalAtsProbeRun } from "../historicalAtsBackfillProbe";

type Listener = (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void) => boolean;
let listener: Listener | null = null;
let permissionGranted = true;
let fetchCalls = 0;
const session = new Map<string, unknown>();

(globalThis as Record<string, unknown>).__APPLIEDYET_HISTORICAL_POC__ = true;
(globalThis as Record<string, unknown>).chrome = {
  runtime: {
    getURL: (path: string) => `chrome-extension://test/${path}`,
    onMessage: { addListener: (value: Listener) => { listener = value; } },
    lastError: undefined,
  },
  storage: {
    session: {
      get: async (key: string) => ({ [key]: session.get(key) }),
      set: async (value: Record<string, unknown>) => { Object.entries(value).forEach(([key, entry]) => session.set(key, entry)); },
      remove: async (key: string) => { session.delete(key); },
    },
    local: { get: async () => ({}), set: async () => {} },
  },
  permissions: { contains: (_details: unknown, callback: (granted: boolean) => void) => callback(permissionGranted) },
  tabs: { onRemoved: { addListener: () => {} } },
};

const { isHistoricalProbeMessage, canRetryHistoricalProbeEntry, HISTORICAL_ATS_DETECTOR_VERSION } = await import("../background");
assert.equal(isHistoricalProbeMessage({ type: "HISTORICAL_ATS_RESOLVE_REDIRECT" }), true, "redirect messages must enter the historical-probe route");
assert.equal(isHistoricalProbeMessage({ type: "LINKEDIN_ATS_DISCOVERED" }), false, "normal LinkedIn browsing cannot enter the redirect resolver route");
assert.ok(listener, "background listener registered");
assert.equal(HISTORICAL_ATS_DETECTOR_VERSION, 7);
assert.equal(canRetryHistoricalProbeEntry({ outcome: "UNSUPPORTED_ATS", updatedAt: 0, detectorVersion: 6 }, "linkedin_legacy", null), true, "a v6 unsupported record is eligible after the v7 detector upgrade");
assert.equal(canRetryHistoricalProbeEntry({ outcome: "NO_DESTINATION", updatedAt: 0, detectorVersion: 6 }, "linkedin_closed", null), false, "non-unsupported terminal outcomes remain blocked");

function activeRun(): HistoricalAtsProbeRun {
  return {
    runId: "run", tabId: 7, uid: "test-user", lifecycle: "RUNNING", activeIndex: 0,
    expiresAt: Date.now() + 60_000, requested: [{ documentId: "linkedin_1", linkedInPostingId: "1" }], results: [],
  };
}
function setRun(): void { session.set(HISTORICAL_ATS_PROBE_STORAGE_KEY, activeRun()); }
async function dispatch(redirectUrl: string): Promise<any> {
  return new Promise((resolve) => {
    const keptOpen = listener!({ type: "HISTORICAL_ATS_RESOLVE_REDIRECT", runId: "run", documentId: "linkedin_1", linkedInPostingId: "1", redirectUrl }, { tab: { id: 7 } } as chrome.runtime.MessageSender, resolve);
    assert.equal(keptOpen, true, "async historical redirect message keeps its response port open");
  });
}

permissionGranted = true;
fetchCalls = 0;
(globalThis as Record<string, unknown>).fetch = async () => {
  fetchCalls += 1;
  return new Response(null, { status: 302, headers: { location: "https://job-boards.greenhouse.io/affirm/jobs/8040753003" } });
};
setRun();
const greenhouse = await dispatch("https://grnh.se/yz5b1u2c1us");
assert.equal(fetchCalls, 1, "authorized grnh.se probe invokes the resolver fetch");
assert.equal(greenhouse.outcome, "resolved");
assert.equal(greenhouse.atsJobId, "greenhouse:affirm:8040753003");

permissionGranted = false;
fetchCalls = 0;
setRun();
const denied = await dispatch("https://grnh.se/yz5b1u2c1us");
assert.equal(denied.outcome, "permission_not_granted");
assert.equal(fetchCalls, 0, "denied optional permission never invokes fetch");

permissionGranted = true;
fetchCalls = 0;
(globalThis as Record<string, unknown>).fetch = async () => {
  fetchCalls += 1;
  return { type: "opaqueredirect", status: 0, headers: new Headers(), ok: false } as unknown as Response;
};
setRun();
const opaque = await dispatch("https://grnh.se/yz5b1u2c1us");
assert.equal(opaque.outcome, "opaque_redirect");
assert.equal(fetchCalls, 1);

permissionGranted = true;
fetchCalls = 0;
(globalThis as Record<string, unknown>).fetch = async () => {
  fetchCalls += 1;
  return new Response(null, { status: 302, headers: { location: "https://job-boards.greenhouse.io/affirm/jobs/8040753003" } });
};
setRun();
const jometer = await dispatch("https://tnl2.jometer.com/v2/job?jz=opaque");
assert.equal(jometer.outcome, "resolved");
assert.equal(fetchCalls, 1, "authorized Jometer probe invokes the resolver fetch");

fetchCalls = 0;
setRun();
const disallowed = await dispatch("https://example.test/redirect");
assert.equal(disallowed.outcome, "permission_not_granted");
assert.equal(fetchCalls, 0, "non-allowlisted hosts never invoke redirect fetches");

console.log("Historical redirect invocation integration tests passed.");
