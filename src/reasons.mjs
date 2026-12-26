/**
 * Verdict reason codes. One `verified` boolean plus one of these codes —
 * the same five-state vocabulary used by the earlier x402-evidence-check
 * (ok / *_mismatch / tx_failed / pending_or_unknown / invalid_request),
 * extended for Soroban authorization, events and evidence reuse.
 */
export const REASONS = Object.freeze({
  OK: "ok",
  INVALID_REQUEST: "invalid_request",
  UNSUPPORTED_NETWORK: "unsupported_network",
  TX_FAILED: "tx_failed",
  TRANSFER_MISMATCH: "transfer_mismatch",
  PAYEE_MISMATCH: "payee_mismatch",
  AMOUNT_MISMATCH: "amount_mismatch",
  PAYER_MISMATCH: "payer_mismatch",
  AUTH_MISMATCH: "auth_mismatch",
  EVENT_MISMATCH: "event_mismatch",
  AUTH_UNPROVEN: "auth_unproven",
  EVIDENCE_REUSED: "evidence_reused",
  ORDER_CONFLICT: "order_conflict",
  RELEASE_FAILED: "release_failed",
  RELEASE_INCOMPLETE: "release_incomplete",
  PENDING_OR_UNKNOWN: "pending_or_unknown",
  TIMEOUT: "timeout",
  LOOKUP_FAILED: "lookup_failed",
  INVALID_RECEIPT: "invalid_receipt",
  INCONCLUSIVE: "inconclusive",
});

const BAD_REQUEST = new Set([REASONS.INVALID_REQUEST, REASONS.UNSUPPORTED_NETWORK]);
const INCONCLUSIVE = new Set([
  REASONS.TIMEOUT,
  REASONS.LOOKUP_FAILED,
  REASONS.INVALID_RECEIPT,
  REASONS.INCONCLUSIVE,
]);

/** HTTP status for a verdict. Verdicts (including denials) are 200; only malformed input and inconclusive lookups get 4xx/503. */
export function httpStatusFor(reason) {
  if (BAD_REQUEST.has(reason)) return 400;
  if (INCONCLUSIVE.has(reason)) return 503;
  return 200;
}
