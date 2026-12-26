# Verification & reproduction guide

> For judges: every claim in the README can be checked from this repository in about five minutes.
> Nothing here costs money, needs an account, a wallet, a private key or an environment variable.
> For how the pieces fit together see [ARCHITECTURE.md](ARCHITECTURE.md).

Requirements: **Node.js ≥ 22.12** (`node -v`). The only dependency is `@stellar/stellar-sdk@17.5.0`
(pinned in `package-lock.json`). Only the last step touches the network, and it is read-only.

| Step | Command | Time | What it proves |
| --- | --- | --- | --- |
| 1 | `npm ci && npm test` | ~5 s | 23 unit/integration tests pass offline |
| 2 | `npm run demo` | ~1 s | 11 gate scenarios pass offline (fixture + synthetic mutations) |
| 3 | `node scripts/dry-run.mjs --live` | ~3 s | the same verification passes against the public Soroban testnet RPC |
| 4 | `node server.mjs --demo` + `curl` | ~1 min | the HTTP API and demo page: verify → release → replay → reuse refused |
| 5 | `npm start` + `curl` | ~10 s | lookup mode against the live testnet RPC, read-only |
| 6 | browser / `curl` | ~1 min | independent on-chain check of the evidence transaction + evidenceHash recompute |

## 1. Tests — `npm ci && npm test`

```sh
npm ci
npm test
```

Expected tail:

```
ℹ tests 23
ℹ pass 23
ℹ fail 0
```

- `test/verify-stellar.test.mjs` (10): the real testnet settlement verifies (`ok`, fee bump, AddressV2,
  `proof: ed25519`, ledger/timestamp); expectation mismatches (`payee_mismatch`, `payer_mismatch`,
  `amount_mismatch`, `transfer_mismatch`); 12 malformed requests (`invalid_request` /
  `unsupported_network`); lookup outcomes (`pending_or_unknown`, `tx_failed`, hash mismatch, `timeout`,
  `lookup_failed`, `invalid_receipt`); event mutations (`event_mismatch`, SAC map amount); auth mutations
  (`auth_mismatch`: missing / source-account / expired / changed root amount / sub-invocation / wrong
  authorization address); an invalid ed25519 signature falls back to `sac-require-auth` for a SAC but is
  `auth_unproven` for a custom token; a real direct USDC transfer is `auth_mismatch`.
- `test/claim-ledger.test.mjs` (2): first-use / retry / retryConflict / duplicateEvidence, JSON persistence.
- `test/release-gate.test.mjs` (7): first release and hash, idempotent replay, `evidence_reused`,
  `order_conflict`, denied verification consumes no claim, `release_failed` (no release on retry), empty
  orderId, and the simulated releaser never returns a 64-hex hash.
- `test/server.test.mjs` (4): `/health`, demo page, 404; `/verify`; `/gate` lifecycle; lookup timeout 503.

Tests run entirely on the recorded fixtures in `fixtures/real/` plus XDR-level synthetic mutations — no
network is used.

## 2. Offline dry run — `npm run demo`

```sh
npm run demo
```

Expected summary (and the deterministic release-bundle hash for scenario S1):

```
SUMMARY: 11/11 scenarios matched.
S1 evidenceHash (release bundle, deterministic): 838f4117cc10a3d74967d69bc699623a7ae57edc829df2a8939eb8c0a9331a9e
```

| Scenario | Verdict |
| --- | --- |
| S1 real testnet settlement → release (simulated TBL) | `ok` · verified · released · hash `838f4117cc10…` |
| S2 same order replay → idempotent, no second release | `ok` · replay · same hash |
| S3 same tx, another order → `evidence_reused` | verified · not released |
| S4 wrong payee expectation → `payee_mismatch` | not verified |
| S5 amount off by one stroop → `amount_mismatch` | not verified |
| S6 event amount tampered (synthetic meta) → `event_mismatch` | not verified |
| S7 auth entry expired before tx ledger (synthetic) → `auth_mismatch` | not verified |
| S8 transaction result txFailed (synthetic) → `tx_failed` | not verified |
| S9 tx not found yet → `pending_or_unknown` | not verified (inconclusive: re-check the same hash) |
| S10 real direct transfer (source-account auth, not x402) → `auth_mismatch` | not verified |
| S11 custom token + bad ed25519 signature (synthetic) → `auth_unproven` | not verified |

