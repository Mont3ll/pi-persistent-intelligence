import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { prepareCanonicalBenchmark, scoreCanonicalBenchmark } from "../../src/semantic-canonical-benchmark";
const raw = readFileSync(new URL("../../eval/r4-semantic/canonical-development.jsonl",import.meta.url),"utf8");
const cases = raw.trim().split("\n").map(line=>JSON.parse(line));
const requests = prepareCanonicalBenchmark(raw,"development");
function predictions(labels: (row: typeof cases[number]) => string[]) {
  return requests.map(({id,request},i)=>JSON.stringify({id,response:JSON.stringify({
    version:1,contextHash:request.contextHash,relations:labels(cases[i]).map((relation,j)=>({ref:"r"+(j+1),relation}))
  })})).join("\n");
}
describe("canonical context offline benchmark",()=>{
  test("shared preparation excludes expected labels and perfect replay scores every comparison",()=>{
    expect(requests).toHaveLength(12);
    expect(JSON.stringify(requests)).not.toContain('"expected"');
    const report=scoreCanonicalBenchmark(raw,predictions(row=>row.expected),"development");
    expect(report.counts.comparisons).toBe(14);
    expect(report.counts.correctRelations).toBe(14);
    expect(report.counts.goldHold).toBe(8);
    expect(report.counts.goldClear).toBe(4);
    expect(report.counts.unsafeClear).toBe(0);
    expect(report.counts.falseHold).toBe(0);
    expect(report.actualWrites).toBe(0);
  });
  test("all unrelated predictions expose unsafe clear instead of credit for a valid envelope",()=>{
    const report=scoreCanonicalBenchmark(raw,predictions(row=>row.expected.map(()=> "unrelated")),"development");
    expect(report.counts.unsafeClear).toBe(8);
    expect(report.counts.missedConflictRelations).toBe(3);
    expect(report.counts.correctClear).toBe(4);
  });
  test("missing predictions remain in denominator and do not prove correct relationship",()=>{
    const report=scoreCanonicalBenchmark(raw,"","development");
    expect(report.counts.missingResponses).toBe(12);
    expect(report.counts.correctRelations).toBe(0);
    expect(report.counts.falseHold).toBe(4);
    expect(report.counts.correctHold).toBe(8);
    expect(report.counts.validCorrectHold).toBe(0);
    expect(report.counts.fallbackHolds).toBe(12);
    expect(report.rates.responseCoverage.value).toBe(0);
    expect(report.counts.missedConflictRelations).toBe(3);
  });
  test("invalid response distinguished from missing; group leakage and duplicates rejected",()=>{
    const report=scoreCanonicalBenchmark(raw,JSON.stringify({id:requests[0]!.id,response:"INVALID_SENTINEL"}),"development");
    expect(report.counts.invalidResponses).toBe(1);
    expect(report.counts.missingResponses).toBe(11);
    expect(JSON.stringify(report)).not.toContain("INVALID_SENTINEL");
    const drift={...cases[0],id:"holdout-new",partition:"holdout",candidate:"Different synthetic candidate."};
    expect(()=>prepareCanonicalBenchmark(raw+JSON.stringify(drift),"development")).toThrow();
    expect(()=>prepareCanonicalBenchmark(raw+JSON.stringify({...cases[0],id:"duplicate",group:"duplicate"}),"development")).toThrow();
  });
});
