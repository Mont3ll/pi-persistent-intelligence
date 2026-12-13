import { createHash } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseSemanticBenchmark, scoreSemanticBenchmark } from "./semantic-benchmark";
import { semanticRequest, validateSemanticProposal, type SemanticAdapter, type SemanticRequest } from "./semantic-assessment";

type Partition = "development" | "holdout";
type Manifest = Readonly<{
  version: 1; datasetSha256: string; partition: Partition;
  dataClass: "reviewed-public-synthetic"; mode: "loopback" | "provider";
  provider: string; model: string; declaredDestination: string;
  declaredRetention: string; ledgerRoot: string;
  maxAttempts: number; maxRequestBytes: number; maxTotalRequestBytes: number;
  reserveMicrosPerAttempt: number; maxReservedMicros: number;
  operatorReview: "confirmed"; externalControls: "confirmed" | "not-applicable";
}>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const bounded = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v);
const integer = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const keys = ["version","datasetSha256","partition","dataClass","mode","provider","model","declaredDestination",
  "declaredRetention","ledgerRoot","maxAttempts","maxRequestBytes","maxTotalRequestBytes",
  "reserveMicrosPerAttempt","maxReservedMicros","operatorReview","externalControls"].sort();

function readManifest(raw: string): Manifest {
  if (Buffer.byteLength(raw) > 16_384) throw new Error("invalid_run_manifest");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("invalid_run_manifest"); }
  if (!value || typeof value !== "object" || Array.isArray(value)
    || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys)) throw new Error("invalid_run_manifest");
  const m = value as Record<string, unknown>;
  if (m.version !== 1 || !digest(m.datasetSha256)
    || (m.partition !== "development" && m.partition !== "holdout")
    || m.dataClass !== "reviewed-public-synthetic"
    || (m.mode !== "loopback" && m.mode !== "provider")
    || !bounded(m.provider, 128) || !bounded(m.model, 256)
    || !bounded(m.declaredDestination, 512) || !bounded(m.declaredRetention, 512)
    || !bounded(m.ledgerRoot, 4096) || !isAbsolute(m.ledgerRoot) || resolve(m.ledgerRoot) !== m.ledgerRoot
    || !integer(m.maxAttempts, 1, 500) || !integer(m.maxRequestBytes, 1, 36_000)
    || !integer(m.maxTotalRequestBytes, 1, 18_000_000)
    || !integer(m.reserveMicrosPerAttempt, 0, 1_000_000_000)
    || !integer(m.maxReservedMicros, 0, 1_000_000_000)
    || m.operatorReview !== "confirmed"
    || (m.mode === "loopback" && (m.externalControls !== "not-applicable"
      || m.reserveMicrosPerAttempt !== 0 || m.maxReservedMicros !== 0))
    || (m.mode === "provider" && (m.externalControls !== "confirmed"
      || m.reserveMicrosPerAttempt === 0 || m.maxReservedMicros === 0)))
    throw new Error("invalid_run_manifest");
  return Object.freeze(m as Manifest);
}

type Planned = Readonly<{ id: string; request: SemanticRequest }>;
/** Parse the entire corpus before sending a single request. The approved
 * raw manifest fingerprint binds all fields, including the exact corpus bytes,
 * partition, destination declarations and budgets. No gold labels or original
 * session/turn identifiers are sent to the assessor. */
function plan(manifestRaw: string, goldRaw: string) {
  const manifest = readManifest(manifestRaw);
  if (hash(goldRaw) !== manifest.datasetSha256) throw new Error("dataset_fingerprint_mismatch");
  const selected = parseSemanticBenchmark(goldRaw).filter(row => row.partition === manifest.partition);
  if (!selected.length || selected.length > manifest.maxAttempts) throw new Error("attempt_budget_exceeded");
  let bytes = 0;
  const requests: Planned[] = selected.map((row, i) => {
    const request = semanticRequest({ sessionId: "benchmark-session", turnId: "case-" + (i + 1), text: row.original.text });
    const size = Buffer.byteLength(JSON.stringify(request));
    if (size > manifest.maxRequestBytes) throw new Error("request_budget_exceeded");
    bytes += size;
    return Object.freeze({ id: row.id, request });
  });
  if (bytes > manifest.maxTotalRequestBytes) throw new Error("total_request_budget_exceeded");
  const reservedMicros = requests.length * manifest.reserveMicrosPerAttempt;
  if (reservedMicros > manifest.maxReservedMicros) throw new Error("estimated_spend_budget_exceeded");
  const summary = Object.freeze({ fingerprint: hash(manifestRaw), datasetSha256: manifest.datasetSha256,
    partition: manifest.partition, dataClass: manifest.dataClass, mode: manifest.mode,
    provider: manifest.provider, model: manifest.model, declaredDestination: manifest.declaredDestination,
    declaredRetention: manifest.declaredRetention, plannedAttempts: requests.length,
    plannedRequestBytes: bytes, reservedMicros, actualProviderSpend: null,
    providerBillingLimitEnforcedHere: false });
  return { manifest, requests, summary };
}