S1–S5, S9 and S10 come from the real testnet responses; S6–S8 and S11 are synthetic mutations of the real
response used only as test inputs (see `fixtures/README.md`).

## 3. Live read-only check — `node scripts/dry-run.mjs --live`

```sh
node scripts/dry-run.mjs --live
```

Runs scenarios 1–11 as above and then, against `https://soroban-testnet.stellar.org` (public testnet RPC,
`getTransaction` only — read-only, no transaction is signed or sent):

```
LIVE (read-only) — Soroban testnet RPC https://soroban-testnet.stellar.org
LIVE tx 975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8
LIVE result: verified=true reason=ok released=true ledger=6409716 proof=ed25519
LIVE evidenceHash: cfdc91227924ebdbe5683e4851e624779a640b5d14db042ed63523542b638783
```

(Exit code 0 when all 11 scenarios and the live check pass.) `LIVE evidenceHash` is for order id
`dryrun-live-001` and includes the simulated release; it is deterministic for the same RPC response.

## 4. HTTP server — demo mode (`node server.mjs --demo`)

Demo mode replays the recorded real testnet transaction and never calls the network. Start it, then use
the page at <http://localhost:3000> (fields pre-filled with the real testnet settlement; buttons
**POST /verify** and **POST /gate**) or the same calls with `curl`:

```sh
node server.mjs --demo &
curl -s localhost:3000/health
```

```json
{"status":"ok","mode":"demo","network":"stellar:testnet","rules":"receiptgate-stellar/0.1.0","release":"simulated","commit":null}
```

**Verify only** — a real testnet x402-style settlement (fee-bumped USDC SAC transfer, AddressV2 auth entry):

```sh
curl -s localhost:3000/verify -H 'content-type: application/json' -d '{
  "txHash":"975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8",
  "network":"stellar:testnet",
  "expected":{
    "assetContract":"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    "payTo":"GBIJ27JR4P2SNCLN55UA2XWWMTHM6YMUWGRXBLQ5B57QQGJCS3EVVYVF",
    "amountStroops":"100000",
    "payer":"GDP6PHYIQFIGG5NKIONS6CMAXGUHMPYFCQKEBS3YXGJM6ISGQAGN344O"
  }}' | python3 -m json.tool | head -40
```

Expect HTTP 200, `"verified": true`, `"reason": "ok"`, 24 `checks` (all `PASS`, from `V0.request` to
`V6.authorizationProven`), `evidence.auth.proof: "ed25519"`, `evidence.ledger: 6409716`,
`evidence.closeTime: "2026-12-24T00:30:38.000Z"`, and

```
evidenceHash 830209db992641e85219cbf893db6c3ecd474971797594642744ab039edbebd0
```

**Gate + release (simulated)** — binds the transaction to `order-001`:

```sh
curl -s localhost:3000/gate -H 'content-type: application/json' -d '{
  "orderId":"order-001",
  "txHash":"975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8",
  "network":"stellar:testnet",
  "expected":{
    "assetContract":"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    "payTo":"GBIJ27JR4P2SNCLN55UA2XWWMTHM6YMUWGRXBLQ5B57QQGJCS3EVVYVF",
    "amountStroops":"100000"
  }}'
```

Expect `"released": true`, `"reason": "ok"`, `"replay": false`, `evidenceHash`
`14e04eb05fa259d2fb3b61bab3f9a071973fa4c459e36e31faee4e2ab633ff9e`, and a release object that says
plainly it is simulated:

```json
{"asset":"TBL","units":"1","to":"GDP6PHYIQFIGG5NKIONS6CMAXGUHMPYFCQKEBS3YXGJM6ISGQAGN344O",
 "simulated":true,"onChain":false,"rwaTxHash":null,"simulatedRef":"sim-c659c6cbe1b5b597",
 "note":"Simulated TBL release. No Stellar transaction was submitted."}
```

**Replay of the same order** returns `"released": true`, `"replay": true` and the same `evidenceHash`
(no second release). **Another order with the same tx** returns

```
HTTP 200  released:false  verified:true  reason:"evidence_reused"
```

