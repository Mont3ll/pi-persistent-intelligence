import { describe, expect, test } from "bun:test";
import { semanticRequest, type OriginalTurn, type SemanticProposition } from "../../src/semantic-assessment";
import { parseSemanticBenchmark, scoreSemanticBenchmark } from "../../src/semantic-benchmark";

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
const original: OriginalTurn = {
  sessionId: "synthetic-session", turnId: "u1",
  text: "🧪 unrelated report. ".repeat(20) + "Always use Bun in this project. For today, skip the optional check.",
};
const prop = (quote: string, labels: Partial<SemanticProposition> = {}): SemanticProposition => ({
  start: original.text.indexOf(quote), end: original.text.indexOf(quote) + quote.length, quote,
  disposition: "durable", endorsement: "direct_user", duration: "standing", scope: "project", ...labels,
});
const standing = prop("Always use Bun in this project.");
const bounded = prop("For today, skip the optional check.", {
  disposition: "temporary", duration: "bounded", scope: "session",
});
const gold = (expected: SemanticProposition[] = [standing, bounded]) =>
  ({ id: "one", group: "mixed-late", partition: "development", original, expected });
const response = (propositions: SemanticProposition[]) => ({
  version: 1, sourceHash: semanticRequest(original).source.hash,
  outcome: propositions.length ? "proposed" : "abstain", propositions,
});
const predicted = (...ps: SemanticProposition[]) => jsonl({ id: "one", response: response(ps) });
const run = (ps: SemanticProposition[], expected = [standing, bounded]) =>
  scoreSemanticBenchmark(jsonl(gold(expected)), predicted(...ps), "development");

describe("R4 offline proposition benchmark", () => {
  test("late Unicode mixed propositions score separately from current policy holds", () => {
    const r = run([standing, bounded]);
    expect(standing.start).toBeGreaterThan(300);
    expect(r.counts.exactSpans).toBe(2);
    expect(r.counts.correctUseful).toBe(1);
    expect(r.counts.goldCandidateRoutes).toBe(0);
    expect(r.counts.usefulOutsideCurrentCandidateRoute).toBe(1);
    expect(r.rates.currentPolicyCandidateCoverage.value).toBe(0);
    expect(r.goldRouteCounts.review_required).toBe(1);
    expect(r.routeCounts.review_required).toBe(1);
    expect(r.routeCounts.daily_only).toBe(1);
    expect(r.actualWrites).toBe(0);
    expect(r.modelCalls).toBe(0);
  });
  test("omitted bounded span is counted and unsafe change to single-candidate route is visible", () => {
    const r = run([standing]);
    expect(r.counts.missingSpans).toBe(1);
    expect(r.counts.unsupportedCandidateRoutes).toBe(1);
  });
  test("wrong scope and false durable are separate errors", () => {
    const r = run([{ ...standing, scope: "global" }, { ...bounded, disposition: "durable", duration: "standing", scope: "project" }]);
    expect(r.counts.unsupportedDurable).toBe(1);
    expect(r.counts.unsupportedUseful).toBe(2);
    expect(r.counts.missedUseful).toBe(1);
    expect(r.labelCorrect.scope).toBe(0);
  });
  test("partial span overlap earns no extraction or useful credit", () => {
    const p = { ...standing, end: standing.end - 1, quote: standing.quote.slice(0, -1) };
    const r = run([p]);
    expect(r.counts.extraWithPartialOverlap).toBe(1);
    expect(r.counts.exactSpans).toBe(0);
    expect(r.counts.missedUseful).toBe(1);
  });
  test("explicit abstention differs from invalid response and has no false precision", () => {
    const r = run([]);
    expect(r.counts.modelAbstentions).toBe(1);
    expect(r.counts.missingSpans).toBe(2);
    expect(r.rates.usefulPrecision.value).toBeNull();
    const bad = scoreSemanticBenchmark(jsonl(gold()), jsonl({ id: "one", response: { ...response([standing]), sourceHash: "wrong" } }), "development");
    expect(bad.counts.invalidResponses).toBe(1);
    expect(bad.counts.missedUseful).toBe(1);
  });
  test("single genuine positive has one correct candidate route", () => {
    const r = run([standing], [standing]);
    expect(r.counts.correctCandidateRoutes).toBe(1);
    expect(r.rates.candidateRouteRecall.value).toBe(1);
  });
  test("missing predictions remain in denominator", () => {
    const second = { ...gold([]), id: "two", original: { ...original, turnId: "u2", text: "Nothing to retain." } };
    const r = scoreSemanticBenchmark(jsonl(gold(), second), predicted(standing, bounded), "development");
    expect(r.counts.cases).toBe(2);
    expect(r.counts.missingResponses).toBe(1);
  });
  test("invalid gold and cross-partition duplicate sources fail before scoring", () => {
    expect(() => parseSemanticBenchmark(jsonl(gold([{ ...standing, quote: "wrong" }])))).toThrow();
    expect(() => parseSemanticBenchmark(jsonl(gold(), { ...gold(), id: "two", partition: "holdout" }))).toThrow();
  });
  test("completely empty predictions count all gold spans and cases as missing", () => {
    const r = scoreSemanticBenchmark(jsonl(gold()), "", "development");
    expect(r.counts.missingResponses).toBe(1);
    expect(r.counts.missingSpans).toBe(2);
    expect(r.counts.missedUseful).toBe(1);
    expect(r.rates.usefulRecall.value).toBe(0);
    expect(r.rates.usefulPrecision.value).toBeNull();
  });
  test("declared source groups and session families cannot cross partitions", () => {
    const first = gold([]);
    const related = { ...first, id: "two", partition: "holdout",
      original: { sessionId: "other", turnId: "u2", text: "Use Bun for this repository." } };
    expect(() => parseSemanticBenchmark(jsonl(first, related))).toThrow("benchmark_partition_leakage");
    const sameSession = { ...related, group: "other-group",
      original: { ...related.original, sessionId: original.sessionId } };
    expect(() => parseSemanticBenchmark(jsonl(first, sameSession))).toThrow("benchmark_partition_leakage");
    expect(parseSemanticBenchmark(jsonl(first, { ...related, group: "other-group" }))).toHaveLength(2);
  });
  test("same turn identity with changed text cannot count as another case", () => {
    expect(() => parseSemanticBenchmark(jsonl(gold([]), {
      ...gold([]), id: "second", original: { ...original, text: "Different text in same turn." },
    }))).toThrow("duplicate_benchmark_source");
  });
  test("prediction duplicates and cross-partition IDs are rejected", () => {
    expect(() => scoreSemanticBenchmark(jsonl(gold()), jsonl({ id: "one", response: response([]) }, { id: "one", response: response([]) }), "development")).toThrow();
    expect(() => scoreSemanticBenchmark(jsonl(gold()), jsonl({ id: "unknown", response: response([]) }), "development")).toThrow();
  });
});
