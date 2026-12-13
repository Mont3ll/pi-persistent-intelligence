# R4 approved proposition benchmark runner

This opt-in checkpoint stacks on accepted PR #53. It is a separate evaluation path, not a live memory hook. The original worker/evaluator and existing automatic policy are unchanged. No private inputs or paid inference are authorized by implementation or verification.

## Prepare, approve, execute

Create a local owner-only ledger directory (0700, absolute canonical path, not a symlink), and a strict JSON manifest with these keys:

```json
{
  "version": 1,
  "datasetSha256": "<64 lowercase hex characters>",
  "partition": "development",
  "dataClass": "reviewed-public-synthetic",
  "mode": "provider",
  "provider": "<explicit SDK catalog provider>",
  "model": "<explicit SDK catalog model>",
  "declaredDestination": "<operator-reviewed destination>",
  "declaredRetention": "<operator-reviewed retention policy>",
  "ledgerRoot": "/absolute/owner-only/ledger",
  "maxAttempts": 20,
  "maxRequestBytes": 36000,
  "maxTotalRequestBytes": 720000,
  "reserveMicrosPerAttempt": 10000,
  "maxReservedMicros": 200000,
  "operatorReview": "confirmed",
  "externalControls": "confirmed"
}
```

The numerical values are illustrative, not model prices or spend authorization. A USD micro is one millionth of a dollar. The operator must independently review actual corpus contents, provider model/version, destination and retention terms, conservative per-invocation cost assumptions including SDK retry behavior, and a provider-side enforced spending/request cap before setting confirmation. The program cannot prove these assertions. **Do not run against any real provider until the owner separately authorizes the exact model, dataset and expenditure.** Private/R4a data is not supported. The class label is an explicit operator attestation, not a DLP classifier.

```sh
bun scripts/r4-semantic-run.ts prepare manifest.json gold.jsonl
# Only after explicit owner approval of this exact fingerprint and external controls:
# set PI_R4_BENCHMARK_API_KEY securely in the current process environment
bun scripts/r4-semantic-run.ts run manifest.json gold.jsonl <full-approved-fingerprint>
```

Prepare validates the complete gold corpus, selected partition, dataset SHA-256, all serialized request sizes and aggregate reservation, without creating an adapter. Approval binds the exact raw manifest bytes, including the dataset digest and ledger path. A new manifest, even a whitespace edit, requires new approval. The ledger root is operator-controlled; deletion/copying the ledger or reapproval can bypass local single-use semantics. This is not a global billing authority.

Run uses the current Bun executable and fixed installed worker path; the child receives only explicit provider/model/credential and isolated HOME/TMP/PATH and working directory. No arbitrary executable or inherited preload. Gold labels, row IDs and original session/turn IDs are never supplied to the assessor; the full reviewed user source text is supplied with synthetic IDs. Requests are sequential, each attempt journaled before invocation. On transport failure stop; no automatic retry or resume. Invalid model responses are sanitized and scored; legitimate abstentions remain distinct. An interrupted or failed run consumes its reservation in that ledger. Reports and prediction artifacts are owner-only and may contain source excerpts; do not publish them casually.

The `loopback` manifest mode requires zero monetary reservation and externalControls=not-applicable. The installed CLI refuses to run this mode, because a local string does not prove external networking is disabled. Independent verification may use the exported runner with a trusted verifier-only adapter that invokes the actual installed worker through transport-only instrumentation in a loopback-only namespace. Do not substitute fabricated SDK completion for an installed-worker test.

## Scope and limitations

Local reservation bounds the number of **adapter invocations**, serialized request bytes and operator-supplied cost estimates. It does not bound SDK/provider retries, token counts, actual remote spend, destination routing or provider retention. The fixed worker uses its existing completion and deadline checks. A true enforced external budget, network/filesystem isolation, real model qualification, independent holdout, production capture authorization and live activation remain distinct release gates. Older experimental evaluator/host paths are not routed through this new benchmark gate; do not mistake it for global inference enforcement. No canonical write authority is introduced. The scorer's zero model-call count describes scoring only, not the preceding run.
