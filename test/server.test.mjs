import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { createServer } from "../server.mjs";
import { REAL_FIXTURES, loadFixture } from "../fixtures/index.mjs";

const settlement = loadFixture(REAL_FIXTURES.x402Settlement);
const TX_HASH = settlement.expected.txHash;
const EXPECTED = settlement.expected.expected;

async function start(t, overrides = {}) {
  const server = createServer({ demo: true, ...overrides });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

function post(base, path, body, raw = false) {
  return fetch(base + path, { method: "POST", body: raw ? body : JSON.stringify(body) });
}
function request(orderId, overrides = {}) {
  return { orderId, network: "stellar:testnet", txHash: TX_HASH, expected: { ...EXPECTED, ...overrides } };
}

test("health, demo page and 404", async (t) => {
  const base = await start(t);
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.status, "ok");
  assert.equal(health.mode, "demo");
  assert.equal(health.network, "stellar:testnet");
  assert.equal(health.release, "simulated");

  const page = await (await fetch(base + "/")).text();
  assert.match(page, /ReceiptGate/);
  assert.match(page, /simulated/i);

  assert.equal((await fetch(base + "/nope")).status, 404);
  assert.equal((await fetch(base + "/verify")).status, 404);
});

test("POST /verify: verified, unsupported network, malformed body, oversize body", async (t) => {
  const base = await start(t);

  const ok = await post(base, "/verify", { network: "stellar:testnet", txHash: TX_HASH, expected: EXPECTED });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.verified, true);
  assert.equal(okBody.reason, "ok");
  assert.match(okBody.evidenceHash, /^[0-9a-f]{64}$/);

  const wrongNetwork = await post(base, "/verify", { network: "eip155:8453", txHash: TX_HASH, expected: EXPECTED });
  assert.equal(wrongNetwork.status, 400);
  assert.equal((await wrongNetwork.json()).reason, "unsupported_network");

  const zero = await post(base, "/verify", { txHash: TX_HASH, expected: { ...EXPECTED, amountStroops: "0" } });
  assert.equal(zero.status, 400);
  assert.equal((await zero.json()).reason, "invalid_request");

  const badJson = await post(base, "/verify", "{not json", true);
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).reason, "invalid_request");

  const oversize = await post(base, "/verify", JSON.stringify({ padding: "x".repeat(20000) }), true);
  assert.equal(oversize.status, 413);
});

test("POST /gate: release, replay, reuse blocked, denial does not claim", async (t) => {
  const base = await start(t);

  const first = await (await post(base, "/gate", request("order-001"))).json();
  assert.equal(first.released, true);
  assert.equal(first.reason, "ok");
  assert.equal(first.replay, false);
  assert.equal(first.release.simulated, true);
  assert.equal(first.release.asset, "TBL");

  const replay = await (await post(base, "/gate", request("order-001"))).json();
  assert.equal(replay.released, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.evidenceHash, first.evidenceHash);

  const reuse = await (await post(base, "/gate", request("order-002"))).json();
  assert.equal(reuse.released, false);
  assert.equal(reuse.reason, "evidence_reused");

  const denied = await (await post(base, "/gate", request("order-003", { payTo: Keypair.random().publicKey() }))).json();
  assert.equal(denied.released, false);
  assert.equal(denied.reason, "payee_mismatch");
});

test("lookup failures map to 503 with a reason code", async (t) => {
  const timeoutReader = { async getTransaction() { const e = new Error("slow"); e.name = "TimeoutError"; throw e; } };
  const base = await start(t, { reader: timeoutReader });
  const response = await post(base, "/verify", { txHash: TX_HASH, expected: EXPECTED });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).reason, "timeout");
});
