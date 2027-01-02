# Durable synthetic rehearsal v1

For trusted, exposed synthetic regression data only. This library has no automatic entry point, provider, subprocess, campaign authority or memory integration. Do not connect a live adapter. The fixture runs in-process and must be trusted. There is no isolation or timeout.

Prepare a genuine regression plan with prepareReplay. Choose positive safe integer maxAttempts, maxInputBytes and maxResponseBytes (at most 16000 per response). Input counts payload and supplement in UTF-8, excluding framing. Freeze rehearsalSpec(run, limits).identity before invoking runOfflineRehearsal(root, run, limits, identity, fixture). This identity binds the PR75 plan and limits. It is not authorization or a fixture identity.

Use an existing owner-only directory at its real path, outside the repository. Exclusive creation of root/<plan> consumes that plan within this root. Changing limits cannot reopen it. Never remove or replace that directory to retry. Use independent fresh synthetic plans for different tests. This is not global uniqueness across roots.

events.jsonl contains a header and chained, time-stamped starts and outcomes. Starts are synced before invoking the fixture with only payload and systemSupplement. Each N.response contains restricted raw synthetic UTF-8 text, synced before the corresponding return. Keep the entire directory private. Exceptions stop as failed, oversize or non-text returns as rejected. Malformed JSON within bounds is returned but gets no validity credit. No retries.

inspectOfflineRehearsal(root, run, limits) reads without dispatch. A started attempt lacking a terminal record is unresolved. A response file alone earns no credit. Missing arms remain in the reference population. A header-only journal is incomplete. Missing headers, torn lines and mismatched committed response bytes fail inspection. Preserve the directory for investigation. complete describes returned transport responses, not semantic correctness.

This covers ordinary process exits. Directory entries are not separately synced for power loss. The digest chain detects inconsistencies, not a rewritten history or removal of an entire valid suffix. Preserve the returned tail independently when available. Trusted storage and a stable root are assumed. Response retention and disposal remain with the evidence owner. No live execution, billing or model independence follows from these records.
