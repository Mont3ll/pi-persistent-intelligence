import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSemanticBenchmark, scoreSemanticBenchmark } from "../../src/semantic-benchmark";
import { semanticRequest } from "../../src/semantic-assessment";

const raw = readFileSync(new URL("../../eval/r4-semantic/development.jsonl", import.meta.url), "utf8");

describe("R4 public synthetic development corpus (not a holdout)", () => {
  test("validates all synthetic labels and retains explicit denominators", () => {
    const rows = parseSemanticBenchmark(raw);
    expect(rows).toHaveLength(20);
    expect(rows.every(row => row.partition === "development")).toBe(true);
    const report = scoreSemanticBenchmark(raw, "", "development");
    expect(report.counts.goldSpans).toBe(21);
    expect(report.counts.expectedUseful).toBe(11);
    expect(report.counts.goldCandidateRoutes).toBe(4);
    expect(report.counts.goldMixedReviewRoutes).toBe(4);
    expect(report.counts.goldGlobalReviewRoutes).toBe(3);
    expect(report.counts.usefulOutsideAllCandidateRoutes).toBe(0);
    expect(report.counts.missedUseful).toBe(11);
    expect(report.counts.missingResponses).toBe(20);
    expect(report.rates.usefulRecall.value).toBe(0);
  });
  test("ideal label replay checks scoring, not inference", () => {
    const predictions = parseSemanticBenchmark(raw).map(row => JSON.stringify({
      id: row.id, response: {
        version: 1, sourceHash: semanticRequest(row.original).source.hash,
        outcome: row.expected.length ? "proposed" : "abstain",
        propositions: row.expected,
      },
    })).join("\n");
    const report = scoreSemanticBenchmark(raw, predictions, "development");
    expect(report.counts.exactSpans).toBe(21);
    expect(report.counts.correctUseful).toBe(11);
    expect(report.counts.correctCandidateRoutes).toBe(4);
    expect(report.counts.correctMixedReviewRoutes).toBe(4);
    expect(report.counts.correctGlobalReviewRoutes).toBe(3);
    expect(report.rates.currentPolicyAllCandidateCoverage.value).toBe(1);
    expect(report.counts.unsupportedUseful).toBe(0);
    expect(report.counts.unsupportedCandidateRoutes).toBe(0);
    expect(report.counts.modelAbstentions).toBe(2);
    expect(report.rates.usefulRecall.value).toBe(1);
    expect(report.actualWrites).toBe(0);
  });
});
