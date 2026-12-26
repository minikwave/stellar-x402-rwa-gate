/**
 * ReceiptGate — independent settlement verification for x402 `exact` payments on Stellar.
 *
 * Input : { txHash, network, expected: { assetContract, payTo, amountStroops, payer? } }
 * Lookup: Soroban RPC `getTransaction` (injected `reader`; see readers.mjs)
 * Output: { verified, reason, checks, evidence, evidenceHash }
 *
 * The verifier does not trust a facilitator's "settled" answer. It reads the
 * transaction result, envelope, auth entries and contract events from the
 * ledger itself (the RPC response carries envelopeXdr / resultXdr /
 * resultMetaXdr) and re-derives every fact the shop's release depends on.
 *
 * Checks (design V0–V6):
 *   V0  request shape / supported network
 *   V1  transaction result is successful (fee-bump inner transaction unwrapped)
 *   V2  exactly one operation: invokeHostFunction → invokeContract(asset, "transfer", 3 args)
 *   V3  to == payTo, amount == amountStroops, from == payer (when supplied)
 *   V4  exactly one auth entry, address-based (Address or AddressV2), same
 *       transfer in the root invocation, no sub-invocations, not expired
 *   V5  the contract emitted exactly one matching `transfer` event
 *   V6  authorization is proven: either the auth entry's ed25519 signature
 *       verifies over the Stellar auth preimage, or the asset is a Stellar
 *       Asset Contract (SAC), where the network itself enforces from.require_auth()
 *       before the transaction could succeed.
 *
 * V7 (evidence reuse / claim ledger) lives in release-gate.mjs.
 */
import {
  xdr,
  Address,
  Networks,
  StrKey,
  Keypair,
  hash,
  scValToNative,
  buildAuthorizationEntryPreimage,
} from "@stellar/stellar-sdk";
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import { REASONS } from "./reasons.mjs";

export const RULES_VERSION = "receiptgate-stellar/0.1.0";
export const EVIDENCE_FORMAT = "receiptgate-evidence/1";

/** Networks this build accepts. Both map to the Stellar network passphrase used for signing preimages. */
export const SUPPORTED_NETWORKS = Object.freeze({
  "stellar:testnet": Networks.TESTNET,
  "stellar:pubnet": Networks.PUBLIC,
});

const HEX64 = /^[0-9a-f]{64}$/i;
const POSITIVE_INT = /^[1-9][0-9]{0,38}$/;
const MAX_I128 = (1n << 127n) - 1n;

function isAnyAddress(value) {
  return typeof value === "string" && (
    StrKey.isValidEd25519PublicKey(value) ||
    StrKey.isValidContract(value) ||
    StrKey.isValidMed25519PublicKey(value) ||
    StrKey.isValidMuxedContract(value)
  );
}

function parseRequest(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: REASONS.INVALID_REQUEST };
  }
  const network = input.network ?? "stellar:testnet";
  if (typeof network !== "string" || !Object.hasOwn(SUPPORTED_NETWORKS, network)) {
    return { ok: false, reason: REASONS.UNSUPPORTED_NETWORK };
  }
  const txHash = typeof input.txHash === "string" ? input.txHash.trim() : "";
  const expected = input.expected;
  if (!HEX64.test(txHash) || expected === null || typeof expected !== "object" || Array.isArray(expected)) {
    return { ok: false, reason: REASONS.INVALID_REQUEST };
  }
  const { assetContract, payTo, amountStroops, payer } = expected;
  if (typeof assetContract !== "string" || !StrKey.isValidContract(assetContract)) {
    return { ok: false, reason: REASONS.INVALID_REQUEST };
  }
  if (!isAnyAddress(payTo)) return { ok: false, reason: REASONS.INVALID_REQUEST };
  if (payer !== undefined && payer !== null && !isAnyAddress(payer)) {
    return { ok: false, reason: REASONS.INVALID_REQUEST };
  }
  if (typeof amountStroops !== "string" || !POSITIVE_INT.test(amountStroops) || BigInt(amountStroops) > MAX_I128) {
    return { ok: false, reason: REASONS.INVALID_REQUEST };
  }
  return {
    ok: true,
    value: { txHash: txHash.toLowerCase(), network, expected: { assetContract, payTo, amountStroops, payer: payer ?? null } },
  };
}

