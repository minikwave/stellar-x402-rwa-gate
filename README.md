# ReceiptGate — an x402 settlement evidence gate for tokenized-asset release on Stellar

An x402 payment notice is a claim, not a proof. ReceiptGate re-reads the Stellar ledger — transaction result, operation, auth entry, contract events and signature — before a shop releases the tokenized asset the payment was for, and binds that proof to exactly one order so the same settlement transaction cannot pay for a second one.

Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit) (Dec 2026). Testnet only. No payment is initiated by this code, and the tokenized asset in the demo is a **simulated** placeholder (see *What is real and what is simulated*).

**Reviewer guides**: [VERIFY.md](VERIFY.md) is a five-minute, command-by-command reproduction guide (tests → dry run → live read-only RPC check → HTTP API → on-chain links → `evidenceHash` recompute). [ARCHITECTURE.md](ARCHITECTURE.md) is the one-page architecture, trust boundary and design rationale.

**Links**: [Code (GitHub)](https://github.com/minikwave/stellar-x402-rwa-gate) · [Live demo](https://stellar-x402-rwa-gate-production.up.railway.app) · [Demo video (2:34, YouTube)](https://youtu.be/TYTN2pPU4U8)

## Additional testnet evidence

For a separate testnet experiment, see [Verify a self-issued RGTEST receipt](ANCHOR.md). The team created a Stellar Asset Contract, transferred 0.01 RGTEST, and recorded the resulting evidence digest in a classic Stellar transaction. The original public USDC examples and simulated TBL release remain unchanged.

## Who it is for

- **Shops and x402 resource servers** that sell a tokenized asset (a fund unit, a bond, a settlement receipt) over x402: the shop should not hand the asset over because a facilitator answered "settled" — it should read the ledger itself.
- **RWA issuers and agent marketplaces on Stellar** that need one settlement bound to one issuance, with an auditable evidence hash.
- **Anyone running an x402 paywall or facilitator** who wants a shop-side release gate it can call after settlement: one `POST /verify` or `POST /gate`.

It is a small Node service plus a library (no framework). The ledger reader and the release step are injected, so the gate can sit behind an existing x402 flow.

## Why

x402 facilitators on Stellar already execute `exact` payments: a client signs a Soroban authorization entry for `transfer(from, to, amount)` on a SEP-41 token, the facilitator sponsors the fee, submits the transaction and answers with a `SettlementResponse` (`{ success, transaction, network, payer }`).

The resource server then usually trusts that answer. But the thing being handed over — a tokenized fund unit, a bond, a settlement receipt — is not something the shop can take back. The shop itself should ask the ledger:

- Did the transaction really succeed, and was the inner (fee-bumped) transaction the successful one?
- Was it exactly one `transfer` on **our** asset contract, to **our** address, for **this** amount?
- Did the payer really authorize it (address-based auth entry, matching invocation, no sub-invocations, not expired)?
- Does the ledger's own `transfer` event agree?
- Has this transaction already been used for another order?

ReceiptGate answers those questions, turns the answers into a deterministic evidence bundle (`evidenceHash`), and releases `TBL` (demo) only when everything passes.

## How it works

```
agent client ── GET /api/rwa/order ───────────────▶ shop (existing x402 flow)
             ◀── 402 Payment Required (exact · stellar:testnet · USDC SAC · amount · payTo)
             ── PAYMENT-SIGNATURE (signed Soroban auth entry) ─▶ shop
shop ── facilitator /verify + /settle ─────────────▶ Soroban testnet tx (facilitator pays the fee)
shop ── POST /verify  { txHash, expected } ────────▶ ReceiptGate
ReceiptGate ── Soroban RPC getTransaction ─────────▶ resultXdr · envelopeXdr · resultMetaXdr
             └─ V0–V6 verdict + evidence bundle + evidenceHash
shop ── POST /gate  { orderId, txHash, expected } ─▶ ReceiptGate
             └─ V7 claim ledger → release TBL (simulated) → evidenceHash over bundle + release
```

### Verification rules

| Check | What is verified (from `getTransaction` XDR) | Failure reason |
| --- | --- | --- |
| V0 | request shape: 64-hex tx hash, contract address, payee/payer addresses, positive i128 amount, supported network (`stellar:testnet` / `stellar:pubnet`) | `invalid_request`, `unsupported_network` |
| V1 | transaction result is `txSuccess` (a fee-bump envelope's inner result is unwrapped first) | `tx_failed` |
| V2 | exactly one operation: `invokeHostFunction` → `invokeContract`, contract == expected asset, function `transfer`, 3 args, amount > 0 | `transfer_mismatch` |
| V3 | `to == payTo`, `amount == amountStroops`, `from == payer` (when a payer is supplied) | `payee_mismatch`, `amount_mismatch`, `payer_mismatch` |
| V4 | exactly one auth entry, `sorobanCredentialsAddress` or `…AddressV2`, authorizing address == `from`, root invocation is the same `transfer` with the same args, no sub-invocations, expiration ledger ≥ the ledger that applied the tx | `auth_mismatch` |
| V5 | exactly one `transfer` contract event from the asset contract, topics `[transfer, from, to(, asset)]`, amount == argument (i128 or SAC map `{amount, to_muxed_id?}`) | `event_mismatch` |
| V6 | authorization proven: the auth entry's ed25519 signature verifies over the Stellar auth preimage (legacy → `HashIdPreimageSorobanAuthorization`, V2 → `…WithAddress`, CAP-71); otherwise the asset must be a **Stellar Asset Contract** (`contractExecutableStellarAsset`), where the network itself enforced `from.require_auth()` | `auth_unproven` |
| V7 | the settlement tx is not already bound to another order (claim ledger: first-use / retry / duplicateEvidence / retryConflict) | `evidence_reused`, `order_conflict` |
| — | lookup did not land yet (no refund/re-pay; re-check the same hash later) | `pending_or_unknown`, `timeout`, `lookup_failed`, `invalid_receipt` |

V6 note: a SAC transfer that succeeded in the ledger necessarily passed `from.require_auth()`; a *custom* SEP-41 token might not call `require_auth()`, which is why a non-verifying signature is only accepted for a SAC (`proof: "sac-require-auth"`), never for a custom contract.

### Evidence bundle

`POST /verify` and `POST /gate` return a canonical-JSON evidence bundle hashed with SHA-256:

```json
{
  "format": "receiptgate-evidence/1",
  "rules": "receiptgate-stellar/0.1.0",
  "network": "stellar:testnet",
  "txHash": "975c162d…",
  "ledger": 6409716,
  "closeTime": "2026-12-24T00:30:38.000Z",
  "feeBump": true,
  "expected": { "assetContract": "CBIELTK6…", "payTo": "GBIJ27JR…", "amountStroops": "100000", "payer": "GDP6PHYI…" },
  "settlement": { "assetContract": "CBIELTK6…", "function": "transfer", "from": "GDP6PHYI…", "to": "GBIJ27JR…", "amountStroops": "100000", "operationCount": 1 },
  "auth": { "credentialType": "sorobanCredentialsAddressV2", "address": "GDP6PHYI…", "nonce": "6275031801773798366", "signatureExpirationLedger": 6409775, "proof": "ed25519" },
  "event": { "…decoded contract event (raw, via XDR toJson)…" },
  "verdict": { "verified": true, "reason": "ok", "checks": [ "…" ] },
  "release": { "asset": "TBL", "units": "1", "to": "GDP6PHYI…", "simulated": true, "onChain": false, "rwaTxHash": null, "simulatedRef": "sim-…" }
}
```

`evidenceHash = sha256(canonicalJson(bundle))`. A `ReceiptRegistry` contract that anchors this hash on Stellar is planned (stretch, not built yet).

## Reviewer quick path

| Guide | What it covers |
| --- | --- |
| [VERIFY.md](VERIFY.md) | Exact commands and expected output: `npm test` (28 pass), offline dry run (11/11 + deterministic S1 hash), live read-only RPC check, HTTP API with `curl`, the stellar.expert transaction links, and a one-liner that recomputes `evidenceHash`. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Trust boundary, component map, request flow (V0–V7), evidence bundle, design decisions, reason codes, and what is not built yet. |
| [Live demo](https://stellar-x402-rwa-gate-production.up.railway.app) | Railway deployment in **lookup mode** (read-only Soroban testnet RPC, release simulated). Check `GET /health` (`mode: "lookup"`), then press the pre-filled `POST /verify` on the demo page. `POST /gate` consumes the claim for the order you enter, so use `/verify` first. |
| [Demo video](https://youtu.be/TYTN2pPU4U8) | 2:34 walkthrough: `POST /verify` on the real testnet tx, the release gate (order-001 released, replay, order-002 `evidence_reused`), payee mismatch, and what is real vs simulated. |

## How to run

Requires Node.js ≥ 22.12. No secrets, no environment variables are required.

```sh
npm ci
npm test                          # 28 unit/integration tests, fully offline
npm run demo                      # 11-scenario release-gate dry run, offline (recorded fixtures)
node scripts/dry-run.mjs --live   # same + one read-only verification against Soroban testnet RPC
npm start                         # http://localhost:3000  (lookup mode: Soroban testnet RPC, read-only)
node server.mjs --demo            # http://localhost:3000  (demo mode: replays the recorded testnet tx, no network)
```

Expected results: `npm test` → `pass 28`; `npm run demo` → `SUMMARY: 11/11 scenarios matched` with S1 evidenceHash `838f4117cc10…`; `--live` → `LIVE result: verified=true reason=ok released=true ledger=6409716 proof=ed25519`. Then open <http://localhost:3000> and press **POST /verify** and **POST /gate** (the fields are pre-filled with the real testnet settlement).

Environment variables (all optional): `PORT` (default 3000), `SOROBAN_RPC_URL` (default public testnet RPC), `CLAIM_LEDGER_FILE` (default `data/claim-ledger.json`), `RAILWAY_GIT_COMMIT_SHA` (reported by `/health`).

### HTTP API

`POST /verify` — verify a settlement only.

```json
{ "network": "stellar:testnet", "txHash": "<64 hex>",
  "expected": { "assetContract": "C…", "payTo": "G…", "amountStroops": "100000", "payer": "G… (optional)" } }
```

`POST /gate` — verify, claim the tx for `orderId`, release TBL (simulated) and hash the bundle.

```json
{ "orderId": "order-001", "network": "stellar:testnet", "txHash": "<64 hex>",
  "expected": { "assetContract": "C…", "payTo": "G…", "amountStroops": "100000" } }
```

`GET /health` → `{ status, mode, network, rules, release: "simulated", commit }`.

| HTTP | reasons |
| --- | --- |
| 200 | `ok`, all `*_mismatch`, `tx_failed`, `auth_unproven`, `evidence_reused`, `order_conflict`, `release_failed`, `pending_or_unknown` |
| 400 | `invalid_request`, `unsupported_network` |
| 413 | request body over 16 KiB |
| 503 | `timeout`, `lookup_failed`, `invalid_receipt`, `inconclusive` |

A 503 / `pending_or_unknown` is **inconclusive**: re-check the same transaction hash later, never trigger another payment.

## What is real and what is simulated

| Part | Status |
| --- | --- |
| `verify-stellar.mjs` (V0–V6) | **Real**: verified against a real Stellar testnet transaction — `975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8` (ledger 6409716, 2026-12-24T00:30:38Z), a fee-bumped USDC SAC `transfer` with one `sorobanCredentialsAddressV2` auth entry whose ed25519 signature verifies (`proof: "ed25519"`). Live RPC dry run passes. |
| Soroban RPC reader | **Real**: `getTransaction` and `getLedgerEntries` on the public testnet RPC, read-only. |
| Claim ledger (V7) | **Real**: verification-core `createCaptureLedger`, persisted to JSON. |
| `TBL` release | **Simulated**: `createSimulatedRwaReleaser` returns `{ simulated: true, onChain: false, rwaTxHash: null, simulatedRef: "sim-…" }` and makes no network call. Deploying a testnet `TBL` SAC and transferring it needs testnet keys and is the next step. |
| 2nd testnet tx (TBL transfer) | Not yet — no on-chain RWA transaction exists yet. |
| `ReceiptRegistry` anchoring contract | Not built (stretch). |
| Live URL | **Live**: https://stellar-x402-rwa-gate-production.up.railway.app — Railway, lookup mode (read-only Soroban testnet RPC `getTransaction`; `GET /health` reports `mode: "lookup"`, `release: "simulated"`). The public testnet RPC keeps a 7-day window (120,960 ledgers); the verification subject `975c…` is a 2026-12-24 testnet tx, so once it falls outside that window the live lookup returns `pending_or_unknown` (503) by design. In that case run `node server.mjs --demo` locally (or use `npm run demo` / `--live` as in *How to run*) to replay the recorded testnet response offline. |
| Fixtures | Real testnet `getTransaction` responses (`fixtures/real/`), plus *synthetic mutations* of the real response used only to test negative paths. |

## Fixtures

- `fixtures/real/testnet-x402-style-settlement-975c162d.json` — real testnet tx, x402-style (fee bump, AddressV2 auth entry, `transfer(from, to, 100000)` on the testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`).
- `fixtures/real/testnet-usdc-direct-transfer-6747eee6.json` — real testnet USDC transfer submitted directly by the sender (`sorobanCredentialsSourceAccount`). It is not an x402 address-entry settlement, so V4 rejects it with `auth_mismatch` by design.
- Negative cases in tests / dry run are produced by decoding the real response (XDR → JSON), mutating one field and re-encoding. They are synthetic test inputs and are never presented as on-chain evidence.

How the two real transactions were found: `getEvents` on the USDC SAC contract, filtered to SEP-41 `transfer` events, then `getTransaction` for the hash.

## Relationship to earlier work (what is reused, what is new)

| Piece | Source |
| --- | --- |
| Verdict vocabulary (`ok` / `*_mismatch` / `tx_failed` / `pending_or_unknown` / `invalid_request`), HTTP layout, demo page tone | Reused from [minikwave/x402-evidence-check](https://github.com/minikwave/x402-evidence-check) (MIT, Base USDC) |
| Claim ledger semantics (`first-use` / `retry` / `duplicateEvidence` / `retryConflict`) | Vendored unmodified: `vendor/verification-core/capture-use.js` from [minikwave/verification-core](https://github.com/minikwave/verification-core) v0.2.0 (MIT) |
| Single-use receipt + digest-bound verdict (conceptual, no code shared) | Same pattern as my ERC-XXXX (verifiable-abstention) draft: enumerated verdict states, digest over a canonical evidence bundle, one-time consumption |
| Everything Stellar/Soroban | **New**: XDR decoding of envelope/result/meta, auth-entry inspection, ed25519 preimage verification, event matching, SAC executable lookup, RPC reader, release gate, fixtures, tests, server, demo page |

Compared with Rail402 / x402 facilitators / paywalls: facilitators *execute* payments and Rail402 *indexes* settlements. ReceiptGate is the shop-side **release gate**: it binds one settlement proof to one order (blocking reuse) and couples it to tokenized-asset issuance.

## Repository layout

```
ARCHITECTURE.md          trust boundary, components, request flow, design decisions, reason codes
VERIFY.md                command-by-command verification & reproduction guide for reviewers
src/verify-stellar.mjs   V0–V6 verification (pure, reader injected)
src/readers.mjs          Soroban RPC reader (read-only) + recorded reader
src/claim-ledger.mjs     V7 claim ledger (verification-core wrapper + JSON persistence)
src/release-gate.mjs     gate: verify → claim → simulated TBL release → evidenceHash
src/reasons.mjs           reason codes + HTTP status mapping
server.mjs               Node http server: /verify /gate /health /
public/index.html        demo page
scripts/dry-run.mjs      11-scenario dry run (+ --live)
fixtures/                real testnet responses + mutation helpers
test/                    node --test suites
vendor/verification-core vendored capture-use.js (MIT)
```

## Limits

- Finality: a successful `getTransaction` at ledger L is treated as settled; no extra confirmation depth is checked.
- Only `invokeContract(transfer)` settlements with a single operation are accepted (the x402 `exact` scheme shape).
- `stellar:pubnet` is accepted by the request parser but has not been exercised; this build targets testnet.
- Release is simulated; no token has been minted or transferred on-chain yet.

## License

MIT — see [LICENSE](LICENSE).
