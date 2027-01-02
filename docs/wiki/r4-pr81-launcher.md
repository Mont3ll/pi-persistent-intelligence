# External PR81 launcher

Keep the launcher and adjacent PR82 gate outside the frozen consumer. Check both file digests independently before invocation. Use the frozen absolute Bun 1.4.2 executable with --no-install, an empty private working directory, clean environment, private HOME and TMPDIR, no preloads or ambient configuration. Preflight requires external network denial. Run the verification module separately with Node. It uses only simulated dependencies.

Command grammar after the absolute launcher path

    preflight KIND PROPOSAL INVENTORY CORPUS
    execute-once KIND PROPOSAL INVENTORY CORPUS SUBMISSION

Only preflight is authorized for engineering review. KIND is typed or canonical. Use exact original PR81 proposal bytes, JSONL inventory and immutable corpus paths. Preflight reads neither trust nor submission files. Require an explicit JSON identity and dispatched=false, not just exit zero.

## Live prerequisites for separate future authorization

The trusted local operator must independently verify the launcher, gate, runtime, external account and included allowance controls, custody and owner authorization. Do not run unattended. Never enroll an agent-supplied key. Trust root /home/mel/.pi-r4-pr81-trust must be independently established, canonical and private 0700. Keep owner.spki.sha256 there as the independently authenticated owner public fingerprint. Keep KIND.clearance.json separately from the submission under the same trusted root. No private signing key enters either directory. All input files are private regular files without links. The separate private SUBMISSION directory holds decision.json, owner.pem and binary decision.sig per PR82.

The trusted operator supplies clearance fields identity (proposal fingerprint), decisionHash (SHA-256 of exact signed decision bytes), checkedAt and expiresAt (epoch milliseconds), authFile (canonical absolute path), authSha256 (digest of the exact independently checked account file), and accountChecked, includedCapacity, purchasesDisabled, noOverage, registryCustody, readOnlyAuthApproved all true. Treat the path and digest as restricted. No secrets in the clearance. Never derive clearance from submitted material alone. The clearance records external checks, cannot measure quota or guarantee billing and is trusted by filesystem custody. The owner signature independently covers the PR82 decision. The model revision remains unattested.

Recheck the account within 15 minutes before launch. Clearance must cover decision expiry. Decision lifetime must cover all remaining attempt timeouts plus two minutes. OAuth expiry must also cover the worker's six-minute minimum. No refresh. A changed account file requires independent rechecking. Assume stable exclusive filesystem custody throughout including after preflight. Same-user replacement and malicious operators are outside this boundary.

An exclusive fingerprint directory under the trust root records a claim before invoking the gate once. Never delete or replace a claim or registry to retry. Preserve both even on postflight failure. The small receipt is accounting only. Inspect committed evidence separately for semantic results and full denominators. Do not infer zero usage from failure. No real approval, trust enrollment, account access or execution follows from this document.