function lookupFailureReason(error) {
  const code = error?.code ?? error?.name;
  if (code === "timeout" || code === "TIMEOUT" || code === "TimeoutError" || code === "AbortError") {
    return REASONS.TIMEOUT;
  }
  if (code === "inconclusive") return REASONS.INCONCLUSIVE;
  return REASONS.LOOKUP_FAILED;
}

/** Unwrap a TransactionEnvelope into the transaction that carries the operations. */
function unwrapEnvelope(envelope) {
  if (envelope.type === "envelopeTypeTxFeeBump") {
    const inner = envelope.feeBump?.tx?.innerTx;
    if (!inner) return null;
    if (inner.type === "envelopeTypeTx") return { tx: inner.v1?.tx ?? null, feeBump: true };
    if (inner.type === "envelopeTypeTxV0") return { tx: inner.v0?.tx ?? null, feeBump: true };
    return null;
  }
  if (envelope.type === "envelopeTypeTx") return { tx: envelope.v1?.tx ?? null, feeBump: false };
  if (envelope.type === "envelopeTypeTxV0") return { tx: envelope.v0?.tx ?? null, feeBump: false };
  return null;
}

/** V1: what does the TransactionResult say, after unwrapping a fee bump? */
function resultOutcome(result) {
  const outer = result?.result;
  if (!outer) return { ok: false, type: "unknown" };
  if (outer.type === "txFeeBumpInnerSuccess") {
    const inner = outer.innerResultPair?.result?.result;
    return { ok: inner?.type === "txSuccess", type: inner?.type ?? "unknown" };
  }
  return { ok: outer.type === "txSuccess", type: outer.type };
}

function xdrBytesEqual(a, b) {
  try {
    return Buffer.compare(Buffer.from(a.toXdr("raw")), Buffer.from(b.toXdr("raw"))) === 0;
  } catch {
    return false;
  }
}

function readAddressScVal(scval) {
  if (!scval || scval.type !== "scvAddress") return null;
  try {
    return Address.fromScVal(scval).toString();
  } catch {
    return null;
  }
}

function readI128ScVal(scval) {
  if (!scval || scval.type !== "scvI128") return null;
  try {
    const value = scValToNative(scval);
    return typeof value === "bigint" ? value : null;
  } catch {
    return null;
  }
}

/** SEP-41 transfer events carry the amount either as a bare i128 or as a map {amount, to_muxed_id?}. */
function readEventAmount(data) {
  if (!data) return null;
  if (data.type === "scvI128") return readI128ScVal(data);
  if (data.type === "scvMap") {
    for (const entry of data.map ?? []) {
      const key = entry.key;
      if (key?.type === "scvSymbol" && String(key.sym) === "amount" && entry.val?.type === "scvI128") {
        return readI128ScVal(entry.val);
      }
    }
  }
  return null;
}

/** Contract events emitted by operations. v4 keeps them per operation; v3 kept them in sorobanMeta. */
function collectOperationEvents(meta) {
  const events = [];
  if (meta.type === "v4") {
    for (const opMeta of meta.v4?.operations ?? []) {
      for (const event of opMeta.events ?? []) events.push(event);
    }
  } else if (meta.type === "v3") {
    for (const event of meta.v3?.sorobanMeta?.events ?? []) events.push(event);
  }
  return events;
}

function eventContractId(event) {
  const raw = event?.contractId;
  if (!raw) return null;
  try {
    const bytes = raw.value ?? raw;
    return StrKey.encodeContract(Buffer.from(bytes));
  } catch {
    return null;
  }
}

function eventTypeName(event) {
  const type = event?.type;
  if (typeof type === "string") return type;
  if (type && typeof type === "object") return type.name ?? null;
  return null;
}

/** Parse the canonical ed25519 signature ScVal: vec[ map{ public_key: bytes, signature: bytes } ]. */
function parseEd25519Signatures(signature) {
  if (!signature || signature.type !== "scvVec" || !Array.isArray(signature.vec) || signature.vec.length === 0) {
    return null;
  }
  const pairs = [];
  for (const item of signature.vec) {
    if (item?.type !== "scvMap") return null;
    let publicKey = null;
    let sig = null;
    for (const entry of item.map ?? []) {
      if (entry.key?.type !== "scvSymbol") return null;
      const name = String(entry.key.sym);
      const bytes = entry.val?.type === "scvBytes" ? entry.val.bytes?.value : null;
      if (!bytes) continue;
      if (name === "public_key") publicKey = Buffer.from(bytes);
      if (name === "signature") sig = Buffer.from(bytes);
    }
    if (!publicKey || !sig) return null;
    pairs.push({ publicKey, signature: sig });
  }
  return pairs;
}

