import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaimLedger } from "../src/claim-ledger.mjs";

test("claim ledger: first-use, retry, duplicate evidence, retry conflict", () => {
  const ledger = createClaimLedger();
  assert.equal(ledger.claim({ operationId: "order-1", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-1", claimedAt: "t0" }), "first-use");
  assert.equal(ledger.claim({ operationId: "order-1", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-1", claimedAt: "t1" }), "retry");
  assert.equal(ledger.claim({ operationId: "order-1", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-different", claimedAt: "t2" }), "retryConflict");
  assert.equal(ledger.claim({ operationId: "order-2", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-2", claimedAt: "t3" }), "duplicateEvidence");
  assert.equal(ledger.claim({ operationId: "order-2", evidenceIds: ["stellar:testnet:tx-b"], fingerprint: "fp-2", claimedAt: "t4" }), "first-use");
  assert.equal(ledger.claims().length, 2);
});

test("claim ledger persists claims to disk and reloads them", () => {
  const dir = mkdtempSync(join(tmpdir(), "receiptgate-ledger-"));
  const file = join(dir, "claim-ledger.json");
  const first = createClaimLedger({ file });
  assert.equal(first.claim({ operationId: "order-1", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-1", claimedAt: "t0" }), "first-use");
  assert.equal(first.complete("order-1", { evidenceHash: "h1", release: { asset: "TBL" } }), true);

  const onDisk = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(onDisk.claims.length, 1);
  assert.equal(onDisk.claims[0].evidenceHash, "h1");

  const second = createClaimLedger({ file });
  assert.equal(second.claim({ operationId: "order-2", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-2", claimedAt: "t1" }), "duplicateEvidence");
  assert.equal(second.claim({ operationId: "order-1", evidenceIds: ["stellar:testnet:tx-a"], fingerprint: "fp-1", claimedAt: "t2" }), "retry");
  assert.equal(second.get("order-1").release.asset, "TBL");
});
