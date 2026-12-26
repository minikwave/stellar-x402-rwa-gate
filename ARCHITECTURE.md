# Architecture — ReceiptGate

> One page for reviewers: what the pieces are, which way data flows, where the trust boundary is,
> and which failures are refused. For the command-by-command walkthrough see [VERIFY.md](VERIFY.md).

## The idea in one paragraph

An x402 facilitator executes a payment on Stellar and returns a `SettlementResponse`. ReceiptGate does not
believe that answer. It is handed only `{ txHash, expected: { assetContract, payTo, amountStroops, payer? } }`
and re-reads the transaction from Soroban RPC (`getTransaction`), decoding the ledger's own
`envelopeXdr`, `resultXdr` and `resultMetaXdr`. When every check passes (V0–V6) it produces a deterministic,
hashable **evidence bundle**; the release gate (V7) binds that bundle's transaction to exactly one `orderId`
in a **claim ledger**, so a settlement transaction can release a tokenized asset once and never again.
Only then is the shop's release step called (in this build: a **simulated** `TBL` release).

## Trust boundary

```
                 (untrusted claim)                        (source of truth)
  facilitator ── SettlementResponse ──▶ shop ──▶ ReceiptGate ──▶ Soroban RPC (read-only)
                                            │                    getTransaction, getLedgerEntries
                                            │
                                            ├─ claim ledger (local JSON): one tx ↔ one order
                                            └─ releaser (injected): simulated TBL release

  ReceiptGate itself: no private keys, no signing, no transaction submission, no payment.
```

- **Input** is a claim: a tx hash and the terms this order is supposed to have paid. Nothing in the request can
  make the verifier pass — every fact is re-derived from XDR that came back from the RPC.
- **Lookup** is a single injected `reader` (`src/readers.mjs`). The only external call in the system is
  `getTransaction` plus, only when needed for V6, `getLedgerEntries` to classify a contract instance as
  `stellarAsset` or `wasm`. Both are read-only JSON-RPC calls to the public Soroban testnet RPC (9 s timeout).
- **Release** is an injected `releaser`. The shipped one is `createSimulatedRwaReleaser` — no network call, no
  on-chain hash (see *Simulated release* below). A real releaser can be dropped in without touching the
  verifier or the gate.
- The **reader and releaser are injectable**, which is why the whole verification suite runs offline against
  recorded fixtures (`createRecordedReader`) and why the HTTP server has a `--demo` mode that never touches
  the network.

## Components

| File | Responsibility | I/O |
| --- | --- | --- |
| `src/verify-stellar.mjs` | **Core verifier** — `verifySettlement(input, reader)`. V0–V6. Pure logic; the reader is passed in. | RPC via `reader.getTransaction` / `getContractExecutable` |
| `src/readers.mjs` | `createRpcReader` (live Soroban RPC, JSON-RPC 2.0, 9 s timeout) and `createRecordedReader` (fixture replay). | `getTransaction`, `getContractExecutable` |
| `src/canonical.mjs` | `canonicalJson` (sorted object keys, ordered arrays, BigInt → decimal string, `undefined` members dropped, Date → ISO) and `sha256Hex`. | pure |
| `src/reasons.mjs` | The reason-code vocabulary and the HTTP status mapping (200 verdict / 400 malformed / 413 too large / 503 inconclusive). | pure |
| `src/claim-ledger.mjs` | V7 — `createClaimLedger({ file })`: wraps vendored verification-core `createCaptureLedger` and persists claims to JSON. | local file (optional) |
| `src/release-gate.mjs` | `releaseGate(input, { reader, releaser, ledger, now })` — verify → claim → release → re-hash bundle with release. Also `createSimulatedRwaReleaser`. | uses reader / ledger / releaser |
| `server.mjs` | `node:http` server: `GET /`, `GET /health`, `POST /verify`, `POST /gate`. `--demo` = recorded fixture; default = lookup mode (RPC). 16 KiB body cap. | HTTP |
| `public/index.html` | Demo page: the fields are pre-filled with a real testnet settlement; buttons call `/verify` and `/gate` and show the verdict + full JSON. | browser |
| `scripts/dry-run.mjs` | 11-scenario gate dry run over recorded fixtures; `--live` adds one read-only verification against the public testnet RPC. | CLI |
| `fixtures/` | Two real testnet `getTransaction` responses + XDR→JSON→mutate→re-encode helpers for synthetic negative inputs (`fixtures/index.mjs`). | test tooling |
| `vendor/verification-core/capture-use.js` | Unmodified MIT copy (v0.2.0): `createCaptureLedger` — first-use / retry / duplicateEvidence / retryConflict. | pure |
| `test/*.test.mjs` | 23 `node --test` tests (verify 10 · claim-ledger 2 · release-gate 7 · server 4). | offline |

Dependency direction is strictly one way:

