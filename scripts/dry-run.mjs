#!/usr/bin/env node
/**
 * Local dry run of the ReceiptGate release gate.
 *
 *   node scripts/dry-run.mjs            offline: recorded real testnet fixtures + synthetic mutations
 *   node scripts/dry-run.mjs --live     also verify the real transaction against the public Soroban testnet RPC (read-only)
 *
 * No transaction is submitted and no asset is transferred: the release step is simulated.
 */
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { releaseGate, createSimulatedRwaReleaser } from "../src/release-gate.mjs";
import { createClaimLedger } from "../src/claim-ledger.mjs";
import { createRecordedReader, createRpcReader, TESTNET_RPC_URL } from "../src/readers.mjs";
import {
  REAL_FIXTURES, USDC_TESTNET_SAC, loadFixture, withEnvelope, withResult, withMeta, invokeHostFunctionJson,
} from "../fixtures/index.mjs";

const settlement = loadFixture(REAL_FIXTURES.x402Settlement);
const direct = loadFixture(REAL_FIXTURES.directTransfer);
const TX_HASH = settlement.expected.txHash;
const EXPECTED = settlement.expected.expected;

function readerFor(response, executables = { [USDC_TESTNET_SAC]: "stellarAsset" }) {
  return createRecordedReader({ transactions: { [TX_HASH]: response }, executables });
}
function req(orderId, overrides = {}) {
  return { orderId, network: "stellar:testnet", txHash: TX_HASH, expected: { ...EXPECTED, ...(overrides.expected ?? {}) } };
}

const expiredAuth = withEnvelope(settlement, json => {
  invokeHostFunctionJson(json).auth[0].credentials.address_v2.signature_expiration_ledger = 6409715;
});
const eventAmount = withMeta(settlement, json => {
  json.v4.operations[0].events[0].body.v0.data = { i128: "99999" };
});
const failedTx = withResult(settlement, json => { json.result = { tx_failed: [] }; });

const customContract = StrKey.encodeContract(createHash("sha256").update("receiptgate-dry-run-custom-token").digest());
const otherPayee = StrKey.encodeEd25519PublicKey(createHash("sha256").update("receiptgate-dry-run-other-payee").digest());
const customToken = withMeta(withEnvelope(settlement, json => {
  const ihf = invokeHostFunctionJson(json);
  ihf.host_function.invoke_contract.contract_address = customContract;
  ihf.auth[0].root_invocation.function.contract_fn.contract_address = customContract;
  const sig = ihf.auth[0].credentials.address_v2.signature.vec[0].map[1].val;
  sig.bytes = sig.bytes.slice(0, -2) + (sig.bytes.endsWith("00") ? "01" : "00");
}), json => {
  json.v4.operations[0].events[0].contract_id = customContract;
  json.v4.operations[0].events[0].body.v0.topics[3] = { string: "TBL" };
});

const ledger = createClaimLedger();
const base = { reader: readerFor(settlement.response), releaser: createSimulatedRwaReleaser(), ledger };

const scenarios = [
  ["S1 real testnet settlement → release (simulated TBL)", req("dryrun-001"), base, r => r.released === true && r.reason === "ok" && r.evidence.auth.proof === "ed25519" && r.release.simulated === true],
  ["S2 same order replay → idempotent, no second release", req("dryrun-001"), base, r => r.released === true && r.replay === true && r.reason === "ok"],
  ["S3 same tx, another order → evidence_reused", req("dryrun-002"), base, r => r.released === false && r.reason === "evidence_reused"],
  ["S4 wrong payee expectation → payee_mismatch", req("dryrun-003", { expected: { payTo: otherPayee } }), base, r => r.reason === "payee_mismatch"],
  ["S5 amount off by one stroop → amount_mismatch", req("dryrun-004", { expected: { amountStroops: "100001" } }), base, r => r.reason === "amount_mismatch"],
  ["S6 event amount tampered (synthetic meta) → event_mismatch", req("dryrun-005"), { ...base, reader: readerFor(eventAmount.response) }, r => r.reason === "event_mismatch"],
  ["S7 auth entry expired before tx ledger (synthetic) → auth_mismatch", req("dryrun-006"), { ...base, reader: readerFor(expiredAuth.response) }, r => r.reason === "auth_mismatch"],
  ["S8 transaction result txFailed (synthetic) → tx_failed", req("dryrun-007"), { ...base, reader: readerFor(failedTx.response) }, r => r.reason === "tx_failed"],
  ["S9 tx not found yet → pending_or_unknown", req("dryrun-008"), { ...base, reader: createRecordedReader({ transactions: {} }) }, r => r.reason === "pending_or_unknown"],
  ["S10 real direct transfer (source-account auth, not x402) → auth_mismatch", { orderId: "dryrun-009", ...direct.expected }, { ...base, reader: createRecordedReader({ transactions: { [direct.expected.txHash]: direct.response }, executables: { [USDC_TESTNET_SAC]: "stellarAsset" } }) }, r => r.reason === "auth_mismatch"],
  ["S11 custom token + bad ed25519 signature (synthetic) → auth_unproven", req("dryrun-010", { expected: { assetContract: customContract } }), { ...base, reader: readerFor(customToken.response, { [customContract]: "wasm" }) }, r => r.reason === "auth_unproven"],
];

let matched = 0;
let s1EvidenceHash = null;
console.log("ReceiptGate dry run — offline recorded fixtures (no network, release simulated)\n");
for (const [name, input, ctx, expect] of scenarios) {
  const result = await releaseGate(input, { ...ctx, now: () => Date.now() });
  if (name.startsWith("S1 ")) s1EvidenceHash = result.evidenceHash;
  const pass = Boolean(expect(result));
  if (pass) matched++;
  const extra = [
    result.reason,
    result.verified ? "verified" : "not-verified",
    result.released ? "released" : "not-released",
    result.evidenceHash ? `hash=${result.evidenceHash.slice(0, 12)}…` : null,
    result.release?.simulatedRef ? `ref=${result.release.simulatedRef}` : null,
    result.replay ? "replay" : null,
  ].filter(Boolean).join(" · ");
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}\n      ${extra}`);
}
console.log(`\nSUMMARY: ${matched}/${scenarios.length} scenarios matched.`);
console.log("S1 evidenceHash (release bundle, deterministic):", s1EvidenceHash);

if (process.argv.includes("--live")) {
  console.log(`\nLIVE (read-only) — Soroban testnet RPC ${TESTNET_RPC_URL}`);
  const liveReader = createRpcReader();
  const live = await releaseGate(req("dryrun-live-001"), {
    reader: liveReader,
    releaser: createSimulatedRwaReleaser(),
    ledger: createClaimLedger(),
  });
  console.log(`LIVE tx ${TX_HASH}`);
  console.log(`LIVE result: verified=${live.verified} reason=${live.reason} released=${live.released}${live.evidence ? ` ledger=${live.evidence.ledger} proof=${live.evidence.auth?.proof}` : ""}`);
  if (live.evidenceHash) console.log(`LIVE evidenceHash: ${live.evidenceHash}`);
  if (!live.verified) process.exitCode = 1;
}
if (matched !== scenarios.length) process.exitCode = 1;
