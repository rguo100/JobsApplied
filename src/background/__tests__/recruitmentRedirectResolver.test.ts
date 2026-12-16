import assert from "node:assert/strict";
import { resolveRecruitmentRedirect } from "../recruitmentRedirectResolver";

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

const resolved = await resolveRecruitmentRedirect("https://grnh.se/opaque-token", async () =>
  redirect("https://job-boards.greenhouse.io/affirm/jobs/8040753003?gh_src=ignored"),
);
assert.equal(resolved.kind, "resolved");
if (resolved.kind === "resolved") assert.equal(resolved.detection.identity.canonicalId, "greenhouse:affirm:8040753003");

const unsupported = await resolveRecruitmentRedirect("https://tnl2.jometer.com/v2/job?jz=opaque", async () =>
  redirect("https://careers.example.test/job/secret"),
);
assert.equal(unsupported.kind, "unsupported_destination");

const unsafe = await resolveRecruitmentRedirect("https://grnh.se/a", async () => redirect("http://127.0.0.1/private"));
assert.equal(unsafe.kind, "rejected");

const malformedLocation = await resolveRecruitmentRedirect("https://grnh.se/a", async () => redirect("http://["));
assert.deepEqual(malformedLocation, { kind: "failed", reason: "The redirect response contained a malformed destination.", diagnostic: "other_failure" });

const exactlyThreeRedirects = ["https://grnh.se/one", "https://tnl2.jometer.com/two", "https://job-boards.greenhouse.io/affirm/jobs/8040753003"];
let exactlyThreeIndex = 0;
const boundaryResolved = await resolveRecruitmentRedirect("https://grnh.se/start", async () => redirect(exactlyThreeRedirects[exactlyThreeIndex++]));
assert.equal(boundaryResolved.kind, "resolved", "three redirect transitions are accepted");

const fourRedirects = ["https://grnh.se/one", "https://tnl2.jometer.com/two", "https://grnh.se/three", "https://job-boards.greenhouse.io/affirm/jobs/8040753003"];
let fourRedirectIndex = 0;
const tooMany = await resolveRecruitmentRedirect("https://grnh.se/a", async () => redirect(fourRedirects[fourRedirectIndex++]));
assert.deepEqual(tooMany, { kind: "failed", reason: "The redirect chain exceeded its safety limit.", diagnostic: "other_failure" });

const opaqueRedirect = { type: "opaqueredirect", status: 0, headers: new Headers(), ok: false } as unknown as Response;
const opaque = await resolveRecruitmentRedirect("https://grnh.se/a", async () => opaqueRedirect);
assert.deepEqual(opaque, { kind: "failed", reason: "Chrome Fetch did not expose the redirect destination.", diagnostic: "opaque_redirect" });
assert.deepEqual(await resolveRecruitmentRedirect("https://evil.example/a", async () => new Response()), { kind: "rejected", reason: "The redirect URL is not an allowlisted HTTPS recruitment redirect.", diagnostic: "rejected" });
console.log("Recruitment redirect resolver tests passed.");