```
server.mjs ──▶ release-gate.mjs ──▶ verify-stellar.mjs ──▶ canonical.mjs, reasons.mjs
                    │                     └──▶ reader (injected)
                    ├──▶ claim-ledger.mjs ──▶ vendor/verification-core/capture-use.js
                    └──▶ releaser (injected)
scripts/dry-run.mjs ──▶ the same modules + fixtures/
```

## Request flow

```
POST /verify  { network, txHash, expected }
   │
   ├─ V0  parse request  (64-hex hash, contract id, address, positive i128, network)
   ├─ reader.getTransaction(txHash)
   │      NOT_FOUND / null ─▶ pending_or_unknown      FAILED ─▶ tx_failed
   │      hash mismatch    ─▶ lookup_failed           bad XDR ─▶ invalid_receipt
   ├─ V1  result is txSuccess (fee-bump → inner result unwrapped); envelope decoded
   ├─ V2  exactly 1 operation: invokeHostFunction → invokeContract(expected asset, "transfer", 3 args, amount > 0)
   ├─ V3  to == payTo · amount == amountStroops · from == payer (if supplied)
   ├─ V4  exactly 1 auth entry, Address or AddressV2, address == from, root invocation == same transfer,
   │      no sub-invocations, signatureExpirationLedger ≥ tx ledger
   ├─ V5  exactly 1 `transfer` event from the asset contract, topics [transfer, from, to(, asset)],
   │      amount == argument (bare i128 or SAC map {amount, to_muxed_id?})
   └─ V6  proof: ed25519 signature over the Stellar auth preimage verifies for the credential address,
          else the asset must be a Stellar Asset Contract (the network enforced from.require_auth())
                    │
                    ▼
        verdict { verified, reason, checks[] }  +  evidence bundle  +  evidenceHash = sha256(canonicalJson(evidence))

POST /gate  { orderId, network, txHash, expected }
   │
   ├─ same verification (V0–V6) — a failed verification consumes no claim and releases nothing
   ├─ V7  claim ledger keyed by evidenceId = "<network>:<txHash>", fingerprint = canonicalJson({network, txHash, expected})
   │        first-use        → proceed
   │        retry (same order, same terms) → idempotent replay: prior result, no second release
   │        duplicateEvidence (tx already bound to another order) → 200 · evidence_reused · not released
   │        retryConflict (same order, different terms)            → 200 · order_conflict  · not released
   ├─ releaser.release({ orderId, network, to: settlement.from, settlementTxHash, amountStroops, evidenceHash })
   │        error → release_failed (claim kept without a release; a retry will not re-release)
   └─ evidenceHash = sha256(canonicalJson({ ...evidence, release })); ledger.complete(orderId, …)
```

HTTP status is decided by the reason, not by the verdict: every definitive verdict (pass **or** denial —
including `evidence_reused`, `auth_mismatch`, `tx_failed`) is `200` with `verified: false` and a reason.
Only a malformed request is `400`/`413`, and only an inconclusive lookup (`timeout`, `lookup_failed`,
`invalid_receipt`, `inconclusive`) is `503` — in which case the caller should re-check the **same** tx hash
later and never trigger another payment.

## Evidence bundle

`POST /verify` and `POST /gate` both return the bundle and its hash.

| Field | Meaning |
| --- | --- |
| `format`, `rules` | `receiptgate-evidence/1`, `receiptgate-stellar/0.1.0` |
| `network`, `txHash`, `ledger`, `closeTime`, `feeBump` | where and when it settled on the ledger |
| `expected` | the terms the shop asked for (`assetContract`, `payTo`, `amountStroops`, `payer?`) |
| `settlement` | what the transaction actually invoked: asset contract, function `transfer`, `from`, `to`, `amountStroops`, `operationCount` |
| `auth` | credential type (`sorobanCredentialsAddress` / `…AddressV2`), address, nonce, `signatureExpirationLedger`, `proof` (`ed25519` or `sac-require-auth`) |
| `event` | the decoded `transfer` contract event, raw XDR → JSON |
| `verdict` | `{ verified, reason, checks[] }` — every check id with `PASS`/`FAIL` and detail |
| `release` (gate only) | `{ asset: "TBL", units: "1", to, simulated: true, onChain: false, rwaTxHash: null, simulatedRef: "sim-…" }` |

`evidenceHash = sha256(canonicalJson(bundle))`. Canonical JSON sorts object keys and keeps arrays in order,
so anyone can recompute the same 64-hex digest from the returned JSON. The `verdict` is inside the bundle,
which makes a denial's reasoning auditable too.

## Design decisions worth knowing

