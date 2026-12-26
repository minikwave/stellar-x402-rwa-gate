import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { releaseGate, createSimulatedRwaReleaser } from "../src/release-gate.mjs";
import { createClaimLedger } from "../src/claim-ledger.mjs";
import { createRecordedReader } from "../src/readers.mjs";
import { REAL_FIXTURES, USDC_TESTNET_SAC, loadFixture } from "../fixtures/index.mjs";

const settlement = loadFixture(REAL_FIXTURES.x402Settlement);
const TX_HASH = settlement.expected.txHash;
const EXPECTED = settlement.expected.expected;

function reader() {
  return createRecordedReader({
    transactions: { [TX_HASH]: settlement.response },
    executables: { [USDC_TESTNET_SAC]: "stellarAsset" },
  });
}
function req(orderId, overrides = {}) {
  return { orderId, network: "stellar:testnet", txHash: TX_HASH, expected: { ...EXPECTED, ...overrides } };
}
function countingReleaser() {
  const simulated = createSimulatedRwaReleaser();
  let calls = 0;
  return {
    get calls() { return calls; },
    async release(input) { calls++; return simulated.release(input); },
  };
}

test("first gate call verifies, claims, releases simulated TBL and hashes the evidence bundle", async () => {
  const ledger = createClaimLedger();
  const releaser = countingReleaser();
  const result = await releaseGate(req("order-001"), { reader: reader(), releaser, ledger, now: () => 1766736000000 });

  assert.equal(result.released, true);
  assert.equal(result.verified, true);
  assert.equal(result.reason, "ok");
  assert.equal(result.replay, false);
  assert.match(result.evidenceHash, /^[0-9a-f]{64}$/);
  assert.equal(result.release.asset, "TBL");
  assert.equal(result.release.units, "1");
  assert.equal(result.release.to, EXPECTED.payer);
  assert.equal(result.release.simulated, true);
  assert.equal(result.release.onChain, false);
  assert.equal(result.release.rwaTxHash, null);
  assert.match(result.release.simulatedRef, /^sim-[0-9a-f]{16}$/);
  assert.deepEqual(result.evidence.release, result.release);
  assert.equal(result.evidence.verdict.verified, true);
  assert.equal(releaser.calls, 1);
  assert.equal(ledger.get("order-001").evidenceHash, result.evidenceHash);
});

test("replaying the same order returns the stored result without releasing twice", async () => {
  const ledger = createClaimLedger();
  const releaser = countingReleaser();
  const ctx = { reader: reader(), releaser, ledger, now: () => 1766736000000 };
  const first = await releaseGate(req("order-001"), ctx);
  const second = await releaseGate(req("order-001"), ctx);

  assert.equal(second.released, true);
  assert.equal(second.reason, "ok");
  assert.equal(second.replay, true);
  assert.equal(second.evidenceHash, first.evidenceHash);
  assert.deepEqual(second.release, first.release);
  assert.equal(releaser.calls, 1);
});

test("one settlement tx cannot be used for a second order", async () => {
  const ledger = createClaimLedger();
  const releaser = countingReleaser();
  const ctx = { reader: reader(), releaser, ledger };
  await releaseGate(req("order-001"), ctx);
  const other = await releaseGate(req("order-002"), ctx);

  assert.equal(other.released, false);
  assert.equal(other.verified, true);
  assert.equal(other.reason, "evidence_reused");
  assert.equal(other.release, null);
  assert.equal(releaser.calls, 1);
});

test("same order with different terms is order_conflict (not a retry)", async () => {
  const ledger = createClaimLedger();
  const releaser = countingReleaser();
  const ctx = { reader: reader(), releaser, ledger };
  await releaseGate(req("order-001"), ctx);

  // payer is optional for verification, but it is part of the order's terms.
  const { payer, ...expectedWithoutPayer } = EXPECTED;
  assert.ok(payer);
  const conflict = await releaseGate(
    { orderId: "order-001", network: "stellar:testnet", txHash: TX_HASH, expected: expectedWithoutPayer },
    ctx,
  );
  assert.equal(conflict.verified, true);
  assert.equal(conflict.released, false);
  assert.equal(conflict.reason, "order_conflict");
  assert.equal(releaser.calls, 1);
});

test("a denied verification does not consume the claim", async () => {
  const ledger = createClaimLedger();
  const releaser = countingReleaser();
  const ctx = { reader: reader(), releaser, ledger };

  const denied = await releaseGate(req("order-001", { payTo: Keypair.random().publicKey() }), ctx);
  assert.equal(denied.released, false);
  assert.equal(denied.verified, false);
  assert.equal(denied.reason, "payee_mismatch");
  assert.equal(ledger.claims().length, 0);

  const later = await releaseGate(req("order-002"), ctx);
  assert.equal(later.released, true);
  assert.equal(later.reason, "ok");
});

test("a failing releaser returns release_failed and the claim is not released on retry", async () => {
  const ledger = createClaimLedger();
  let calls = 0;
  const broken = { async release() { calls++; throw new Error("simulated outage"); } };
  const ctx = { reader: reader(), releaser: broken, ledger };

  const first = await releaseGate(req("order-001"), ctx);
  assert.equal(first.released, false);
  assert.equal(first.verified, true);
  assert.equal(first.reason, "release_failed");
  assert.equal(calls, 1);

  const retry = await releaseGate(req("order-001"), ctx);
  assert.equal(retry.released, false);
  assert.equal(retry.replay, true);
  assert.equal(retry.reason, "release_failed");
  assert.equal(calls, 1);
});

test("missing orderId is invalid_request; the simulated releaser never emits a 64-hex tx hash", async () => {
  const ledger = createClaimLedger();
  const releaser = createSimulatedRwaReleaser();
  const bad = await releaseGate({ ...req("order-001"), orderId: "   " }, { reader: reader(), releaser, ledger });
  assert.equal(bad.reason, "invalid_request");

  const release = await releaser.release({ orderId: "o", network: "stellar:testnet", to: EXPECTED.payer, settlementTxHash: TX_HASH });
  assert.equal(release.rwaTxHash, null);
  assert.doesNotMatch(JSON.stringify(release), /[0-9a-f]{64}/);
});
