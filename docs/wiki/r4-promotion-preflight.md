# Experimental promotion preflight

Run `/memory-semantic-queue promotion-preflight` in the primary interactive host.
The result contains a reason and `dispatchEnabled: false`. It makes no provider
request, grants no write permission and does not enable the synthetic worker.
It checks declarations locally. It cannot verify an endpoint, retention practices,
billing, quota, provider credentials, or model behavior.

With no PI_R4_PROMOTION_POLICY the result is unconfigured. For isolated tests
supply a JSON object in that environment variable with exactly these fields.

| Field | Expected value |
|---|---|
| version | 1 |
| lane | fact or instruction |
| store | Lowercase SHA-256 hex of the UTF-8 string returned by factStoreIdentity(root) |
| project | Current resolved project ID |
| provider, model | Exact PI_R4_PI_PROVIDER and PI_R4_PI_MODEL values |
| destination, retention | Exact PI_R4_TYPED_DESTINATION and PI_R4_TYPED_RETENTION values |
| transmit | Boolean true for a matching declaration |
| expiresAt | Future integer Unix timestamp in milliseconds |
| cap | Cumulative promotion assessment limit, 1 through 10000 |
| reviewLimit | Configured typed review attempt limit for facts, zero for instructions |

Use only synthetic labels and isolated stores. Keep credentials and source text
out of the declaration. The store identity string is JSON.stringify of an array
containing the real root path, decimal device string and decimal inode string.

configuration_matches means the local declaration, lane configuration and
sampled counters agree with at least one assessment left in each applicable
budget. A full journey may need several assessments. No capacity is reserved.
A missing queue counts as unused. Active journals or unreadable counters can
produce unavailable. Rerun after normal queue activity settles.
The ordinary configuration loader may initialize standard memory directories.

Review status preserves promotion_budget_mismatch, promotion_full,
promotion_disabled or promotion_held if a new candidate completed review but
the automatic handoff returned that disposition. Inspect the inbox for manual
review. Completed reviews are not swept or automatically resent.

## Synthetic lifecycle verification

An isolated harness may pass requireSyntheticPolicy: true alongside the
syntheticPromotion dependency to createLifecycleHandlers. This adds a veto to
the worker's existing approval. The extension entry point supplies neither.
Use only isolated synthetic adapters. No real provider is selected by this flag.

At sessionStart the handler binds the exact declaration string to the worker's
store, project, lane, cap, review limit and declared settings. Missing or invalid
initial settings, expiry or an observed mismatch close this binding until a new
sessionStart. Changes between observations are not detectable. The declaration
does not attest adapter identity or provide atomic external revocation.

Preflight checks remaining capacity for new work. The binding checks configured
limits while the queue enforces consumption at reservation. A pending promotion
can therefore resume after the review limit has been reached.

## Offline transport qualification

Instead of syntheticPromotion, an isolated createLifecycleHandlers harness can
supply syntheticTransport (see src/semantic-promotion-transport.ts). This always
requires the session policy. Supplying both dependencies is an error. The normal
entry point supplies neither. Use a trusted local fixture with network denied.
The injected exchange is trusted code, not a sandbox or an attested endpoint.

Provide worker settings and independent approval, a target matching all four
declared provider settings, timeoutMs (1–20000), approveCanonicalContext and
exchange(stage, json, signal). Return one JSON string for the existing scorer.
Stages are review, primary, confirmation, guarded and canonical. A canonical
request requires separate affirmative consent. Limits in UTF-8 bytes are 36000
for semantic requests, 48000 for canonical requests and 16000 for responses.
The response limit applies after the exchange returns. The timeout signals
cancellation and stops waiting. The exchange must cooperate to stop its own work.
A reserved assessment is never refunded on failure. No retries or fallback.
