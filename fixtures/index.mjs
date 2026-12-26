/**
 * Fixture tooling (tests and the local dry run only — not used by the server).
 *
 * fixtures/real/*.json are real Stellar testnet getTransaction responses.
 * Negative cases are produced by mutating a decoded copy of the real response
 * (XDR → JSON → mutate → XDR) so the verifier meets well-formed but wrong
 * transactions. These mutations are synthetic test inputs; they are never
 * presented as on-chain settlements.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { xdr } from "@stellar/stellar-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));

export const USDC_TESTNET_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

export const REAL_FIXTURES = Object.freeze({
  x402Settlement: "testnet-x402-style-settlement-975c162d.json",
  directTransfer: "testnet-usdc-direct-transfer-6747eee6.json",
});

export function loadFixture(fileName) {
  return JSON.parse(fs.readFileSync(path.join(here, "real", fileName), "utf8"));
}

export function cloneFixture(fixture) {
  return structuredClone(fixture);
}

export function envelopeJson(fixture) {
  return xdr.TransactionEnvelope.fromXDR(fixture.response.envelopeXdr, "base64").toJson();
}
export function encodeEnvelope(json) {
  return xdr.TransactionEnvelope.fromJson(json).toXdr("base64");
}
export function resultJson(fixture) {
  return xdr.TransactionResult.fromXDR(fixture.response.resultXdr, "base64").toJson();
}
export function encodeResult(json) {
  return xdr.TransactionResult.fromJson(json).toXdr("base64");
}
export function metaJson(fixture) {
  return xdr.TransactionMeta.fromXDR(fixture.response.resultMetaXdr, "base64").toJson();
}
export function encodeMeta(json) {
  return xdr.TransactionMeta.fromJson(json).toXdr("base64");
}

/** Returns a copy of the fixture whose envelopeXdr is passed through `mutate(json)`. */
export function withEnvelope(fixture, mutate) {
  const copy = cloneFixture(fixture);
  const json = envelopeJson(copy);
  mutate(json);
  copy.response.envelopeXdr = encodeEnvelope(json);
  return copy;
}
export function withResult(fixture, mutate) {
  const copy = cloneFixture(fixture);
  const json = resultJson(copy);
  mutate(json);
  copy.response.resultXdr = encodeResult(json);
  return copy;
}
export function withMeta(fixture, mutate) {
  const copy = cloneFixture(fixture);
  const json = metaJson(copy);
  mutate(json);
  copy.response.resultMetaXdr = encodeMeta(json);
  return copy;
}

/** The single invoke_host_function body of the real fee-bumped x402-style settlement fixture. */
export function invokeHostFunctionJson(envelope) {
  return envelope.tx_fee_bump.tx.inner_tx.tx.tx.operations[0].body.invoke_host_function;
}
/** The single invoke_host_function body of the real direct (non fee-bumped) transfer fixture. */
export function directInvokeHostFunctionJson(envelope) {
  return envelope.v1.tx.operations[0].body.invoke_host_function;
}
