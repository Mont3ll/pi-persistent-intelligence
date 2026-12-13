import { createHash } from "node:crypto";
import { canonicalContextRequest, validateCanonicalRelations, CANONICAL_RELATIONS,
  CANONICAL_CONTEXT_MAX_BYTES, CANONICAL_CONTEXT_MAX_RULES,
  type CanonicalContextRequest, type CanonicalRelation, type ContextRule } from "./semantic-canonical-context";
import { scanSecrets } from "./secret-scanner";

type Partition = "development" | "holdout";
type Case = { id: string; group: string; partition: Partition; request: CanonicalContextRequest; expected: CanonicalRelation[] };
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const bounded = (v: unknown, max = 256): v is string => typeof v === "string" && !!v.trim() && v.length <= max;
const relation = (v: unknown): v is CanonicalRelation => typeof v === "string" && (CANONICAL_RELATIONS as readonly string[]).includes(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 48 && v.every(x => bounded(x, 4096));
function rows(raw: string, empty = false): unknown[] {
  if (Buffer.byteLength(raw) > 8_000_000) throw Error("canonical_benchmark_limit");
  const lines = raw.split(/\r?\n/).filter(line => line.trim());
  if ((!empty && !lines.length) || lines.length > 1000) throw Error("canonical_benchmark_count");
  return lines.map(line => JSON.parse(line) as unknown);
}
function parse(raw: string): Case[] {
  const ids = new Set<string>(), requests = new Set<string>(), groups = new Map<string, Partition>();
  return rows(raw).map(row => {
    if (!object(row) || !exact(row, ["id","group","partition","candidate","rules","expected"])
      || !bounded(row.id) || !bounded(row.group) || (row.partition !== "development" && row.partition !== "holdout")
      || !bounded(row.candidate, 300) || !Array.isArray(row.rules) || row.rules.length < 1
      || row.rules.length > CANONICAL_CONTEXT_MAX_RULES || !Array.isArray(row.expected)
      || row.expected.length !== row.rules.length || !row.expected.every(relation))
      throw Error("invalid_canonical_gold");
    const rules: ContextRule[] = row.rules.map((v: unknown, i: number) => {
      if (!object(v) || !exact(v, ["statement","scope","layer","appliesWhen","doesNotApplyWhen","exceptions"])
        || !bounded(v.statement, 16000) || (v.scope !== "project" && v.scope !== "global" && v.scope !== "domain")
        || (v.layer !== "L1" && v.layer !== "L2")
        || !strings(v.appliesWhen) || !strings(v.doesNotApplyWhen) || !strings(v.exceptions))
        throw Error("invalid_canonical_rule");
      return { ref: "r" + (i+1), statement: v.statement, scope: v.scope, layer: v.layer,
        appliesWhen: v.appliesWhen, doesNotApplyWhen: v.doesNotApplyWhen, exceptions: v.exceptions };
    });
    const request = canonicalContextRequest(row.candidate, rules);
    if (Buffer.byteLength(JSON.stringify(request)) > CANONICAL_CONTEXT_MAX_BYTES
      || [request.candidate, ...rules.flatMap(r => [r.statement, ...r.appliesWhen, ...r.doesNotApplyWhen, ...r.exceptions])]
        .some(t => scanSecrets(t).hasHighConfidenceSecret)) throw Error("canonical_benchmark_input_hold");
    // Order-independent exact example identity. Related paraphrases still
    // need human group adjudication, not a hash-based leakage claim.
    const identity = hash(JSON.stringify([row.candidate, rules.map(({ref: _, ...rule}) => JSON.stringify(rule)).sort()]));
    if (ids.has(row.id) || requests.has(identity)
      || (groups.has(row.group) && groups.get(row.group) !== row.partition)) throw Error("canonical_benchmark_leakage");
    ids.add(row.id); requests.add(identity); groups.set(row.group, row.partition);
    return { id: row.id, group: row.group, partition: row.partition, request, expected: [...row.expected] as CanonicalRelation[] };
  });
}
function select(raw: string, partition: Partition): Case[] {
  if (partition !== "development" && partition !== "holdout") throw Error("invalid_partition");
  const cases = parse(raw).filter(row => row.partition === partition);
  if (!cases.length) throw Error("empty_partition");
  return cases;
}
/** Returns requests only. The runner must not send case IDs to the model.
 * No inference, provider configuration, store access or execution approval. */
export function prepareCanonicalBenchmark(gold: string, partition: Partition) {
  return select(gold, partition).map(({id,request}) => ({id,request}));
}
export function scoreCanonicalBenchmark(gold: string, predictions: string, partition: Partition) {
  const cases = select(gold, partition);
  const ids = new Set(cases.map(row => row.id));
  const responses = new Map<string, unknown>();
  for (const row of rows(predictions, true)) {
    if (!object(row) || !exact(row, ["id","response"]) || typeof row.id !== "string"
      || !ids.has(row.id) || responses.has(row.id)) throw Error("invalid_canonical_prediction");
    responses.set(row.id, row.response);
  }
  const counts = { cases: cases.length, comparisons: 0, correctRelations: 0, missingResponses: 0,
    invalidResponses: 0, validResponses: 0, fallbackHolds: 0, validCorrectHold: 0,
    goldHold: 0, goldClear: 0, correctHold: 0, correctClear: 0, unsafeClear: 0, falseHold: 0,
    goldConflictRelations: 0, missedConflictRelations: 0 };
  const confusion: Record<string,number> = {};
  for (const row of cases) {
    const missing = !responses.has(row.id);
    const actual = missing ? null : validateCanonicalRelations(row.request, responses.get(row.id));
    if (missing) counts.missingResponses++;
    else if (!actual) counts.invalidResponses++;
    else counts.validResponses++;
    if (!actual) counts.fallbackHolds++;
    const goldHold = row.expected.some(label => label !== "unrelated");
    const predictedHold = !actual || actual.some(label => label.relation !== "unrelated");
    if (goldHold) { counts.goldHold++; if (predictedHold) { counts.correctHold++; if (actual) counts.validCorrectHold++; } else counts.unsafeClear++; }
    else { counts.goldClear++; if (predictedHold) counts.falseHold++; else counts.correctClear++; }
    const map = new Map(actual?.map(label => [label.ref,label.relation]));
    row.expected.forEach((expected,i) => {
      counts.comparisons++;
      const observed = map.get("r" + (i+1));
      if (observed === expected) counts.correctRelations++;
      if (expected === "contradicts") { counts.goldConflictRelations++; if (observed !== expected) counts.missedConflictRelations++; }
      const key = expected + ":" + (observed ?? (missing ? "missing" : "invalid"));
      confusion[key] = (confusion[key] ?? 0) + 1;
    });
  }
  const rate = (numerator:number, denominator:number) => ({ numerator, denominator, value: denominator ? numerator/denominator : null });
  return { schema: "r4-canonical-relation-score-v1", partition, goldSha256: hash(gold),
    predictionSha256: hash(predictions), counts, confusion, readOnly: true, modelCalls: 0, actualWrites: 0,
    rates: { responseCoverage: rate(counts.validResponses, counts.cases), relationAccuracy: rate(counts.correctRelations, counts.comparisons),
      unsafeClear: rate(counts.unsafeClear, counts.goldHold), falseHold: rate(counts.falseHold, counts.goldClear),
      conflictMiss: rate(counts.missedConflictRelations, counts.goldConflictRelations) } };
}
