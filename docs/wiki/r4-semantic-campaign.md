# Paired regression campaigns

This diagnostic API has no host registration, CLI activation or standing execution authorization. The current qualification scope is offline synthetic only. Never give a preload real credentials. A synthetic preload is trusted executable code, not network isolation. Require an external network-denied namespace and generated fake authentication.

## Planning and execution

Use campaignManifest(cases, config) with the reviewed PR75 fixture array. Supply a canonical existing owner-only 0700 registry outside the checkout. Keep the registry fixed across invocations. The plan binds the ordered gold hashes and both role fingerprints. The separate approval identity also covers the registry, exact frames and prompts, limits, runtime, worker, controller, transport mode and synthetic preload hash where applicable. Subscription mode requires resolution of SDK 1.10.0 and binds the resolved entry and package bytes. Synthetic mode permits fail-before-import testing without an SDK. Verify installed SDK selection independently for successful synthetic journeys.

sourceCommit is a full Git commit. dependencyManifest and scoringManifest are SHA-256 declarations for externally verified inventories. Compare the clean source, runtime and complete installed dependency inventory before and after execution. The controller does not attest these declarations, an immutable model revision, the provider or billing. Retain an independent copy of the manifest, approval and resulting journal tail.

executeCampaign(cases, config, approval, authFile) requires mode, exact identity, expiry in epoch milliseconds, reviewedSynthetic, includedOnly and allowanceConfirmed. Those fields record operator declarations. They cannot authenticate the owner or enforce a subscription quota. Never self-approve a live manifest. Real execution needs separate owner approval, current capacity, no-overage controls and independent qualification. The worker reads the specified authentication file. Neither credentials nor gold enter the paired frame.

Set maxAttempts to exactly twice the case count. Frame and effective input limits count UTF-8 bytes separately. Reserve the worst-case stdout budget for every arm before starting. maxOutputBytes applies to worker stdout per attempt, not provider HTTP traffic. timeoutMs bounds the synchronous child request subject to runtime support. Verify runtime timeout, saturation and descendant behavior independently. No retry or fallback. A worker failure stops execution and consumes its start. A returned invalid semantic answer remains subject to scoring.

## Evidence and recovery

One exclusive directory per mode and plan in this registry. Changing approval or budgets cannot restart the same plan there. Other registries and registry replacement are outside this guarantee. Use a trusted private local filesystem. File and directory sync are requested. Power-loss survival is unqualified.

inspectCampaign(cases, config) never dispatches. A start without a committed end is unresolved even if a result file exists. A failure seal records an incomplete run. A missing tail leaves a run unsealed. Preserve malformed or truncated records for owner reconciliation. A crash before initial metadata publication may leave a consumed directory requiring manual inspection. Protect result files, synthetic traces and residual temporary directories. The chain detects inconsistency against retained evidence, not wholesale rewriting or truncation without an independent tail.

Reported token sums cover validated returns only. Failed or interrupted attempts have unknown consumption. The PR75 report keeps full denominators. Historical useful-route reconciliation, independent provenance and fresh confirmation remain separate gates. No scores authorize memory operations.

## Worker and replay representations

The campaign retains the exact worker envelope and hashes the original bytes. For typed scoring it rebuilds the anchored request and verifies the normalized proposition offsets, source identity and diagnostic before projecting only the six quote fields into PR75 replay. Invalid evidence receives no semantic credit. Valid abstentions remain abstentions. Canonical responses remain serialized text. Replay sample hashes identify the scoring representation and may differ from the stored worker result hashes.
