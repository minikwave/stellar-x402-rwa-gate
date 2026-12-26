/**
 * ReceiptGate release gate (V7 included).
 *
 *   verify (V0–V6) → claim ledger (V7) → release tokenized asset → anchor evidence hash
 *
 * The release step is the shop's own action and is injected (`releaser`).
 * This build ships only a SIMULATED releaser (no transaction is submitted).
 * The evidence bundle + evidenceHash is what a ReceiptRegistry contract
 * would later anchor on Stellar.
 */
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import { REASONS } from "./reasons.mjs";
import { verifySettlement } from "./verify-stellar.mjs";

export const DEFAULT_RWA_ASSET = "TBL";

/**
 * Simulated TBL releaser — makes NO network call and returns NO on-chain hash.
 * `simulatedRef` is a digest prefixed with "sim-", never a 64-hex tx hash, so
 * it cannot be mistaken for on-chain evidence.
 */
export function createSimulatedRwaReleaser({ asset = DEFAULT_RWA_ASSET, units = "1" } = {}) {
  return {
    simulated: true,
    async release({ orderId, network, to, settlementTxHash }) {
      const digest = sha256Hex(`receiptgate-simulated-release:v1:${network}:${settlementTxHash}:${orderId}:${to}`);
      return {
        asset,
        units,
        to,
        simulated: true,
        onChain: false,
        rwaTxHash: null,
        simulatedRef: "sim-" + digest.slice(0, 16),
        note: "Simulated TBL release. No Stellar transaction was submitted.",
      };
    },
  };
}

function validOrderId(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128;
}

export async function releaseGate(input, { reader, releaser, ledger, now = () => Date.now() }) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !validOrderId(input.orderId)) {
    return { released: false, verified: false, reason: REASONS.INVALID_REQUEST, replay: false, release: null, evidence: null, evidenceHash: null };
  }
  const orderId = input.orderId.trim();

  const verification = await verifySettlement(input, reader);
  if (!verification.verified) {
    return {
      released: false,
      verified: false,
      reason: verification.reason,
      replay: false,
      release: null,
      evidence: verification.evidence,
      evidenceHash: verification.evidenceHash,
      checks: verification.checks,
    };
  }
  const { evidence } = verification;
  const evidenceId = `${evidence.network}:${evidence.txHash}`;
  const fingerprint = canonicalJson({ network: evidence.network, txHash: evidence.txHash, expected: evidence.expected });

  const use = ledger.claim({
    operationId: orderId,
    evidenceIds: [evidenceId],
    fingerprint,
    claimedAt: new Date(now()).toISOString(),
  });

  if (use === "duplicateEvidence") {
    return { released: false, verified: true, reason: REASONS.EVIDENCE_REUSED, replay: false, release: null, evidence, evidenceHash: verification.evidenceHash, checks: verification.checks };
  }
  if (use === "retryConflict") {
    return { released: false, verified: true, reason: REASONS.ORDER_CONFLICT, replay: false, release: null, evidence, evidenceHash: verification.evidenceHash, checks: verification.checks };
  }
  if (use === "retry") {
    const prior = ledger.get(orderId);
    if (prior?.release) {
      return { released: true, verified: true, reason: REASONS.OK, replay: true, release: prior.release, evidence: prior.evidence ?? evidence, evidenceHash: prior.evidenceHash ?? verification.evidenceHash, checks: verification.checks };
    }
    return { released: false, verified: true, reason: prior?.releaseError ?? REASONS.RELEASE_INCOMPLETE, replay: true, release: null, evidence: prior?.evidence ?? evidence, evidenceHash: prior?.evidenceHash ?? verification.evidenceHash, checks: verification.checks };
  }
  if (use !== "first-use") {
    return { released: false, verified: true, reason: REASONS.INCONCLUSIVE, replay: false, release: null, evidence, evidenceHash: verification.evidenceHash, checks: verification.checks };
  }

  // first-use: the settlement tx is now bound to this order. Release the RWA unit.
  let release;
  try {
    release = await releaser.release({
      orderId,
      network: evidence.network,
      to: evidence.settlement.from,
      settlementTxHash: evidence.txHash,
      amountStroops: evidence.settlement.amountStroops,
      evidenceHash: verification.evidenceHash,
    });
  } catch {
    ledger.complete(orderId, { releaseError: REASONS.RELEASE_FAILED });
    return { released: false, verified: true, reason: REASONS.RELEASE_FAILED, replay: false, release: null, evidence, evidenceHash: verification.evidenceHash, checks: verification.checks };
  }

  const bundle = { ...evidence, release };
  const evidenceHash = sha256Hex(canonicalJson(bundle));
  ledger.complete(orderId, {
    evidenceHash,
    release,
    evidence: bundle,
    completedAt: new Date(now()).toISOString(),
  });
  return { released: true, verified: true, reason: REASONS.OK, replay: false, release, evidence: bundle, evidenceHash, checks: verification.checks };
}