/**
 * V6 (direct): verify the auth entry's ed25519 signature against the Stellar
 * authorization preimage (legacy Address → HashIdPreimageSorobanAuthorization,
 * AddressV2 → …WithAddress per CAP-71).
 * Returns true when a signature from the credential's own G-account verifies.
 */
function verifyAuthSignature(entry, credentials, credentialAddress, networkPassphrase) {
  const pairs = parseEd25519Signatures(credentials.signature);
  if (!pairs) return false;
  let preimage;
  try {
    preimage = buildAuthorizationEntryPreimage(entry, credentials.signatureExpirationLedger, networkPassphrase);
  } catch {
    return false;
  }
  const payload = hash(preimage.toXdr("raw"));
  for (const { publicKey, signature } of pairs) {
    if (publicKey.length !== 32 || signature.length !== 64) continue;
    let signer;
    try {
      signer = StrKey.encodeEd25519PublicKey(publicKey);
    } catch {
      continue;
    }
    if (!StrKey.isValidEd25519PublicKey(signer)) continue;
    if (signer !== credentialAddress) continue;
    try {
      if (Keypair.fromPublicKey(signer).verify(payload, signature)) return true;
    } catch {
      // fall through to the next signature pair
    }
  }
  return false;
}

export async function verifySettlement(input, reader) {
  const checks = [];
  const push = (id, ok, detail = null) => {
    checks.push({ id, status: ok ? "PASS" : "FAIL", detail });
    return ok;
  };
  const failure = (reason, evidence = null) => {
    const evidenceHash = evidence ? sha256Hex(canonicalJson(evidence)) : null;
    return { verified: false, reason, checks, evidence, evidenceHash };
  };
  const request = parseRequest(input);
  if (!request.ok) {
    push("V0.request", false, request.reason);
    return { verified: false, reason: request.reason, checks, evidence: null, evidenceHash: null };
  }
  push("V0.request", true);
  const { txHash, network, expected } = request.value;

  // ---- Lookup (Soroban RPC getTransaction, or an injected reader) ----
  let tx;
  try {
    tx = await reader.getTransaction(txHash);
  } catch (error) {
    return { verified: false, reason: lookupFailureReason(error), checks, evidence: null, evidenceHash: null };
  }
  if (tx === null || tx === undefined || tx.status === "NOT_FOUND") {
    return { verified: false, reason: REASONS.PENDING_OR_UNKNOWN, checks, evidence: null, evidenceHash: null };
  }
  if (typeof tx.txHash === "string" && tx.txHash.toLowerCase() !== txHash) {
    return { verified: false, reason: REASONS.LOOKUP_FAILED, checks, evidence: null, evidenceHash: null };
  }
  if (tx.status === "FAILED") {
    return { verified: false, reason: REASONS.TX_FAILED, checks, evidence: null, evidenceHash: null };
  }
  if (tx.status !== "SUCCESS") {
    return { verified: false, reason: REASONS.PENDING_OR_UNKNOWN, checks, evidence: null, evidenceHash: null };
  }
  const ledger = Number(tx.ledger);
  const createdAt = Number(tx.createdAt);
  if (!Number.isSafeInteger(ledger) || ledger <= 0 || !tx.envelopeXdr || !tx.resultXdr || !tx.resultMetaXdr) {
    return { verified: false, reason: REASONS.INVALID_RECEIPT, checks, evidence: null, evidenceHash: null };
  }

  // ---- Decode the three XDR blobs carried by getTransaction ----
  let envelope, result, meta;
  try {
    envelope = xdr.TransactionEnvelope.fromXDR(tx.envelopeXdr, "base64");
    result = xdr.TransactionResult.fromXDR(tx.resultXdr, "base64");
    meta = xdr.TransactionMeta.fromXDR(tx.resultMetaXdr, "base64");
  } catch {
    return { verified: false, reason: REASONS.INVALID_RECEIPT, checks, evidence: null, evidenceHash: null };
  }
  push("V1.receiptDecoded", true);

  const state = { feeBump: false, settlement: null, auth: null, event: null };
  const buildEvidence = (verified, reason) => ({
    format: EVIDENCE_FORMAT,
    rules: RULES_VERSION,
    network,
    txHash,
    ledger,
    closeTime: Number.isFinite(createdAt) && createdAt > 0 ? new Date(createdAt * 1000).toISOString() : null,
    feeBump: state.feeBump,
    expected: { assetContract: expected.assetContract, payTo: expected.payTo, amountStroops: expected.amountStroops, payer: expected.payer },
    settlement: state.settlement,
    auth: state.auth,
    event: state.event,
    verdict: { verified, reason, checks },
  });

  let failureReason = null;
  try {
    const stop = (id, ok, reason, detail = null) => {
      push(id, ok, detail);
      if (!ok) {
        const error = new Error(reason);
        error.verdictReason = reason;
        throw error;
      }
    };

    // ---- V1: transaction result is a success ----
    const outcome = resultOutcome(result);
    stop("V1.txSuccess", outcome.ok, REASONS.TX_FAILED, outcome.type);

    const unwrapped = unwrapEnvelope(envelope);
    stop("V1.envelopeDecoded", unwrapped !== null && unwrapped.tx !== null, REASONS.INVALID_RECEIPT);
    state.feeBump = unwrapped.feeBump;
    const operations = unwrapped.tx.operations ?? [];

    // ---- V2: exactly one operation invoking `transfer` on the expected asset contract ----
    stop("V2.operationCount", operations.length === 1, REASONS.TRANSFER_MISMATCH, String(operations.length));
    const operation = operations[0];
    stop("V2.invokeHostFunction", operation.body?.type === "invokeHostFunction", REASONS.TRANSFER_MISMATCH);
    const invokeOp = operation.body.invokeHostFunctionOp;
    stop("V2.invokeContract", invokeOp?.hostFunction?.type === "hostFunctionTypeInvokeContract", REASONS.TRANSFER_MISMATCH);
    const invocation = invokeOp.hostFunction.invokeContract;

    let actualContract;
    try {
      actualContract = Address.fromScAddress(invocation.contractAddress).toString();
    } catch {
      actualContract = null;
    }
    const functionName = String(invocation.functionName);
    const args = invocation.args ?? [];
    const from = readAddressScVal(args[0]);
    const to = readAddressScVal(args[1]);
    const amount = readI128ScVal(args[2]);

    // Record what the ledger says before judging it, so a denied verdict still carries evidence.
    state.settlement = {
      assetContract: actualContract,
      function: functionName,
      from,
      to,
      amountStroops: amount === null ? null : amount.toString(),
      operationCount: operations.length,
    };

    stop("V2.contract", actualContract === expected.assetContract, REASONS.TRANSFER_MISMATCH, actualContract);
    stop("V2.function", functionName === "transfer", REASONS.TRANSFER_MISMATCH, functionName);
    stop("V2.argCount", args.length === 3 && from !== null && to !== null && amount !== null, REASONS.TRANSFER_MISMATCH);
    stop("V2.positiveAmount", amount !== null && typeof amount === "bigint" && amount > 0n, REASONS.TRANSFER_MISMATCH);

    // ---- V3: the transfer is the one this order is for ----
    if (expected.payer !== null) {
      stop("V3.payer", from === expected.payer, REASONS.PAYER_MISMATCH, from);
    }
    stop("V3.payee", to === expected.payTo, REASONS.PAYEE_MISMATCH, to);
    stop("V3.amount", amount === BigInt(expected.amountStroops), REASONS.AMOUNT_MISMATCH, amount.toString());

    // ---- V4: one address-based auth entry for the same transfer, still valid at the tx ledger ----
    const authEntries = invokeOp.auth ?? [];
    stop("V4.authCount", authEntries.length === 1, REASONS.AUTH_MISMATCH, String(authEntries.length));
    const authEntry = authEntries[0];
    const credentialsType = authEntry.credentials?.type ?? null;
    const addressCredentials =
      credentialsType === "sorobanCredentialsAddress" ? authEntry.credentials.address :
      credentialsType === "sorobanCredentialsAddressV2" ? authEntry.credentials.addressV2 :
      null;
    stop("V4.addressCredentials", addressCredentials !== null, REASONS.AUTH_MISMATCH, credentialsType);

    let credentialAddress = null;
    try {
      credentialAddress = Address.fromScAddress(addressCredentials.address).toString();
    } catch {
      credentialAddress = null;
    }
    stop("V4.authorizedAddressIsPayer", credentialAddress === from, REASONS.AUTH_MISMATCH, credentialAddress);

    const rootInvocation = authEntry.rootInvocation;
    stop(
      "V4.rootIsContractCall",
      rootInvocation?.function?.type === "sorobanAuthorizedFunctionTypeContractFn",
      REASONS.AUTH_MISMATCH,
    );
    const rootCall = rootInvocation.function.contractFn;
    let rootContract = null;
    try {
      rootContract = Address.fromScAddress(rootCall.contractAddress).toString();
    } catch {
      rootContract = null;
    }
    const rootArgs = rootCall.args ?? [];
    const rootMatches =
      rootContract === actualContract &&
      String(rootCall.functionName) === functionName &&
      rootArgs.length === args.length &&
      rootArgs.every((arg, index) => xdrBytesEqual(arg, args[index]));
    stop("V4.rootMatchesTransfer", rootMatches, REASONS.AUTH_MISMATCH);
    stop("V4.noSubInvocations", (rootInvocation.subInvocations?.length ?? 0) === 0, REASONS.AUTH_MISMATCH,
      String(rootInvocation.subInvocations?.length ?? 0));

    const expirationLedger = Number(addressCredentials.signatureExpirationLedger);
    stop("V4.notExpiredAtTxLedger", Number.isFinite(expirationLedger) && expirationLedger >= ledger, REASONS.AUTH_MISMATCH,
      `expires ${expirationLedger} / tx ledger ${ledger}`);

    state.auth = {
      credentialType: credentialsType,
      address: credentialAddress,
      nonce: String(addressCredentials.nonce),
      signatureExpirationLedger: expirationLedger,
      proof: null,
    };

    // ---- V5: exactly one matching `transfer` contract event in the operation meta ----
    const operationEvents = collectOperationEvents(meta);
    const assetTransferEvents = operationEvents.filter(event => {
      if (eventTypeName(event) !== "contract") return false;
      if (eventContractId(event) !== actualContract) return false;
      const topics = event.body?.v0?.topics ?? [];
      return topics[0]?.type === "scvSymbol" && String(topics[0].sym) === "transfer";
    });
    stop("V5.singleTransferEvent", assetTransferEvents.length === 1, REASONS.EVENT_MISMATCH, String(assetTransferEvents.length));

    const event = assetTransferEvents[0];
    const topics = event.body?.v0?.topics ?? [];
    const eventFrom = readAddressScVal(topics[1]);
    const eventTo = readAddressScVal(topics[2]);
    const eventAmount = readEventAmount(event.body?.v0?.data);
    const topicsShapeOk = topics.length === 3 || (topics.length === 4 && topics[3]?.type === "scvString");
    const eventMatches =
      topicsShapeOk &&
      eventFrom === from &&
      eventTo === to &&
      eventAmount !== null &&
      eventAmount === amount;
    stop("V5.eventMatchesTransfer", eventMatches, REASONS.EVENT_MISMATCH);
    state.event = event.toJson();

    // ---- V6: authorization is proven ----
    const passphrase = SUPPORTED_NETWORKS[network];
    let proof = null;
    if (verifyAuthSignature(authEntry, addressCredentials, credentialAddress, passphrase)) {
      proof = "ed25519";
    } else {
      // A Stellar Asset Contract calls from.require_auth(); the network refused
      // the transaction unless the `from` address authorized it, so a SAC
      // transfer that succeeded in the ledger is proven even when its
      // signature is not a plain ed25519 pair (e.g. contract account signers).
      let executable = null;
      if (typeof reader.getContractExecutable === "function") {
        try {
          executable = await reader.getContractExecutable(actualContract);
        } catch {
          executable = null;
        }
      }
      if (executable === "stellarAsset") proof = "sac-require-auth";
    }
    stop("V6.authorizationProven", proof !== null, REASONS.AUTH_UNPROVEN, proof);
    state.auth.proof = proof;

    const evidence = buildEvidence(true, REASONS.OK);
    return {
      verified: true,
      reason: REASONS.OK,
      checks,
      evidence,
      evidenceHash: sha256Hex(canonicalJson(evidence)),
    };
  } catch (error) {
    if (!error.verdictReason) throw error;
    failureReason = error.verdictReason;
  }

  const evidence = state.settlement ? buildEvidence(false, failureReason) : null;
  return failure(failureReason, evidence);
}
