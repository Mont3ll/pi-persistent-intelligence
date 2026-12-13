# R4 approved canonical relation benchmark execution

This is a read-only public/synthetic evaluation path, not a production context adapter. Reuse the existing proposition runner's exact manifest approval, restricted single-use reservation, durable attempt journal, local byte/attempt/estimated spend limits and stop-on-transport-failure behavior.

Use the same manifest fields as [the proposition runner](r4-semantic-run.md), but version=2, protocol="canonical-relations-v1" and requestSetSha256 are mandatory. The proposition runner still accepts only version 1. Per-request maximum is 48,000 and cumulative maximum 24,000,000 bytes; actual chosen limits may be lower. The corpus is the canonical JSONL format, including gold labels, validated in full before any adapter construction. The manifest and preflight bind the ordered request-set SHA-256 (hash of JSON.stringify of the request array, without local case IDs). Approval binds exact manifest, corpus and request-set bytes. Freeze the implementation SHA before authorizing inference. No claims of remote billing/retention/routing or comprehensive DLP.

First describe the selected partition, without ledger or adapter creation: bun scripts/r4-canonical-run.ts describe gold.jsonl development

Copy datasetSha256 and requestSetSha256 from the output into the version-2 manifest, review all requests separately, then prepare: bun scripts/r4-canonical-run.ts prepare manifest.json gold.jsonl

Run only after separate explicit owner authorization of model, exact corpus, manifest fingerprint, destination, retention and enforced external spend cap: bun scripts/r4-canonical-run.ts run manifest.json gold.jsonl APPROVED_FINGERPRINT

The CLI requires provider mode and an explicit PI_R4_BENCHMARK_API_KEY. It launches the existing installed worker with --canonical, restricted cwd/HOME/TMP and explicit environment. The default worker proposition protocol is preserved. Canonical mode rebuilds the fixed request and hash, rejects wrong mode, extra fields and known secrets, disables tools/resources, checks actual SDK completion and emits only validated JSON relation text (encoded as a JSON string) or null for malformed relation output within the completion limits. Transport/completion errors stop the run. No raw invalid output is journaled. Loopback mode is library-only with zero monetary reservation and trusted verifier adapter using isolated network transport. No retry or resume. Local invocation counts and elapsed times are not measured provider usage or cost.

The scorer reports relation accuracy, valid coverage, false holds, unsafe clearances and missing conflict labels. Neither an ideal replay nor a deterministic loopback establishes actual model performance. Real-model authorization and independent corpus adjudication remain necessary. No private R4a input, production host wiring, live activation or release.