**Wrong payee** (another valid testnet address, e.g. `GBKYKGABDC4GYFRIM7ECUFWJ3KBRJZ4T7EG2LSRV762KHITS3WMSSEQS`)
returns HTTP 200 `"verified": false`, `"reason": "payee_mismatch"`. **Amount off by one** →
`amount_mismatch`. A malformed request (bad hash, bad address, non-positive amount) → HTTP 400
`invalid_request`; a body over 16 KiB → `413`; an RPC timeout → `503` `timeout`.

`POST /gate` stores claims in an in-memory ledger in demo mode (nothing is written to disk).

## 5. HTTP server — lookup mode (`npm start`)

```sh
npm start            # http://localhost:3000 — queries the public Soroban testnet RPC (read-only)
```

The same two curl calls work against the live RPC (`getTransaction`, and `getLedgerEntries` only if the
ed25519 proof needs the SAC fallback). `/health` reports `"mode": "lookup"`. Lookup mode persists claims
to `data/claim-ledger.json` (gitignored; delete it to reset). This mode needs outbound HTTPS to
`https://soroban-testnet.stellar.org`; set `SOROBAN_RPC_URL` to override.

## 6. Independent checks

**On-chain** — the evidence transaction is an ordinary public testnet transaction:

- <https://stellar.expert/explorer/testnet/tx/975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8>
  (Successful · ledger 6409716 · processed 2026-12-24 00:30:38 UTC · fee-bumped: fee source `GDSB5R…IESI24`,
  inner tx invoking `CBIELTK6…DAMA transfer(GDP6…344O, GBIJ…VYVF, 100000i128)`).
- <https://stellar.expert/explorer/testnet/tx/6747eee64624789b130ce1e2ad938d10e7b98cfb665a23c9af7f0ff130880d53>
  (the direct USDC transfer ReceiptGate refuses: submitted by its sender with source-account credentials,
  so there is no x402 address auth entry → `auth_mismatch`).
- Raw JSON-RPC:

```sh
curl -s https://soroban-testnet.stellar.org -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":{"hash":"975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8"}}' \
  | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(r["status"], r["ledger"], r["txHash"], r["feeBump"])'
```

```
SUCCESS 6409716 975c162dd330fd47183028255a9f00a028a195da6d3f49fb64ffa7d6ea728ab8 True
```

This is the raw `envelopeXdr` / `resultXdr` / `resultMetaXdr` that `verify-stellar.mjs` decodes — no
facilitator and no API of ours sits between them and the verifier.

**Recompute the evidenceHash** — save any `/verify` response to `verify.json`, then:

```sh
node --input-type=module -e '
import fs from "node:fs";
import { canonicalJson, sha256Hex } from "./src/canonical.mjs";
const r = JSON.parse(fs.readFileSync("verify.json", "utf8"));
console.log("recomputed:", sha256Hex(canonicalJson(r.evidence)));
console.log("returned:  ", r.evidenceHash);
'
```

The two lines are identical. The same check applies to a `/gate` response: its `evidence` already includes
the `release` object and its `evidenceHash` is the hash over that bundle.

**Why the two hashes differ** — the `/verify` hash covers the verification bundle
(`830209db…bebd0`); the `/gate` hash covers the same bundle plus the `release` object and therefore
its `simulatedRef`, which depends on the order id (`14e04eb0…ff9e` for `order-001`).

## 7. Things a judge should NOT expect (honest list)

- **No on-chain TBL transfer.** `TBL` is released only by `createSimulatedRwaReleaser`:
  `simulated: true`, `onChain: false`, `rwaTxHash: null`, `simulatedRef: "sim-…"` (16 hex chars — never a
  64-hex transaction hash). No testnet key exists in this repository and no transaction is sent.
- **The evidence transactions were not sent by this project.** They are two real transactions observed on
  Stellar testnet via public RPC (`fixtures/real/`, fetched 2026-12-26) and used as the verification
  subject, as the README says. Transactions created by this project are the next milestone.
- **`ReceiptRegistry` anchoring is not built.** `evidenceHash` is ready to anchor; the contract is a
  planned stretch.
- **`stellar:pubnet` is parsed, not exercised.** This build targets testnet.
- **Synthetic negatives are synthetic.** S6–S8 and S11 in the dry run, and the mutation-based tests, alter
  a real response's XDR on purpose. They are test inputs, not on-chain evidence.