export function prepareSemanticBenchmarkRun(manifestRaw: string, goldRaw: string) {
  return plan(manifestRaw, goldRaw).summary;
}

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function restrictedRoot(path: string) {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(path) !== path
    || (st.mode & 0o077) !== 0 || (typeof process.getuid === "function" && st.uid !== process.getuid()))
    throw new Error("unsafe_benchmark_ledger_root");
}
function writeExclusive(path: string, text: string) {
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, text, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
}
function appendDurable(path: string, value: object) {
  appendFileSync(path, JSON.stringify(value) + "\n", { mode: 0o600 });
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export interface BenchmarkRunContext {
  readonly manifest: Manifest;
  readonly directory: string;
}
/** Trusted operator supplies an adapter factory. The CLI fixes its executable
 * and credential environment; this library is not a sandbox against callers
 * with arbitrary JS/filesystem access. A one-shot reservation is durable in
 * the approved ledger, never silently reused after partial execution. */
export async function runApprovedSemanticBenchmark(input: {
  manifestRaw: string; goldRaw: string; approvedFingerprint: string;
  createAdapter: (context: BenchmarkRunContext) => SemanticAdapter;
}) {
  const { manifestRaw, goldRaw, approvedFingerprint, createAdapter } = input;
  const { manifest, requests, summary } = plan(manifestRaw, goldRaw);
  if (!digest(approvedFingerprint) || approvedFingerprint !== summary.fingerprint)
    throw new Error("benchmark_approval_mismatch");
  restrictedRoot(manifest.ledgerRoot);
  const directory = join(manifest.ledgerRoot, summary.fingerprint);
  // Atomic exclusive reservation prevents concurrent/repeated execution under
  // the same approved ledger. An interrupted run is not automatically resumed.
  mkdirSync(directory, { mode: 0o700 });
  syncDirectory(manifest.ledgerRoot);
  writeExclusive(join(directory, "reservation.json"), JSON.stringify({ ...summary, status: "reserved" }, null, 2) + "\n");
  const journal = join(directory, "attempts.jsonl");
  const predictionPath = join(directory, "predictions.jsonl");
  writeExclusive(journal, "");
  writeExclusive(predictionPath, "");
  syncDirectory(directory);
  const adapter = createAdapter(Object.freeze({ manifest, directory }));
  let attempted = 0, transportFailures = 0, invalidResponses = 0, modelAbstentions = 0;
  const predictions: string[] = [];
  for (const item of requests) {
    attempted++;
    // Reserve each attempt before the transport call. Never automatically
    // retry: a timeout or failure might already have incurred provider cost.
    appendDurable(journal, { attempt: attempted, state: "started" });
    const started = performance.now();
    let raw: unknown;
    try { raw = await adapter.assess(item.request); }
    catch {
      transportFailures++;
      appendDurable(journal, { attempt: attempted, state: "transport_failed", elapsedMs: Math.max(0, performance.now() - started) });
      break;
    }
    const review = validateSemanticProposal(item.request, raw);
    let response: unknown = {};
    let state = "invalid_response";
    if (review.status === "proposal_only") {
      response = review.result; state = "proposal_only";
    } else if (review.reason === "model_abstained") {
      modelAbstentions++;
      response = { version: 1, sourceHash: item.request.source.hash, outcome: "abstain", propositions: [] };
      state = "model_abstained";
    } else invalidResponses++;
    // Only validator-detached source-bound proposals, a valid abstention,
    // or a sanitized invalid envelope are persisted. No raw model errors.
    const prediction = { id: item.id, response };
    appendDurable(predictionPath, prediction);
    predictions.push(JSON.stringify(prediction) + "\n");
    appendDurable(journal, { attempt: attempted, state, elapsedMs: Math.max(0, performance.now() - started) });
  }
  const report = {
    ...summary, attempted, transportFailures, invalidResponses, modelAbstentions,
    complete: attempted === requests.length && transportFailures === 0,
    // These are local worker invocations, not measured provider HTTP calls or billing.
    actualProviderRequests: null, actualProviderSpend: null,
    scoring: scoreSemanticBenchmark(goldRaw, predictions.join(""), manifest.partition),
  };
  writeExclusive(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n");
  syncDirectory(directory);
  return report;
}
