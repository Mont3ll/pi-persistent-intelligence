# External PR81 campaign gate

Keep scripts/r4-pr81-owner-gate.mjs outside the frozen consumer. This is an operator tool for two pinned proposal files only. It has no CLI dispatch or host registration. The operator controls the machine and can invoke PR81 directly. This gate cannot constrain an untrusted operator or enforce billing.

Use the exact archived proposal bytes. Pass preflight(kind, files) the kind typed or canonical and paths named proposal, inventory and corpus. Launch via the frozen Bun runtime with a clean isolated environment, no auto-install, no preload, verified inventory and a separately verified gate checksum. Preflight checks the consumer and Nix closure inventory, rebuilds the manifest and requires an empty private registry. Independently verify the ledger location and retain a separate copy of all evidence. The inventory assumes stable filesystem custody during the check and run.

For offline signature tests only, run node verification/r4-pr81-owner-gate.mjs with the directory containing both extracted proposal JSON files. The test keys are ephemeral and must never be enrolled. No actual owner approval is created.

## Trust and unresolved prerequisites

Before real use an owner must independently authenticate and enroll the lowercase SHA-256 of an Ed25519 SPKI DER public key in the reviewed launcher outside the approval bundle. Keep the private key entirely with the owner. Never use a key supplied by an agent as an owner key. A submitted public PEM is verified against the enrolled pin. A second independent review must cover the launcher, gate bytes and exact invocation. No trusted key or launcher is enrolled by this change.

The signed decision is the exact UTF-8 JSON.stringify encoding of the expected object in verifyDecision in that order, with integer UTC epoch milliseconds for issuedAt and expiresAt, no newline and a detached binary Ed25519 signature. One signature covers one kind and exact proposal including paths and limits. The proposed provider revision remains unattested. Explicit owner acceptance of that uncertainty is required if used. If immutable revision evidence is required, stay blocked and prepare a new proposal when available.

runOnce requires separate live authorization. It accepts kind, file paths, signed material, independent trusted pin and authentication file path. Its caller must first check account identity, allowance, no-overage controls, read-only credential validity, lifetime and retention consent. No credentials, key enrollment, provider checks or live use are authorized by this document. Approval records attest owner statements only. No retry or registry replacement. On any exception preserve reservation state and inspect independently, including postflight inventory failure. Never infer zero usage from missing telemetry.
