# Fixtures

## Project-created testnet run

The [RGTEST record](real/testnet-rgtest-anchor.json) contains four testnet RPC receipts captured on December 28, 2026 from the project's own experiment. See [the provenance and verifier](../ANCHOR.md). The synthetic changes used by the anchor tests stay in memory.

## Earlier public USDC observations

`real/` holds **real Stellar testnet** `getTransaction` responses fetched on 2026-12-26 from
`https://soroban-testnet.stellar.org` (JSON-RPC `getTransaction`). Only the fields the verifier
reads are kept (`status`, `txHash`, `applicationOrder`, `feeBump`, `ledger`, `createdAt`,
`envelopeXdr`, `resultXdr`, `resultMetaXdr`); the RPC response also carries `events`,
`diagnosticEventsXdr` and ledger bookkeeping fields, which are omitted.

| File | What it is | Expected outcome |
| --- | --- | --- |
| `real/testnet-x402-style-settlement-975c162d.json` | tx `975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8`, ledger 6409716, 2026-12-24T00:30:38Z. Fee-bumped Soroban call of testnet USDC SAC `transfer(from, to, 100000)` with one `sorobanCredentialsAddressV2` auth entry (client-signed auth entry, facilitator pays the fee) — the x402 `exact` settlement shape. | `verified: true`, `reason: "ok"`, `auth.proof: "ed25519"` |
| `real/testnet-usdc-direct-transfer-6747eee6.json` | tx `6747eee64624789b130ce1e2ad938d10e7b98cfb665a23c9af7f0ff130880d53`, ledger 6449643. USDC SAC transfer submitted directly by the sender (`sorobanCredentialsSourceAccount`, no fee bump). | `verified: false`, `reason: "auth_mismatch"` (V4: not an address-based x402 auth entry) |

How they were found: JSON-RPC `getEvents` on the testnet USDC SAC contract, filtered to SEP-41
`transfer` events, then `getTransaction` for each hash.

## Synthetic mutations

Negative cases (tests and `scripts/dry-run.mjs`) start from the real response, decode the XDR to
JSON (`toJson`), change one field and re-encode (`fromJson(...).toXdr("base64")`). The mutated
XDR is **synthetic**: it exists only as a unit-test input and is never presented as on-chain
evidence. Mutations cover: `txFailed` result, event amount / event removed / event topic,
expired auth entry, missing auth entry, source-account credentials, changed root invocation
amount, sub-invocation added, invalid ed25519 signature (SAC fallback vs custom-token
`auth_unproven`), map-encoded SAC event amount (`{amount, to_muxed_id?}`).

`fixtures/index.mjs` contains the loaders and mutation helpers (test/dry-run tooling only).
