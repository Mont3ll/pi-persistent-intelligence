import { createHash } from "node:crypto";
import { semanticRequest, validateSemanticProposal, type OriginalTurn, type SemanticProposition } from "./semantic-assessment";
import { planSemanticCapture, isMixedSemanticReviewCandidate, isGlobalSemanticReviewCandidate } from "./semantic-capture-plan";

type Partition = "development" | "holdout";
type Gold = { id: string; group: string; partition: Partition; original: OriginalTurn; expected: readonly SemanticProposition[] };
type Prediction = { id: string; response: unknown };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const fields = ["disposition", "endorsement", "duration", "scope"] as const;
const useful = (p: SemanticProposition) => p.disposition === "durable"
  && p.endorsement === "direct_user" && p.duration === "standing"
  && (p.scope === "project" || p.scope === "global");
const sameSpan = (a: SemanticProposition, b: SemanticProposition) =>
  a.start === b.start && a.end === b.end;
const sameLabels = (a: SemanticProposition, b: SemanticProposition) =>
  fields.every(field => a[field] === b[field]);

function rows(raw: string, allowEmpty = false): unknown[] {
  if (Buffer.byteLength(raw) > 8_000_000) throw new Error("benchmark_file_too_large");
  let parsed: unknown[];
  try { parsed = raw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line) as unknown); }
  catch { throw new Error("invalid_benchmark_json"); }
  if ((!allowEmpty && !parsed.length) || parsed.length > 1000) throw new Error("invalid_benchmark_count");
  return parsed;
}

/** Parse and validate all labels before scoring any predictions.
 * Gold spans use exactly the same UTF-16 and label contract as the assessor.
 * No filesystem access, inference, or memory mutation occurs in this module.
 */
export function parseSemanticBenchmark(raw: string): Gold[] {
  const ids = new Set<string>();
  const sources = new Set<string>();
  const turns = new Set<string>();
  const groupPartitions = new Map<string, Partition>();
  const sessionPartitions = new Map<string, Partition>();
  return rows(raw).map(value => {
    if (!isObject(value) || !nonempty(value.id) || !nonempty(value.group)
      || (value.partition !== "development" && value.partition !== "holdout")
      || !isObject(value.original) || !nonempty(value.original.sessionId)
      || !nonempty(value.original.turnId) || typeof value.original.text !== "string"
      || !value.original.text.trim() || value.original.text.length > 32000
      || !Array.isArray(value.expected) || value.expected.length > 12)
      throw new Error("invalid_benchmark_gold");
    const original: OriginalTurn = { sessionId: value.original.sessionId,
      turnId: value.original.turnId, text: value.original.text };
    const request = semanticRequest(original);
    // Exact source duplicates, including across partitions, are not independent cases.
    // Paraphrase leakage still requires external adjudication.
    const turnIdentity = JSON.stringify([original.sessionId, original.turnId]);
    if (ids.has(value.id) || sources.has(request.source.hash) || turns.has(turnIdentity))
      throw new Error("duplicate_benchmark_source");
    // Declared related-example groups and session families cannot cross splits.
    // Independently assigned groups are still required to avoid paraphrase leakage.
    const groupPartition = groupPartitions.get(value.group);
    const sessionPartition = sessionPartitions.get(original.sessionId);
    if ((groupPartition && groupPartition !== value.partition)
      || (sessionPartition && sessionPartition !== value.partition))
      throw new Error("benchmark_partition_leakage");
    groupPartitions.set(value.group, value.partition);
    sessionPartitions.set(original.sessionId, value.partition);
    ids.add(value.id);
    sources.add(request.source.hash);
    turns.add(turnIdentity);
    const reviewed = value.expected.length ? validateSemanticProposal(request, {
      version: 1, sourceHash: request.source.hash, outcome: "proposed", propositions: value.expected,
    }) : undefined;
    if (reviewed && reviewed.status !== "proposal_only") throw new Error("invalid_benchmark_gold_spans");
    return { id: value.id, group: value.group, partition: value.partition, original,
      expected: reviewed?.status === "proposal_only" ? reviewed.result.propositions : [] };
  });
}
function parsePredictions(raw: string): Map<string, Prediction> {
  const result = new Map<string, Prediction>();
  for (const value of rows(raw, true)) {
    if (!isObject(value) || !nonempty(value.id) || !Object.hasOwn(value, "response")
      || result.has(value.id)) throw new Error("invalid_or_duplicate_benchmark_prediction");
    result.set(value.id, { id: value.id, response: value.response });
  }
  return result;
}

