import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { verifySettlement, RULES_VERSION } from "../src/verify-stellar.mjs";
import { createRecordedReader } from "../src/readers.mjs";
import {
  REAL_FIXTURES, USDC_TESTNET_SAC, loadFixture, withEnvelope, withResult, withMeta, invokeHostFunctionJson,
} from "../fixtures/index.mjs";

const settlement = loadFixture(REAL_FIXTURES.x402Settlement);
const direct = loadFixture(REAL_FIXTURES.directTransfer);

const TX_HASH = settlement.expected.txHash;
const EXPECTED = settlement.expected.expected;

function readerFor(response, { executables = { [USDC_TESTNET_SAC]: "stellarAsset" } } = {}) {
  return createRecordedReader({
    transactions: { [TX_HASH]: response },
    executables,
  });
}

function request(overrides = {}) {
  return { ...settlement.expected, ...overrides, expected: { ...EXPECTED, ...(overrides.expected ?? {}) } };
}

test("real testnet x402-style settlement verifies (fee bump + AddressV2 auth + ed25519 proof)", async () => {
  const result = await verifySettlement(request(), readerFor(settlement.response));
  assert.equal(result.verified, true);
  assert.equal(result.reason, "ok");
  assert.match(result.evidenceHash, /^[0-9a-f]{64}$/);
  assert.equal(result.evidence.format, "receiptgate-evidence/1");
  assert.equal(result.evidence.rules, RULES_VERSION);
  assert.equal(result.evidence.network, "stellar:testnet");
  assert.equal(result.evidence.txHash, TX_HASH);
  assert.equal(result.evidence.ledger, 6409716);
  assert.equal(result.evidence.closeTime, "2026-12-24T00:30:38.000Z");
  assert.equal(result.evidence.feeBump, true);
  assert.deepEqual(result.evidence.settlement, {
    assetContract: USDC_TESTNET_SAC,
    function: "transfer",
    from: EXPECTED.payer,
    to: EXPECTED.payTo,
    amountStroops: "100000",
    operationCount: 1,
  });
  assert.equal(result.evidence.auth.credentialType, "sorobanCredentialsAddressV2");
  assert.equal(result.evidence.auth.signatureExpirationLedger, 6409775);
  assert.equal(result.evidence.auth.proof, "ed25519");
  assert.equal(result.evidence.event.contract_id, USDC_TESTNET_SAC);
  assert.equal(result.evidence.verdict.verified, true);
  assert.ok(result.checks.every(check => check.status === "PASS"));
});

test("expected value mismatches deny with the matching reason", async () => {
  const reader = readerFor(settlement.response);
  const otherAddress = Keypair.random().publicKey();
  const otherContract = StrKey.encodeContract(randomBytes(32));

  const cases = [
    ["wrong payee", { expected: { payTo: otherAddress } }, "payee_mismatch"],
    ["wrong payer", { expected: { payer: otherAddress } }, "payer_mismatch"],
    ["amount one stroop off", { expected: { amountStroops: "100001" } }, "amount_mismatch"],
    ["wrong asset contract", { expected: { assetContract: otherContract } }, "transfer_mismatch"],
  ];
  for (const [name, overrides, reason] of cases) {
    const result = await verifySettlement(request(overrides), reader);
    assert.equal(result.verified, false, name);
    assert.equal(result.reason, reason, name);
    assert.equal(result.checks.at(-1).status, "FAIL", name);
  }
});

test("payer is optional: without payer the same transfer still verifies", async () => {
  const withoutPayer = request();
  delete withoutPayer.expected.payer;
  const result = await verifySettlement(withoutPayer, readerFor(settlement.response));
  assert.equal(result.verified, true);
  assert.equal(result.evidence.expected.payer, null);
});

