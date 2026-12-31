# Operator-configured promotion command

Experimental, disabled by default and pending independent qualification. No provider ships with this adapter. Do not enable on live data. A qualifying command can receive transcript text and canonical context and can contribute to automatic project writes. Existing deterministic governance retains the final decision.

## Session admission

The ordinary primary host checks PI_R4_PROMOTION_COMMAND at session start. Absent, empty or off retains the prior lifecycle. Only enabled selects the new transport. Other nonempty values or invalid settings suppress automatic fallback for this session. Explicit synthetic hosts remain separate.

All names below have the PI_R4_ prefix.

- PROMOTION_APPROVED=yes and DATA_TRANSMISSION_APPROVED=yes are separate from the existing PROMOTION_POLICY declaration. TYPED_REVIEW_APPROVED=yes is additionally required for the factual review lane. CANONICAL_CONTEXT_APPROVED=yes is required for canonical exchange. Missing canonical consent may consume a reservation without starting the child.
- TYPED_ROOT is the real store path. TYPED_PROJECT_ID is the resolved project. PI_PROVIDER, PI_MODEL, TYPED_DESTINATION, TYPED_RETENTION and PI_API_KEY must be nonempty. Never put credentials in arguments.
- PROMOTION_BIN is an absolute real path to a trusted executable (maximum 256 MiB). PROMOTION_BIN_SHA256 pins its bytes. PROMOTION_ARGS is a JSON string array with at most eight entries of up to 1024 characters each. Trust extends to the interpreter, arguments and dependencies. The executable check and spawn are separate operations.
- PROMOTION_POLICY is the existing exact v1 JSON declaration with version, store, project, lane, cap, reviewLimit, provider, model, destination, retention, transmit and expiresAt. Store is the SHA-256 of factStoreIdentity. Expiry is Unix milliseconds. Use transmit true. The fact lane requires queued-typed review, semanticAuto off, all-eligible curation and minEvidenceCount 1. The instruction lane requires guarded-project, enabled curation, no queued-typed review and reviewLimit 0.
- Observed approval or target changes close the session binding. Start a new session to re-evaluate. The advisory promotion-preflight checks policy and budget only. It neither verifies executable approval nor grants dispatch.

## Process contract

Supply one serialized request on stdin. PI_R4_PROMOTION_STAGE identifies review, primary, confirmation, guarded or canonical. The private child environment contains PATH, HOME, TMPDIR, provider, model, key, destination, retention and stage. Return a single UTF-8 response on stdout, at most 16,000 bytes. Canonical validation receives original response text. Deadline is 20 seconds. No automatic resend, fallback or refund. The direct child is signalled on cancellation. No filesystem or network isolation is supplied.

## Queue isolation and owner recovery

New configured jobs store a target digest covering store, project, lane, provider, model, destination, retention, executable identity and arguments. A different target cannot adopt them. Legacy and synthetic work stays outside configured drains. The ordinary manual review drain also excludes bound jobs. Budgets remain shared across targets in a store. Restore the matching configuration or discard a pending job before changing the target. Do not downgrade an active store to an older reader that ignores the binding table.

Use /memory-semantic-queue with these actions.

- promotion-status and exchange-status show existing reservations and observations.
- promotion-discard <id> holds a pending promotion.
- promotion-acknowledge <id> --workers-stopped holds a started promotion only after the previous worker PID is gone. Stop workers and inspect receipts first. No retry or refund occurs.
- privacy-sweep holds pending jobs linked by session and turn to deleted or redacted evidence. The queue listens for evidence purges and repeats the sweep at managed session startup. Existing admission checks protect started work. Sweep does not erase transcripts, receipts or accounting. Evidence publication and SQLite invalidation are separate transactions.

No claim of atomic external revocation, provider delivery, cost enforcement, power-loss durability or production qualification.
