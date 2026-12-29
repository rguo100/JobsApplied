import assert from "node:assert/strict";
import { AtsDiscoveryRetryGate, DISCOVERY_FAILURE_COOLDOWN_MS, DISCOVERY_MAX_AUTOMATIC_ATTEMPTS } from "../atsDiscoveryRetry";

const gate = new AtsDiscoveryRetryGate();
const key = "4483661483:greenhouse:affirm:8040753003";
assert.equal(gate.begin(key, 1_000), true);
assert.equal(gate.begin(key, 1_000), false, "in-flight extraction events are deduplicated");
gate.finish(key, { success: false }, 1_000);
for (let i = 0; i < 100; i++) assert.equal(gate.begin(key, 1_000 + i), false, "transient failure is not retried inside cooldown");
assert.equal(gate.eligibility(key, 1_000 + DISCOVERY_FAILURE_COOLDOWN_MS), "allowed");
assert.equal(gate.begin(key, 31_000), true);
gate.finish(key, { success: true }, 31_001);
for (let i = 0; i < 100; i++) assert.equal(gate.begin(key, 100_000 + i), false, "successful association stays deduplicated");

const retryKey = "posting:other";
for (let i = 0; i < DISCOVERY_MAX_AUTOMATIC_ATTEMPTS; i++) {
  const now = 1_000 + i * DISCOVERY_FAILURE_COOLDOWN_MS * (2 ** i);
  assert.equal(gate.begin(retryKey, now), true);
  gate.finish(retryKey, { success: false }, now);
}
assert.equal(gate.eligibility(retryKey, 1_000_000), "attempts_exhausted");

const explicitRetryGate = new AtsDiscoveryRetryGate();
explicitRetryGate.begin("manual", 2_000);
explicitRetryGate.finish("manual", { success: false }, 2_000);
assert.equal(explicitRetryGate.begin("manual", 2_001), false, "automatic retry respects the cooldown");
assert.equal(explicitRetryGate.begin("manual", 2_001, true), true, "a direct user retry may recover before cooldown expiry");

const quotaGate = new AtsDiscoveryRetryGate();
quotaGate.begin("quota-a", 5_000);
quotaGate.finish("quota-a", { quotaExceeded: true }, 5_000);
for (const posting of ["quota-a", "quota-b", "quota-c"]) {
  for (let i = 0; i < 100; i++) assert.equal(quotaGate.begin(posting, 5_100 + i), false, "quota protection spans posting changes");
}
assert.equal(quotaGate.begin("quota-a", 30 * 60_000 + 5_001), true, "a natural extraction after cooldown may recover");
console.log("ATS discovery retry protection tests passed.");