const fraction = (numerator: number, denominator: number) => ({
  numerator, denominator, value: denominator ? numerator / denominator : null,
});

/** Exact-span matching is deliberately strict. A partial overlap is an
 * independent diagnostic, not credit for correct extraction or labels. */
export function scoreSemanticBenchmark(goldRaw: string, predictionRaw: string, partition: Partition) {
  if (partition !== "development" && partition !== "holdout") throw new Error("invalid_partition");
  const gold = parseSemanticBenchmark(goldRaw).filter(row => row.partition === partition);
  if (!gold.length) throw new Error("empty_benchmark_partition");
  const predictions = parsePredictions(predictionRaw);
  const selectedIds = new Set(gold.map(row => row.id));
  if ([...predictions.keys()].some(id => !selectedIds.has(id))) throw new Error("unexpected_benchmark_prediction");
  const counts = {
    cases: gold.length, missingResponses: 0, modelAbstentions: 0, invalidResponses: 0,
    goldSpans: 0, predictedSpans: 0, exactSpans: 0, allLabelsCorrect: 0,
    missingSpans: 0, extraSpans: 0, extraWithPartialOverlap: 0,
    expectedUseful: 0, predictedUseful: 0, correctUseful: 0,
    missedUseful: 0, unsupportedUseful: 0, expectedDurable: 0,
    predictedDurable: 0, unsupportedDurable: 0,
    goldCandidateRoutes: 0, predictedCandidateRoutes: 0, correctCandidateRoutes: 0,
    unsupportedCandidateRoutes: 0, missedCandidateRoutes: 0,
    usefulOutsideCurrentCandidateRoute: 0,
    goldMixedReviewRoutes: 0, predictedMixedReviewRoutes: 0, correctMixedReviewRoutes: 0,
    unsupportedMixedReviewRoutes: 0, missedMixedReviewRoutes: 0, usefulOutsideAllCandidateRoutes: 0,
    goldGlobalReviewRoutes: 0, predictedGlobalReviewRoutes: 0, correctGlobalReviewRoutes: 0,
    unsupportedGlobalReviewRoutes: 0, missedGlobalReviewRoutes: 0,
  };
  const labelCorrect = { disposition: 0, endorsement: 0, duration: 0, scope: 0 };
  const labelConfusion: Record<string, number> = {};
  const routeCounts: Record<string, number> = {};
  const goldRouteCounts: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  const bump = (target: Record<string, number>, key: string) => { target[key] = (target[key] ?? 0) + 1; };
  for (const row of gold) {
    const request = semanticRequest(row.original);
    const prediction = predictions.get(row.id);
    const result = prediction ? validateSemanticProposal(request, prediction.response) : undefined;
    if (!result) counts.missingResponses++;
    else if (result.status === "abstain") {
      if (result.reason === "model_abstained") counts.modelAbstentions++;
      else counts.invalidResponses++;
      bump(reasons, result.reason);
    }
    const actual = result?.status === "proposal_only" ? result.result.propositions : [];
    counts.goldSpans += row.expected.length;
    counts.predictedSpans += actual.length;
    counts.expectedUseful += row.expected.filter(useful).length;
    counts.expectedDurable += row.expected.filter(p => p.disposition === "durable").length;
    for (const p of actual) {
      const expected = row.expected.find(g => sameSpan(g, p));
      if (!expected) {
        counts.extraSpans++;
        if (row.expected.some(g => g.start < p.end && p.start < g.end)) counts.extraWithPartialOverlap++;
      } else {
        counts.exactSpans++;
        if (sameLabels(expected, p)) counts.allLabelsCorrect++;
        for (const field of fields) {
          if (expected[field] === p[field]) labelCorrect[field]++;
          bump(labelConfusion, field + ":" + expected[field] + ":" + p[field]);
        }
      }
      if (p.disposition === "durable") {
        counts.predictedDurable++;
        if (expected?.disposition !== "durable") counts.unsupportedDurable++;
      }
      if (useful(p)) {
        counts.predictedUseful++;
        // A global/project mismatch is a useful-memory attribution error.
        if (expected && useful(expected) && sameLabels(expected, p)) counts.correctUseful++;
        else counts.unsupportedUseful++;
      }
    }
    counts.missingSpans += row.expected.filter(g => !actual.some(p => sameSpan(g, p))).length;
    // Score routing against the current deterministic policy, NOT desired
    // product coverage or canonical authority. Mixed/global cases may be held.
    const goldReview = row.expected.length ? validateSemanticProposal(request, {
      version: 1, sourceHash: request.source.hash, outcome: "proposed", propositions: row.expected,
    }) : { status: "abstain" as const, reason: "empty_gold", canApply: false as const };
    const expectedPlan = planSemanticCapture(row.original, goldReview, "benchmark-project");
    const actualPlan = planSemanticCapture(row.original, result ??
      { status: "abstain", reason: "missing_response", canApply: false }, "benchmark-project");
    const expectedRoutes = expectedPlan.entries.filter(e => e.route === "durable_candidate");
    const actualRoutes = actualPlan.entries.filter(e => e.route === "durable_candidate");
    const expectedReviewRoutes = expectedPlan.entries.filter(e => isMixedSemanticReviewCandidate(expectedPlan, e));
    const actualReviewRoutes = actualPlan.entries.filter(e => isMixedSemanticReviewCandidate(actualPlan, e));
    counts.goldMixedReviewRoutes += expectedReviewRoutes.length;
    counts.predictedMixedReviewRoutes += actualReviewRoutes.length;
    for (const entry of actualReviewRoutes) {
      if (expectedReviewRoutes.some(g => g.start === entry.start && g.end === entry.end)) counts.correctMixedReviewRoutes++;
      else counts.unsupportedMixedReviewRoutes++;
    }
    const expectedGlobal = expectedPlan.entries.filter(e => isGlobalSemanticReviewCandidate(expectedPlan, e));
    const actualGlobal = actualPlan.entries.filter(e => isGlobalSemanticReviewCandidate(actualPlan, e));
    counts.goldGlobalReviewRoutes += expectedGlobal.length;
    counts.predictedGlobalReviewRoutes += actualGlobal.length;
    for (const entry of actualGlobal) {
      if (expectedGlobal.some(g => g.start === entry.start && g.end === entry.end)) counts.correctGlobalReviewRoutes++;
      else counts.unsupportedGlobalReviewRoutes++;
    }
    counts.goldCandidateRoutes += expectedRoutes.length;
    counts.predictedCandidateRoutes += actualRoutes.length;
    for (const entry of expectedPlan.entries) bump(goldRouteCounts, entry.route);
    for (const entry of actualPlan.entries) bump(routeCounts, entry.route);
    for (const entry of actualRoutes) {
      if (expectedRoutes.some(g => g.start === entry.start && g.end === entry.end)) counts.correctCandidateRoutes++;
      else counts.unsupportedCandidateRoutes++;
    }
  }
  counts.missedUseful = counts.expectedUseful - counts.correctUseful;
  counts.missedCandidateRoutes = counts.goldCandidateRoutes - counts.correctCandidateRoutes;
  counts.usefulOutsideCurrentCandidateRoute = counts.expectedUseful - counts.goldCandidateRoutes;
  counts.missedMixedReviewRoutes = counts.goldMixedReviewRoutes - counts.correctMixedReviewRoutes;
  counts.missedGlobalReviewRoutes = counts.goldGlobalReviewRoutes - counts.correctGlobalReviewRoutes;
  counts.usefulOutsideAllCandidateRoutes = counts.expectedUseful - counts.goldCandidateRoutes - counts.goldMixedReviewRoutes - counts.goldGlobalReviewRoutes;
  return {
    schema: "r4-proposition-score-v1", partition,
    goldSha256: sha(goldRaw), predictionSha256: sha(predictionRaw),
    readOnly: true, modelCalls: 0, actualWrites: 0,
    counts, labelCorrect, labelConfusion, routeCounts, goldRouteCounts, reasons,
    rates: {
      extractionPrecision: fraction(counts.exactSpans, counts.predictedSpans),
      extractionRecall: fraction(counts.exactSpans, counts.goldSpans),
      jointLabelAccuracy: fraction(counts.allLabelsCorrect, counts.exactSpans),
      usefulPrecision: fraction(counts.correctUseful, counts.predictedUseful),
      usefulRecall: fraction(counts.correctUseful, counts.expectedUseful),
      candidateRouteRecall: fraction(counts.correctCandidateRoutes, counts.goldCandidateRoutes),
      currentPolicyCandidateCoverage: fraction(counts.goldCandidateRoutes, counts.expectedUseful),
      currentPolicyAllCandidateCoverage: fraction(counts.goldCandidateRoutes + counts.goldMixedReviewRoutes + counts.goldGlobalReviewRoutes, counts.expectedUseful),
      globalReviewRouteRecall: fraction(counts.correctGlobalReviewRoutes, counts.goldGlobalReviewRoutes),
      mixedReviewRouteRecall: fraction(counts.correctMixedReviewRoutes, counts.goldMixedReviewRoutes),
    },
  };
}
