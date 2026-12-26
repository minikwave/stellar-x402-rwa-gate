/**
 * V7 — evidence reuse guard.
 *
 * Wraps verification-core's createCaptureLedger (vendored, MIT) with an
 * optional JSON file so claims survive a process restart.
 *
 * One settlement tx can be bound to one order only:
 *   first-use        → new claim (orderId may now release)
 *   retry            → same order, same terms: idempotent replay, no second release
 *   duplicateEvidence→ the tx is already bound to another order: refuse
 *   retryConflict    → same order, different terms: refuse
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createCaptureLedger } from "../vendor/verification-core/capture-use.js";

export function createClaimLedger({ file = null } = {}) {
  const core = createCaptureLedger();
  let claims = []; // { operationId, evidenceIds, fingerprint, claimedAt, ... }

  if (file && existsSync(file)) {
    const stored = JSON.parse(readFileSync(file, "utf8"));
    claims = Array.isArray(stored.claims) ? stored.claims : [];
    for (const claim of claims) {
      core.claim({ operationId: claim.operationId, evidenceIds: claim.evidenceIds, fingerprint: claim.fingerprint });
    }
  }

  function persist() {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, claims }, null, 2) + "\n");
  }

  return {
    claim({ operationId, evidenceIds, fingerprint, claimedAt }) {
      const use = core.claim({ operationId, evidenceIds, fingerprint });
      if (use === "first-use") {
        claims.push({ operationId, evidenceIds, fingerprint, claimedAt });
        persist();
      }
      return use;
    },
    get(operationId) {
      return claims.find(claim => claim.operationId === operationId) ?? null;
    },
    complete(operationId, fields) {
      const claim = claims.find(item => item.operationId === operationId);
      if (!claim) return false;
      Object.assign(claim, fields);
      persist();
      return true;
    },
    claims() {
      return claims.map(claim => ({ ...claim }));
    },
  };
}
