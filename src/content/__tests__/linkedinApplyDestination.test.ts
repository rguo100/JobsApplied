import assert from "node:assert/strict";
import { parseLinkedInExternalApplyDestination } from "../linkedinApplyDestination";

const greenhouse = "https://job-boards.greenhouse.io/affirm/jobs/8040753003?gh_src=one";
const wrapped = `https://www.linkedin.com/safety/go/?url=${encodeURIComponent(greenhouse)}&trk=ignored`;

assert.equal(parseLinkedInExternalApplyDestination(greenhouse)?.identity.canonicalId, "greenhouse:affirm:8040753003");
assert.equal(parseLinkedInExternalApplyDestination(wrapped)?.identity.canonicalId, "greenhouse:affirm:8040753003");
assert.equal(parseLinkedInExternalApplyDestination("https://www.linkedin.com/safety/go/?trk=x"), null);
assert.equal(parseLinkedInExternalApplyDestination(`${wrapped}&url=${encodeURIComponent(greenhouse)}`), null);
assert.equal(parseLinkedInExternalApplyDestination("https://evil-linkedin.com/safety/go/?url=" + encodeURIComponent(greenhouse)), null);
assert.equal(parseLinkedInExternalApplyDestination("https://www.linkedin.com/safety/go/?url=" + encodeURIComponent("https://boards.greenhouse.io/affirm/jobs/8040753003")), null);
assert.equal(parseLinkedInExternalApplyDestination("https://job-boards.greenhouse.io/affirm/jobs/not-a-number"), null);
console.log("LinkedIn external Apply destination tests passed.");
