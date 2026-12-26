# NOTICE — verification-core (vendored, unmodified)

`capture-use.js` is copied, unmodified, from:

- Repository: https://github.com/minikwave/verification-core
- Package: `@minikwave/verification-core` v0.2.0
- File: `src/capture-use.js`, `LICENSE`
- Author: Blockwave Labs / Minik Kim
- License: MIT License (see `LICENSE`)

Only the claim ledger (`createCaptureLedger`) is reused here: it gives the
first-use / retry / duplicateEvidence / retryConflict semantics that stop one
settlement transaction from being bound to two different orders.
