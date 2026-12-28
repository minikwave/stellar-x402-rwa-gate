# AGENTS.md — ReceiptGate

Quick guide for automated agents that clone this repository to build and run it.

## Commands

```sh
npm ci
npm test                         # 28 tests, offline (recorded testnet fixtures + synthetic mutations)
node scripts/verify-anchor.mjs   # project-created testnet SAC and classic anchor, offline
node scripts/verify-anchor.mjs --live  # four read-only testnet RPC lookups
npm run demo                     # 11-scenario gate dry run, offline
node scripts/dry-run.mjs --live  # adds one read-only Soroban testnet RPC verification
npm start                        # http://localhost:3000 (Soroban testnet RPC read-only; release simulated)
node server.mjs --demo           # http://localhost:3000 (recorded fixture replay, no network)
```

Node.js ≥ 22.12 is required. No secrets or environment variables are needed. Optional: `PORT`, `SOROBAN_RPC_URL`, `CLAIM_LEDGER_FILE`, `RAILWAY_GIT_COMMIT_SHA`.

Expected: `npm test` → 28 pass. `npm run demo` → `SUMMARY: 11/11 scenarios matched` (S1 evidenceHash `838f4117cc10…`). See `ANCHOR.md` for the RGTEST run, `VERIFY.md` for the original USDC demo and `ARCHITECTURE.md` for the trust boundary.

## Ground rules

- This code never sends a transaction, never pays, never needs a private key. RPC calls are read-only (`getTransaction`, `getLedgerEntries`).
- Testnet only (`stellar:testnet`). `stellar:pubnet` is parsed but not exercised.
- The `TBL` release is **simulated** (`simulated: true`, `onChain: false`, `rwaTxHash: null`). Do not present it as an on-chain transfer.
- `fixtures/real/*.json` are real testnet `getTransaction` responses; negative-test mutations are synthetic and are not settlement evidence.
- 200 responses carry a verdict (`verified` boolean + `reason`); 400 = malformed request; 503 = inconclusive lookup (re-check the same tx hash, never pay again).

## Where things are

- `ARCHITECTURE.md` — trust boundary, components, request flow (V0–V7), design decisions, reason codes.
- `VERIFY.md` — command-by-command verification and reproduction guide with expected outputs.
- `src/verify-stellar.mjs` — V0–V6 verification (the core).
- `src/release-gate.mjs` — verify → claim (V7) → release → evidenceHash.
- `src/claim-ledger.mjs` + `vendor/verification-core/capture-use.js` — evidence reuse guard.
- `src/readers.mjs` — Soroban RPC reader and recorded reader.
- `test/`, `scripts/dry-run.mjs`, `fixtures/`.