test("malformed requests are invalid_request / unsupported_network", async () => {
  const reader = readerFor(settlement.response);
  const cases = [
    [null, "invalid_request"],
    ["text", "invalid_request"],
    [request({ txHash: "0x" + "a".repeat(64) }), "invalid_request"],
    [request({ txHash: "abc" }), "invalid_request"],
    [request({ expected: { amountStroops: "0" } }), "invalid_request"],
    [request({ expected: { amountStroops: 100000 } }), "invalid_request"],
    [request({ expected: { amountStroops: "-1" } }), "invalid_request"],
    [request({ expected: { assetContract: EXPECTED.payer } }), "invalid_request"],
    [request({ expected: { payTo: "not-an-address" } }), "invalid_request"],
    [request({ expected: { payer: "not-an-address" } }), "invalid_request"],
    [request({ network: "eip155:8453" }), "unsupported_network"],
    [request({ network: "stellar:mainnet" }), "unsupported_network"],
  ];
  for (const [input, reason] of cases) {
    const result = await verifySettlement(input, reader);
    assert.equal(result.verified, false, JSON.stringify(input));
    assert.equal(result.reason, reason, JSON.stringify(input));
    assert.equal(result.evidence, null);
    assert.equal(result.evidenceHash, null);
  }
});

test("lookup outcomes: pending, failed, timeout, lookup_failed, invalid receipt", async () => {
  const pending = await verifySettlement(request(), createRecordedReader({ transactions: {} }));
  assert.equal(pending.reason, "pending_or_unknown");
  assert.equal(pending.verified, false);

  const notFound = await verifySettlement(request(), createRecordedReader({ transactions: { [TX_HASH]: { status: "NOT_FOUND" } } }));
  assert.equal(notFound.reason, "pending_or_unknown");

  const failed = await verifySettlement(request(), readerFor({ ...settlement.response, status: "FAILED" }));
  assert.equal(failed.reason, "tx_failed");

  const wrongHash = await verifySettlement(request(), readerFor({ ...settlement.response, txHash: "f".repeat(64) }));
  assert.equal(wrongHash.reason, "lookup_failed");

  const timeoutReader = { async getTransaction() { const e = new Error("slow"); e.name = "TimeoutError"; throw e; } };
  assert.equal((await verifySettlement(request(), timeoutReader)).reason, "timeout");

  const codedTimeout = { async getTransaction() { const e = new Error("slow"); e.code = "timeout"; throw e; } };
  assert.equal((await verifySettlement(request(), codedTimeout)).reason, "timeout");

  const brokenReader = { async getTransaction() { throw new Error("boom"); } };
  assert.equal((await verifySettlement(request(), brokenReader)).reason, "lookup_failed");

  const garbage = await verifySettlement(request(), readerFor({ ...settlement.response, envelopeXdr: "AAAA" }));
  assert.equal(garbage.reason, "invalid_receipt");
});

test("V1: a transaction whose result is txFailed is tx_failed", async () => {
  const mutated = withResult(settlement, json => { json.result = { tx_failed: [] }; });
  const result = await verifySettlement(request(), readerFor(mutated.response));
  assert.equal(result.verified, false);
  assert.equal(result.reason, "tx_failed");
});

test("V5: event amount, missing event, and map-encoded SAC amount", async () => {
  const wrongAmount = withMeta(settlement, json => {
    json.v4.operations[0].events[0].body.v0.data = { i128: "99999" };
  });
  assert.equal((await verifySettlement(request(), readerFor(wrongAmount.response))).reason, "event_mismatch");

  const removed = withMeta(settlement, json => { json.v4.operations[0].events = []; });
  assert.equal((await verifySettlement(request(), readerFor(removed.response))).reason, "event_mismatch");

  const wrongTo = withMeta(settlement, json => {
    json.v4.operations[0].events[0].body.v0.topics[2] = { address: Keypair.random().publicKey() };
  });
  assert.equal((await verifySettlement(request(), readerFor(wrongTo.response))).reason, "event_mismatch");

  // SAC transfers to a muxed destination encode amount inside a map {amount, to_muxed_id?}.
  const mapData = withMeta(settlement, json => {
    json.v4.operations[0].events[0].body.v0.data = {
      map: [{ key: { symbol: "amount" }, val: { i128: "100000" } }],
    };
  });
  const mapResult = await verifySettlement(request(), readerFor(mapData.response));
  assert.equal(mapResult.verified, true);
  assert.equal(mapResult.evidence.event.body.v0.data.map[0].key.symbol, "amount");
});

