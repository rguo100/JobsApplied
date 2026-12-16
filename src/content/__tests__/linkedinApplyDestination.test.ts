import assert from "node:assert/strict";
import { parseLinkedInExternalApplyDestination, sanitizeUnsupportedAtsDestination } from "../linkedinApplyDestination";

const greenhouse = "https://job-boards.greenhouse.io/affirm/jobs/8040753003?gh_src=one";
const wrapped = `https://www.linkedin.com/safety/go/?url=${encodeURIComponent(greenhouse)}&trk=ignored`;

assert.equal(parseLinkedInExternalApplyDestination(greenhouse)?.identity.canonicalId, "greenhouse:affirm:8040753003");
assert.equal(parseLinkedInExternalApplyDestination(wrapped)?.identity.canonicalId, "greenhouse:affirm:8040753003");
assert.equal(parseLinkedInExternalApplyDestination("https://www.linkedin.com/safety/go/?trk=x"), null);
assert.equal(parseLinkedInExternalApplyDestination(`${wrapped}&url=${encodeURIComponent(greenhouse)}`), null);
assert.equal(parseLinkedInExternalApplyDestination("https://evil-linkedin.com/safety/go/?url=" + encodeURIComponent(greenhouse)), null);
const legacyGreenhouse = "http://boards.greenhouse.io/lyft/jobs/8693500002?gh_src=dd08aaff2us";
const legacyWrapped = `https://www.linkedin.com/safety/go/?url=${encodeURIComponent(legacyGreenhouse)}`;
assert.equal(parseLinkedInExternalApplyDestination(legacyGreenhouse)?.identity.canonicalId, "greenhouse:lyft:8693500002");
assert.equal(parseLinkedInExternalApplyDestination(legacyGreenhouse)?.canonicalUrl, "https://job-boards.greenhouse.io/lyft/jobs/8693500002");
assert.equal(parseLinkedInExternalApplyDestination(legacyWrapped)?.identity.canonicalId, "greenhouse:lyft:8693500002");
assert.equal(parseLinkedInExternalApplyDestination("https://boards.greenhouse.io/affirm/jobs/8040753003")?.identity.canonicalId, "greenhouse:affirm:8040753003");
assert.equal(parseLinkedInExternalApplyDestination("http://job-boards.greenhouse.io/affirm/jobs/8040753003"), null);
assert.equal(parseLinkedInExternalApplyDestination("http://boards.greenhouse.io.evil.example/affirm/jobs/8040753003"), null);
assert.equal(parseLinkedInExternalApplyDestination("http://boards.greenhouse.io:8080/affirm/jobs/8040753003"), null);
assert.equal(parseLinkedInExternalApplyDestination("http://boards.greenhouse.io/affirm/not-jobs/8040753003"), null);
assert.equal(parseLinkedInExternalApplyDestination("https://job-boards.greenhouse.io/affirm/jobs/not-a-number"), null);
const ashby = "https://jobs.ashbyhq.com/baseten/fb886b59-fdc3-4315-a9b3-c49808bcd2ce/application";
const careerpuck = "https://app.careerpuck.com/job-board/lyft/job/86935000002?gh_jid=86935000002";
const lever = "https://jobs.lever.co/acme/fb886b59-fdc3-4315-a9b3-c49808bcd2ce?source=linkedin";
const stripe = "https://stripe.com/careers/listing/backend-engineer-link/8131144?gh_src=73vnei";
const stripeRenamed = "https://stripe.com/careers/listing/backend-engineer-link-renamed/8131144?source=linkedin";
const instacart = "https://instacart.careers/job/?gh_jid=8315996&gh_src=26e143c51";
const workday = "https://unitytech.wd1.myworkdayjobs.com/Unity/job/Toronto-ON/Software-Engineer_JOBREQ-2616677?source=LinkedIn";
assert.equal(parseLinkedInExternalApplyDestination(ashby)?.identity.canonicalId, "ashby:baseten:fb886b59-fdc3-4315-a9b3-c49808bcd2ce");
assert.equal(parseLinkedInExternalApplyDestination(careerpuck)?.identity.canonicalId, "careerpuck:lyft:86935000002");
assert.equal(parseLinkedInExternalApplyDestination(careerpuck)?.identity.provider, "careerpuck");
assert.equal(parseLinkedInExternalApplyDestination(lever)?.identity.canonicalId, "lever:acme:fb886b59-fdc3-4315-a9b3-c49808bcd2ce");
assert.equal(parseLinkedInExternalApplyDestination(stripe)?.identity.canonicalId, "career:stripe:8131144");
assert.equal(parseLinkedInExternalApplyDestination(stripe)?.canonicalUrl, "https://stripe.com/careers/listing/backend-engineer-link/8131144");
assert.equal(parseLinkedInExternalApplyDestination(stripeRenamed)?.identity.canonicalId, "career:stripe:8131144");
assert.equal(parseLinkedInExternalApplyDestination(instacart)?.identity.canonicalId, "career:instacart:8315996");
assert.equal(parseLinkedInExternalApplyDestination(instacart)?.canonicalUrl, "https://instacart.careers/job/?gh_jid=8315996");
assert.equal(parseLinkedInExternalApplyDestination("https://instacart.careers/job/?gh_jid=8315996&gh_jid=1"), null);
assert.equal(parseLinkedInExternalApplyDestination(workday)?.identity.canonicalId, "workday:unitytech-wd1-unity:jobreq-2616677");
assert.equal(parseLinkedInExternalApplyDestination("https://unitytech.wd1.myworkdayjobs.com/Unity/job/Toronto-ON/Software-Engineer_JOBREQ-not-a-number"), null);
assert.equal(parseLinkedInExternalApplyDestination("https://app.careerpuck.com/job-board/lyft/job/not-numeric?gh_jid=86935000002"), null);
assert.equal(parseLinkedInExternalApplyDestination("https://jobs.ashbyhq.com.evil.example/baseten/fb886b59-fdc3-4315-a9b3-c49808bcd2ce"), null);
assert.deepEqual(
  sanitizeUnsupportedAtsDestination(`https://www.linkedin.com/safety/go/?url=${encodeURIComponent("https://careers.example.test/openings/secret-token-123?tracking=private#fragment")}`),
  { hostname: "careers.example.test", path: "/:segment/:segment", reason: "unsupported_host" },
);
assert.deepEqual(
  sanitizeUnsupportedAtsDestination("https://jobs.ashbyhq.com/baseten/not-a-uuid?token=private"),
  { hostname: "jobs.ashbyhq.com", path: "/:segment/:segment", reason: "unsupported_url_format" },
);
console.log("LinkedIn external Apply destination tests passed.");
