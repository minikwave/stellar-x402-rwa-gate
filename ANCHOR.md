# Verify a self-issued RGTEST receipt

On December 28, 2026, we created a Stellar testnet asset with three disposable accounts funded through Friendbot. The issuer paid testnet fees. The payer authorized a Soroban transfer to a different recipient. We verified the receipt, then recorded its digest in a second transaction. This separate exercise used test assets only. The original USDC observations belong to third parties.

## Check the result

Use Node.js 22.12 or later. The included verifier only reads data.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node scripts/verify-anchor.mjs
node scripts/verify-anchor.mjs --live
npm test
```

The first check replays [saved testnet responses](fixtures/real/testnet-rgtest-anchor.json). The live check retrieves all four transactions from the public testnet RPC. An expired or missing RPC record stops the live check. Testnet history can disappear, so offline agreement alone cannot establish ledger inclusion.

| Step | Ledger | Horizon transaction |
| --- | ---: | --- |
| Create accounts and trustlines, issue 1 RGTEST | 6482902 | [f83fb9a9](https://horizon-testnet.stellar.org/transactions/f83fb9a93ddbc861dbf057bde794b957ad78af7e6b70c4adfc8839594d0ebf70) |
| Deploy the standard Stellar Asset Contract | 6482903 | [3de46192](https://horizon-testnet.stellar.org/transactions/3de46192bdb0b1b4cc9da06d1b7876f7eb997228f9b66dcb1a546cfe4c2b374c) |
| Transfer 100000 stroops (0.01 RGTEST) | 6482904 | [dd0c169b](https://horizon-testnet.stellar.org/transactions/dd0c169b9b59b99ddfeca118dfbbbc0216f36c3657d0e00f9532d67bd6c583e7) |
| Commit the receipt digest | 6482905 | [e7dcef76](https://horizon-testnet.stellar.org/transactions/e7dcef7658bf63e269fc5018cd9130382b721a23ff5a94664d7634768f2f6630) |

The network-derived SAC ID is `CD63KBTHBSFVJVNT7AS5SN527K7M3H5ZDZZARQWMBMOJRW5J5IQZ3DGM`. The deployment uses Stellar's built-in asset executable. We deployed no custom Wasm. The transaction demonstrates address-based authorization compatible with the settlement verifier. It does not establish an HTTP purchase or a live x402 facilitator session. TBL release remains simulated.

## What the digest binds

1. Recompute testnet transaction hashes and inspect successful results, issuer, asset creation and the returned contract address. The live comparison checks execution metadata including operation events. It omits only V4 diagnostic events because one deployment diagnostic varied across RPC reads.
2. Run the existing V0–V6 verifier against the transfer and the bundled order expectations. The payer's authorization must verify with Ed25519. Compute SHA-256 over the canonical settlement evidence before any release or claim.
3. Verify that the issuer's transaction carries the same 32 bytes in its hash memo and its sole `manageData` operation. The key `rg:v1:dd0c169b9b59b99ddfeca118` uses a transfer hash prefix for lookup. The digest covers the full transfer hash.

Expected digest: `c10b91772c83e14258e241a64d0126a7edd2eaa3500f5e58ed41adfa25ccb468`. Both `memoMatches` and `dataMatches` should be true. Account data can be changed later. The verifier checks the historical write. This public commitment provides no confidentiality, independent order attestation, or guarantee of asset delivery.