| Decision | Why |
| --- | --- |
| **Re-read the ledger instead of trusting the facilitator** | The release is irreversible; a `SettlementResponse` is a claim by a third party. ReceiptGate asks the ledger itself and re-derives result, operation, auth entry, event and signature. |
| **Verify the ed25519 signature directly (V6)** | A custom SEP-41 token's `transfer` might not call `from.require_auth()`; without a signature check anyone could put another address in `from`. The verifier rebuilds the Stellar auth preimage (`buildAuthorizationEntryPreimage`: legacy `HashIdPreimageSorobanAuthorization`, AddressV2 `…WithAddress`, CAP-71), hashes it, and checks the signature belongs to the credential address. |
| **SAC fallback only for Stellar Asset Contracts** | For a SAC the network itself ran `from.require_auth()` before `txSuccess`, so a succeeding SAC transfer is proven even when the signature is not a plain ed25519 pair (e.g. contract signers). The fallback asks `getLedgerEntries` whether the contract instance executable is `contractExecutableStellarAsset`; a custom (`wasm`) contract gets no fallback (`auth_unproven`). |
| **Address-based credentials only (V4)** | The x402 `exact` scheme on Stellar uses a client-signed `sorobanCredentialsAddress`/`AddressV2` auth entry. A `sorobanCredentialsSourceAccount` transfer (sender submits directly) is refused with `auth_mismatch` — demonstrated on a real testnet direct transfer. |
| **Expiry is `signatureExpirationLedger ≥ tx ledger`** | Soroban's meaning: the authorization must still be valid at the ledger that applied the transaction. (x402 specs also cap the expiration at currentLedger + timeout.) |
| **One operation, one auth entry, one event** | The `exact` settlement shape; anything else (batch, sub-invocations, second transfer) is not the payment this order is for. |
| **Claim ledger keyed by `network:txHash`** | A settlement receipt is single-use across orders. Idempotent retries of the *same* order return the prior result without releasing twice; a different order is `evidence_reused`; the same order with changed terms is `order_conflict`. The claim is written only after verification passes, and a denied verification consumes nothing. |
| **Simulated release never looks on-chain** | `createSimulatedRwaReleaser` returns `simulated: true`, `onChain: false`, `rwaTxHash: null` and a `simulatedRef` of `"sim-" + 16 hex of a domain-separated SHA-256` — deliberately not a 64-hex transaction hash, so it cannot be mistaken for on-chain evidence. |
| **Deterministic hashing (`canonicalJson`)** | Same input, same bytes, same digest — the dry run asserts a fixed `evidenceHash`, and a bundle can be re-hashed by a judge with any SHA-256 tool. |
| **Fail-closed and bounded** | Every check must pass for `verified: true`; request bodies over 16 KiB are `413`; RPC calls abort at 9 s → `503`; an unknown internal error is `503 inconclusive`, never a release. |

## Reason codes

| Check | Reason on failure | HTTP |
| --- | --- | --- |
| V0 request | `invalid_request`, `unsupported_network` | 400 |
| lookup | `pending_or_unknown` (NOT_FOUND / not yet), `tx_failed` (status FAILED), `lookup_failed`, `timeout`, `invalid_receipt`, `inconclusive` | 200 / 200 / 503 / 503 / 503 / 503 |
| V1 | `tx_failed`, `invalid_receipt` | 200 / 503 |
| V2 | `transfer_mismatch` | 200 |
| V3 | `payee_mismatch`, `amount_mismatch`, `payer_mismatch` | 200 |
| V4 | `auth_mismatch` | 200 |
| V5 | `event_mismatch` | 200 |
| V6 | `auth_unproven` | 200 |
| V7 | `evidence_reused`, `order_conflict`, `release_failed`, `release_incomplete` | 200 |
| body | > 16 KiB → `invalid_request` | 413 |

## What is not in this build

- **On-chain `TBL` release** — `TBL` is released by the simulated releaser; no testnet transaction is submitted
  by this code and no key is held.
- **`ReceiptRegistry` anchoring contract** — the `evidenceHash` is designed to be anchored on Stellar; the
  contract is not written yet (stretch).
- **`stellar:pubnet`** — accepted by the request parser (correct network passphrase for signature preimages)
  but not exercised; this build targets testnet.
- **Finality depth** — a successful `getTransaction` at ledger L is treated as settled; no extra confirmation
  depth is checked.
- **x402 client / facilitator middleware** — ReceiptGate is the layer *after* settlement; it takes a tx hash
  and expected terms, so the x402 402-to-settle flow is the shop's existing stack.

## Roadmap (in order)

1. Create testnet keys, a `TBL` Stellar Asset Contract and a real `releaser` that submits `TBL` SAC `transfer`
   only after `verified` (keys from the environment / deployment secrets, never in the repo).
2. Deploy this server (Railway `Dockerfile` is included) for a live link.
3. `ReceiptRegistry` Soroban contract: `record(order_id, evidence_hash)` + `get(evidence_hash)`.
4. Exercise `stellar:pubnet`.
