# R4 proposition-level offline benchmark

This development-stage tool scores **precomputed** model proposals against independently labelled source spans. It has no provider calls, credentials, file writes or canonical-memory authority. The prior whole-turn evaluator is unchanged. A passing scorer unit test is not model-quality evidence.

## Input and split

Use local JSONL gold rows with `id`, `group` (independently assigned related-example family), `partition` ("development" or "holdout"), `original` ({sessionId, turnId, text}), and `expected` (array of SemanticProposition objects with exact UTF-16 start/end/quote and all four labels). Expected [] means explicitly no labelled propositions; adjudicate completeness. Up to 12 disjoint spans per row, 1–1000 rows, 8 MB per input. Invalid labels/spans, duplicate IDs, duplicate session/turn identities and identical full source text across the supplied corpus reject before scoring. Declared groups and session IDs cannot appear in both partitions. This does not detect undeclared paraphrase or near-duplicate families: independently group related source cases before partitioning, freeze the corpus fingerprint and keep holdout labels separate from prompt development. Holdout labels must not be sent to an assessor.

Predictions are JSONL {id,response}, with response equal to the original semantic response envelope (version, sourceHash, outcome, propositions). Only selected partition IDs are accepted. Missing responses remain in the denominator, including a wholly empty prediction JSONL file. A missing file is an input error, not an empty result. Explicit abstentions and invalid envelopes are separate. This tool does not generate responses: model runs require separate approved data/provider/spend controls. No real provider or private corpus is authorized by this branch.

Run from a repository checkout. These tools are excluded from the extension package.

```sh
bun scripts/r4-semantic-score.ts /local/gold.jsonl /local/predictions.jsonl development
```

The output contains aggregates and exact input SHA-256 fingerprints, not raw source, quotes, IDs, or predictions. Keep even aggregate artifacts restricted when derived from private data.

## Interpretation

Exact span precision/recall and joint label accuracy measure extraction and classification; overlap is diagnostic only. Useful recall requires an exact standing directly endorsed durable project/global proposition and all labels correct. Unsupported durable labels and unsupported useful propositions are distinct. Current deterministic candidate-route scoring separately measures expected vs predicted routes using the existing narrow capture policy; a missing temporary proposition can incorrectly change a mixed-turn hold into a single-candidate route. This is not a claim of actual automatic writes or of general safe capture policy. Empty denominators return null, not a perfect score. Gold route counts and current policy candidate coverage separate capture-policy limitations (even with ideal predictions) from assessor omissions. Strict UTF-8 decoding preserves the fingerprint of valid input bytes.

Freeze independent holdout labels, source grouping, provider/model/config, cost/request limits and acceptance thresholds before evaluating a real model. Separately measure actual governed writes (including negatives), retention/review coverage, canonical conflicts, subsequent-session recall, latency and cost. No such results are produced by this scorer. The checked-in unit fixtures are development controls for the scoring mechanism, not blind model benchmarks.

## Checked-in synthetic development corpus

`eval/r4-semantic/development.jsonl` is a public synthetic, source-agent-labelled development fixture, not independently adjudicated or blind. It contains 20 cases, covering durable project/global rules, mixed/late instructions, quotation/reporting, bounded and unknown duration, opt-out, unrelated text, Unicode and multiple clauses. Related examples have explicit groups. Its ideal-response and no-response tests exercise scoring arithmetic, not model quality. Do not use this fixture to claim holdout accuracy; private or independently labelled holdout material must be kept separate.

## Mixed-turn supervised accrual metrics

The narrow `goldCandidateRoutes` and `currentPolicyCandidateCoverage` metrics retain their original single-proposition meaning for comparison with PR #53. The later mixed-turn checkpoint adds `goldMixedReviewRoutes`, `predictedMixedReviewRoutes`, `correctMixedReviewRoutes`, unsupported/missed mixed routes, and `currentPolicyAllCandidateCoverage` (narrow plus mixed review). These score planner routes, not actual persistence, automatic promotion or model accuracy. See [mixed-turn accrual](r4-semantic-mixed-accrual.md).

## Global supervised route metrics

The global review checkpoint adds gold/predicted/correct/unsupported/missed global-review routes and globalReviewRouteRecall. Combined candidate coverage now includes narrow project, mixed project and global review routes. Earlier 4/11 and 8/11 development-fixture snapshots remain historical; the current ideal planner count is 11/11. None of these are actual automatic promotion or real-model success rates.
