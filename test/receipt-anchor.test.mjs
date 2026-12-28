import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkReceiptAnchor, checkCommitment } from "../src/receipt-anchor.mjs";
import { xdr } from "@stellar/stellar-sdk";

const file = new URL("../fixtures/real/testnet-rgtest-anchor.json", import.meta.url);
const record = JSON.parse(readFileSync(file, "utf8"));

test("recorded RGTEST SAC creation, payment and dual commitment agree", async () => {
  const result = await checkReceiptAnchor(record);
  assert.equal(result.proof, "ed25519");
  assert.equal(result.amountStroops, "100000");
  assert.equal(result.evidenceHash, "c10b91772c83e14258e241a64d0126a7edd2eaa3500f5e58ed41adfa25ccb468");
  assert.equal(result.rwaTxHash, null);
});

test("refuse incorrect SAC, amount, hash and out-of-order anchor", async () => {
  await assert.rejects(checkReceiptAnchor({ ...record, contract: record.issuer }), /derived SAC/);
  await assert.rejects(checkReceiptAnchor({ ...record, expected: { ...record.expected, amountStroops: "100001" } }), /amount_mismatch/);
  const bad = structuredClone(record);
  bad.transactions.anchor.txHash = "0".repeat(64);
  await assert.rejects(checkReceiptAnchor(bad), /envelope hash/);
  bad.transactions.anchor.ledger = bad.transactions.transfer.ledger;
  await assert.rejects(checkReceiptAnchor(bad), /ledger order/);
});

test("synthetic memo, owner, name and value mutations are rejected independently", () => {
  const { issuer, name, digest } = record;
  const value = Buffer.from(digest, "hex");
  const data = { type: "manageData", name, value };
  const memo = { type: "hash", value };
  const check = (op, m = memo) => checkCommitment({ source: issuer, memo: m, operations: [op] }, issuer, name, digest);
  assert.throws(() => check(data, { ...memo, value: Buffer.alloc(32) }), /memo digest/);
  assert.throws(() => check({ ...data, source: record.expected.payer }), /data owner/);
  assert.throws(() => check({ ...data, name: "other" }), /data name/);
  assert.throws(() => check({ ...data, value: null }), /data digest/);
});

test("RPC failures stay inconclusive and never fall back to saved data", async () => {
  await assert.rejects(checkReceiptAnchor(record, { getTransaction: async () => null }), /unavailable/);
});

test("a different diagnostic stream is allowed but changes to operation events are refused", async () => {
  const rows = Object.values(record.transactions);
  const reader = { getTransaction: async hash => rows.find(row => row.txHash === hash) };
  const meta = xdr.TransactionMeta.fromXDR(record.transactions.transfer.resultMetaXdr, "base64").toJson();
  meta.v4.diagnostic_events = [];
  const withMeta = { getTransaction: async hash => {
    const row = await reader.getTransaction(hash);
    if (hash !== record.transactions.transfer.txHash) return row;
    return { ...row, resultMetaXdr: xdr.TransactionMeta.fromJson(meta).toXdr("base64") };
  }};
  assert.equal((await checkReceiptAnchor(record, withMeta)).dataMatches, true);
  meta.v4.operations[0].events = [];
  await assert.rejects(checkReceiptAnchor(record, withMeta), /execution metadata/);
});
