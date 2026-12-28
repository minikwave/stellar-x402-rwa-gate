// Read-only verification of the RGTEST experiment. No key material or submission API.
import assert from "node:assert/strict";
import { Asset, Networks, TransactionBuilder, scValToNative, xdr } from "@stellar/stellar-sdk";
import { createRecordedReader } from "./readers.mjs";
import { verifySettlement } from "./verify-stellar.mjs";

const hex = bytes => Buffer.from(bytes).toString("hex");
const steps = ["issue", "deploy", "transfer", "anchor"];

// One RPC node reported a different runtime diagnostic for this same deployment.
// Keep operation events, ledger changes and contract results in the comparison.
export function executionMeta(receipt) {
  const meta = xdr.TransactionMeta.fromXDR(receipt.resultMetaXdr, "base64").toJson();
  if (meta.v4) delete meta.v4.diagnostic_events;
  return meta;
}

// Both commitments must independently match the settlement-only evidence digest.
export function checkCommitment(tx, issuer, name, digest) {
  assert.equal(tx.source, issuer, "anchor source");
  assert.equal(tx.memo.type, "hash", "memo type");
  assert.equal(hex(tx.memo.value), digest, "memo digest");
  assert.equal(tx.operations.length, 1, "single anchor operation");
  const [op] = tx.operations;
  assert.equal(op.source ?? issuer, issuer, "data owner");
  assert.equal(op.type, "manageData", "operation type");
  assert.equal(op.name, name, "data name");
  assert(op.value && hex(op.value) === digest, "data digest");
}

export async function checkReceiptAnchor(record, liveReader = null) {
  const { network, issuer, contract, expected, transactions } = record;
  assert.equal(network, "stellar:testnet");
  const asset = new Asset(record.assetCode, issuer);
  assert.equal(asset.contractId(Networks.TESTNET), contract, "derived SAC");
  assert.equal(expected.assetContract, contract);
  const decoded = {};
  const receipts = {};
  const trace = [];
  let previousLedger = 0;
  for (const step of steps) {
    const saved = transactions[step];
    const current = liveReader ? await liveReader.getTransaction(saved.txHash) : saved;
    assert.equal(current?.status, "SUCCESS", step + " unavailable or unsuccessful");
    if (liveReader) {
      for (const key of ["txHash", "ledger", "createdAt", "envelopeXdr", "resultXdr"]) {
        assert.equal(current[key] === saved[key], true, step + " RPC mismatch in " + key);
      }
      assert.deepEqual(executionMeta(current), executionMeta(saved), step + " execution metadata");
    }
    assert(Number.isSafeInteger(current.ledger) && current.ledger > previousLedger, "ledger order");
    previousLedger = current.ledger;
    const tx = TransactionBuilder.fromXDR(current.envelopeXdr, Networks.TESTNET);
    assert.equal(hex(tx.hash()), saved.txHash, step + " envelope hash");
    assert.equal(tx.source, issuer, step + " source");
    assert.equal(xdr.TransactionResult.fromXDR(current.resultXdr, "base64").result.type, "txSuccess");
    decoded[step] = tx;
    receipts[saved.txHash] = current;
    trace.push({ step, txHash: saved.txHash, ledger: current.ledger, status: current.status });
  }

  const payment = decoded.issue.operations.at(-1);
  assert.equal(payment.type, "payment");
  assert.equal(payment.source ?? issuer, issuer);
  assert.equal(payment.destination, expected.payer);
  assert.equal(payment.amount, "1.0000000");
  assert(payment.asset.equals(asset));

  const [deploy] = decoded.deploy.operations;
  assert.equal(decoded.deploy.operations.length, 1);
  assert.equal(deploy.type, "invokeHostFunction");
  const creation = deploy.func.toJson().create_contract;
  assert.equal(creation.executable, "stellar_asset");
  assert.deepEqual(creation.contract_id_preimage.asset, asset.toXdrObject().toJson());
  const meta = xdr.TransactionMeta.fromXDR(receipts[transactions.deploy.txHash].resultMetaXdr, "base64");
  assert.equal(scValToNative(meta.v4.sorobanMeta.returnValue), contract, "SAC return value");

  const txHash = transactions.transfer.txHash;
  const verdict = await verifySettlement({ network, txHash, expected }, createRecordedReader({ transactions: receipts }));
  assert(verdict.verified, verdict.reason);
  assert.equal(verdict.evidence.auth.proof, "ed25519");
  assert.equal(verdict.evidenceHash, record.digest, "canonical evidence digest");
  const name = "rg:v1:" + txHash.slice(0, 24);
  assert.equal(record.name, name);
  checkCommitment(decoded.anchor, issuer, name, verdict.evidenceHash);
  return {
    mode: liveReader ? "testnet-rpc" : "recorded",
    network, issuer, contract, assetCode: record.assetCode, trace, name,
    evidenceHash: verdict.evidenceHash, proof: verdict.evidence.auth.proof,
    amountStroops: expected.amountStroops, memoMatches: true, dataMatches: true,
    customWasm: false, rwaTxHash: null,
  };
}