test("V4: auth entry mutations deny with auth_mismatch", async () => {
  const reader = readerFor(settlement.response);
  const cases = [
    ["no auth entry", json => { invokeHostFunctionJson(json).auth = []; }],
    ["source-account credentials", json => {
      invokeHostFunctionJson(json).auth[0].credentials = { source_account: null };
    }],
    ["expired before tx ledger", json => {
      invokeHostFunctionJson(json).auth[0].credentials.address_v2.signature_expiration_ledger = 6409715;
    }],
    ["root invocation different amount", json => {
      invokeHostFunctionJson(json).auth[0].root_invocation.function.contract_fn.args[2] = { i128: "200001" };
    }],
    ["sub-invocation present", json => {
      const root = invokeHostFunctionJson(json).auth[0].root_invocation;
      root.sub_invocations = [{ function: structuredClone(root.function), sub_invocations: [] }];
      json;
    }],
    ["authorized address is not the payer", json => {
      invokeHostFunctionJson(json).auth[0].root_invocation.function.contract_fn.args[0] = { address: Keypair.random().publicKey() };
    }],
  ];
  for (const [name, mutate] of cases) {
    const mutated = withEnvelope(settlement, mutate);
    const result = await verifySettlement(request(), readerFor(mutated.response));
    assert.equal(result.verified, false, name);
    assert.equal(result.reason, "auth_mismatch", name);
    assert.ok(result.checks.some(check => check.status === "FAIL"), name);
  }
});

test("V6: an invalid ed25519 signature falls back to SAC require_auth, but fails auth_unproven for a custom token", async () => {
  const badSignature = withEnvelope(settlement, json => {
    const sig = invokeHostFunctionJson(json).auth[0].credentials.address_v2.signature.vec[0].map[1].val;
    const bytes = sig.bytes;
    sig.bytes = bytes.slice(0, -2) + (bytes.endsWith("00") ? "01" : "00");
  });

  // Same SAC contract → the network enforced from.require_auth(), so the transfer is still proven.
  const sacResult = await verifySettlement(request(), readerFor(badSignature.response));
  assert.equal(sacResult.verified, true);
  assert.equal(sacResult.evidence.auth.proof, "sac-require-auth");

  // Same invalid signature but the asset is a custom (wasm) token contract → no proof.
  const customContract = StrKey.encodeContract(randomBytes(32));
  const custom = withEnvelope(settlement, json => {
    const ihf = invokeHostFunctionJson(json);
    ihf.host_function.invoke_contract.contract_address = customContract;
    ihf.auth[0].root_invocation.function.contract_fn.contract_address = customContract;
  });
  const customMeta = withMeta(custom, json => {
    json.v4.operations[0].events[0].contract_id = customContract;
    json.v4.operations[0].events[0].body.v0.topics[3] = { string: "TBL" };
  });
  const customReader = createRecordedReader({
    transactions: { [TX_HASH]: customMeta.response },
    executables: { [customContract]: "wasm" },
  });
  const customResult = await verifySettlement(
    request({ expected: { assetContract: customContract } }),
    customReader,
  );
  assert.equal(customResult.verified, false);
  assert.equal(customResult.reason, "auth_unproven");

  // Without a reader that can classify the contract, a non-verifying signature is also unproven.
  const blindReader = createRecordedReader({ transactions: { [TX_HASH]: badSignature.response } });
  const blind = await verifySettlement(request(), blindReader);
  assert.equal(blind.reason, "auth_unproven");
});

test("real direct USDC transfer (sorobanCredentialsSourceAccount) is out of x402 scope: auth_mismatch", async () => {
  const reader = createRecordedReader({
    transactions: { [direct.expected.txHash]: direct.response },
    executables: { [USDC_TESTNET_SAC]: "stellarAsset" },
  });
  const result = await verifySettlement(direct.expected, reader);
  assert.equal(result.verified, false);
  assert.equal(result.reason, "auth_mismatch");
  const failed = result.checks.find(check => check.status === "FAIL");
  assert.equal(failed.id, "V4.addressCredentials");
});
