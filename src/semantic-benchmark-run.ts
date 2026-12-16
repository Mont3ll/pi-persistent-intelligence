import { createHash } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseSemanticBenchmark, scoreSemanticBenchmark } from "./semantic-benchmark";
import {parseTypedSemanticBenchmark,scoreTypedSemanticBenchmark} from "./semantic-typed-benchmark";
import { semanticRequest, validateSemanticProposal, inspectTypedSemanticProposal, type SemanticDiagnostic, type SemanticAdapter, type SemanticRequest } from "./semantic-assessment";

import { prepareCanonicalBenchmark, scoreCanonicalBenchmark } from "./semantic-canonical-benchmark";
import type { CanonicalContextRequest } from "./semantic-canonical-context";
import { sanitizeCanonicalResponse } from "./semantic-canonical-wire";
import { SUBSCRIPTION_PROVIDER, SUBSCRIPTION_MODEL, SUBSCRIPTION_ENDPOINT, readSubscriptionResult, parseSubscriptionPropositionRequest, subscriptionPropositionFormat, subscriptionPropositionProtocol, type SubscriptionPropositionMode } from "./semantic-subscription";

import {failureFromError,transportFailure} from "./semantic-transport-diagnostic";

type Partition = "development" | "holdout";
type Protocol = "propositions" | "propositions-quote-v1" | "propositions-quote-v2" | "propositions-typed-quote-v1" | "canonical-relations-v1";
type Manifest = Readonly<{
  version: 1 | 2 | 3; protocol?: Protocol; requestSetSha256?: string;
  authFile?: string; thinkingLevel?: "low"; usagePolicy?: "included-only"; datasetSha256: string; partition: Partition;
  dataClass: "reviewed-public-synthetic"; mode: "loopback" | "provider" | "subscription";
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

function readManifest(raw: string, protocol: Protocol, subscription = false): Manifest {
  const canonical = protocol === "canonical-relations-v1";
  if((protocol==="propositions-quote-v1"||protocol==="propositions-quote-v2"||protocol==="propositions-typed-quote-v1")&&!subscription)throw Error("invalid_run_manifest");
  const requiredKeys = subscription ? [...keys,"protocol","requestSetSha256","authFile","thinkingLevel","usagePolicy"].sort()
    : canonical ? [...keys, "protocol", "requestSetSha256"].sort() : keys;
  if (Buffer.byteLength(raw) > 16_384) throw new Error("invalid_run_manifest");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("invalid_run_manifest"); }
  if (!value || typeof value !== "object" || Array.isArray(value)
    || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(requiredKeys)) throw new Error("invalid_run_manifest");
  const m = value as Record<string, unknown>;
  if (m.version !== (subscription ? 3 : canonical ? 2 : 1) || ((canonical || subscription) && (m.protocol !== protocol || !digest(m.requestSetSha256))) || !digest(m.datasetSha256)
    || (m.partition !== "development" && m.partition !== "holdout")
    || m.dataClass !== "reviewed-public-synthetic"
    || (subscription ? m.mode !== "subscription" : (m.mode !== "loopback" && m.mode !== "provider"))
    || !bounded(m.provider, 128) || !bounded(m.model, 256)
    || !bounded(m.declaredDestination, 512) || !bounded(m.declaredRetention, 512)
    || !bounded(m.ledgerRoot, 4096) || !isAbsolute(m.ledgerRoot) || resolve(m.ledgerRoot) !== m.ledgerRoot
    || !integer(m.maxAttempts, 1, 500) || !integer(m.maxRequestBytes, 1, canonical ? 48_000 : 36_000)
    || !integer(m.maxTotalRequestBytes, 1, canonical ? 24_000_000 : 18_000_000)
    || !integer(m.reserveMicrosPerAttempt, 0, 1_000_000_000)
    || !integer(m.maxReservedMicros, 0, 1_000_000_000)
    || m.operatorReview !== "confirmed"
    || (subscription && (m.provider !== SUBSCRIPTION_PROVIDER || m.model !== SUBSCRIPTION_MODEL
      || m.declaredDestination !== SUBSCRIPTION_ENDPOINT || m.thinkingLevel !== "low" || m.usagePolicy !== "included-only"
      || !bounded(m.authFile,4096) || !isAbsolute(m.authFile) || resolve(m.authFile)!==m.authFile
      || m.externalControls !== "confirmed" || m.reserveMicrosPerAttempt !== 0 || m.maxReservedMicros !== 0))
    || (m.mode === "loopback" && (m.externalControls !== "not-applicable"
      || m.reserveMicrosPerAttempt !== 0 || m.maxReservedMicros !== 0))
    || (m.mode === "provider" && (m.externalControls !== "confirmed"
      || m.reserveMicrosPerAttempt === 0 || m.maxReservedMicros === 0)))
    throw new Error("invalid_run_manifest");
  return Object.freeze(m as Manifest);
}

type Planned<R> = Readonly<{ id: string; request: R }>;
/** Parse the entire corpus before sending a single request. The approved
 * raw manifest fingerprint binds all fields, including the exact corpus bytes,
 * partition, destination declarations and budgets. No gold labels or original
 * session/turn identifiers are sent to the assessor. */
function planRequests<R>(manifestRaw: string, goldRaw: string, protocol: Protocol,
  build: (raw: string, partition: Partition) => readonly Planned<R>[], subscription = false) {
  const manifest = readManifest(manifestRaw, protocol, subscription);
  if (hash(goldRaw) !== manifest.datasetSha256) throw new Error("dataset_fingerprint_mismatch");
  const selected = build(goldRaw, manifest.partition);
  if (!selected.length || selected.length > manifest.maxAttempts) throw new Error("attempt_budget_exceeded");
  let bytes = 0;
  const requests = selected.map(({id,request}) => {
    const size = Buffer.byteLength(JSON.stringify(request));
    if (size > manifest.maxRequestBytes) throw new Error("request_budget_exceeded");
    bytes += size;
    return Object.freeze({ id, request });
  });
  if (bytes > manifest.maxTotalRequestBytes) throw new Error("total_request_budget_exceeded");
  const reservedMicros = requests.length * manifest.reserveMicrosPerAttempt;
  if (reservedMicros > manifest.maxReservedMicros) throw new Error("estimated_spend_budget_exceeded");
  const requestSetSha256 = hash(JSON.stringify(requests.map(item => item.request)));
  if (manifest.protocol && requestSetSha256 !== manifest.requestSetSha256) throw new Error("request_set_fingerprint_mismatch");
  const summary = Object.freeze({ fingerprint: hash(manifestRaw), datasetSha256: manifest.datasetSha256,
    ...(manifest.protocol ? { protocol: manifest.protocol, requestSetSha256 } : {}),
    ...(subscription ? { thinkingLevel: manifest.thinkingLevel, usagePolicy: manifest.usagePolicy, authentication: "stored-oauth-read-only",
      includedQuotaEnforcedHere: false } : {}),
    partition: manifest.partition, dataClass: manifest.dataClass, mode: manifest.mode,
    provider: manifest.provider, model: manifest.model, declaredDestination: manifest.declaredDestination,
    declaredRetention: manifest.declaredRetention, plannedAttempts: requests.length,
    plannedRequestBytes: bytes, reservedMicros, actualProviderSpend: null,
    providerBillingLimitEnforcedHere: false });
  return { manifest, requests, summary };
}

function propositionRequests(raw:string,partition:Partition,quoteOnly:SubscriptionPropositionMode=false) {
  return (quoteOnly==="quotes-typed-v1"?parseTypedSemanticBenchmark(raw):parseSemanticBenchmark(raw)).filter(row => row.partition === partition).map((row,i) => ({
    id:row.id,request:semanticRequest({sessionId:"benchmark-session",turnId:"case-"+(i+1),text:row.original.text},subscriptionPropositionFormat(quoteOnly)),
  }));
}
function plan(manifestRaw: string, goldRaw: string, subscription = false, quoteOnly:SubscriptionPropositionMode=false) {
  return planRequests(manifestRaw, goldRaw, subscriptionPropositionProtocol(quoteOnly),
    subscription?(raw,partition)=>subscriptionPropositionRequests(raw,partition,quoteOnly):propositionRequests,subscription);
}
function canonicalPlan(manifestRaw: string, goldRaw: string, subscription = false) {
  return planRequests(manifestRaw, goldRaw, "canonical-relations-v1", prepareCanonicalBenchmark,subscription);
}
function subscriptionPropositionRequests(raw:string,partition:Partition,quoteOnly:SubscriptionPropositionMode=false) {
  return propositionRequests(raw,partition,quoteOnly).map(item=>({id:item.id,request:parseSubscriptionPropositionRequest(item.request,quoteOnly)}));
}
export function describeSubscriptionPropositionRun(goldRaw:string,partition:Partition,quoteOnly:SubscriptionPropositionMode=false) {
  if(partition!=="development"&&partition!=="holdout")throw Error("invalid_partition");
  const requests=subscriptionPropositionRequests(goldRaw,partition,quoteOnly).map(item=>item.request);
  if(!requests.length)throw Error("empty_benchmark_partition");
  return {protocol:subscriptionPropositionProtocol(quoteOnly),partition,datasetSha256:hash(goldRaw),
    requestSetSha256:hash(JSON.stringify(requests)),plannedAttempts:requests.length,
    plannedRequestBytes:requests.reduce((total,request)=>total+Buffer.byteLength(JSON.stringify(request)),0)};
}
export function prepareSubscriptionPropositionRun(manifestRaw:string,goldRaw:string,quoteOnly:SubscriptionPropositionMode=false) {
  return plan(manifestRaw,goldRaw,true,quoteOnly).summary;
}
export function prepareSubscriptionCanonicalRun(manifestRaw:string,goldRaw:string) {
  return canonicalPlan(manifestRaw,goldRaw,true).summary;
}
export function prepareSemanticBenchmarkRun(manifestRaw: string, goldRaw: string) {
  return plan(manifestRaw, goldRaw).summary;
}
/** No execution or ledger access. Hash exactly the ordered request array. */
export function describeCanonicalBenchmarkRun(goldRaw: string, partition: Partition) {
  const requests = prepareCanonicalBenchmark(goldRaw, partition).map(item => item.request);
  return { protocol: "canonical-relations-v1" as const, partition, datasetSha256: hash(goldRaw),
    requestSetSha256: hash(JSON.stringify(requests)), plannedAttempts: requests.length,
    plannedRequestBytes: requests.reduce((total, request) => total + Buffer.byteLength(JSON.stringify(request)), 0) };
}
export function prepareCanonicalBenchmarkRun(manifestRaw: string, goldRaw: string) {
  return canonicalPlan(manifestRaw, goldRaw).summary;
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
type RunInput<R> = {
  manifestRaw: string; goldRaw: string; approvedFingerprint: string;
  createAdapter: (context: BenchmarkRunContext) => { assess(request: R): Promise<unknown> };
};
type Sanitized = { response: unknown; state: "invalid_response" | "proposal_only" | "model_abstained" | "relations_validated" };
async function execute<R,S>(input: RunInput<R>, prepared: ReturnType<typeof planRequests<R>>,
  sanitize: (request:R, raw:unknown) => Sanitized, score:(gold:string,predictions:string,partition:Partition)=>S) {
  const { goldRaw, approvedFingerprint, createAdapter } = input;
  const { manifest, requests, summary } = prepared;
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
    let telemetry: ReturnType<typeof readSubscriptionResult>["telemetry"] | undefined;
    let diagnostic:SemanticDiagnostic|undefined;
    let sanitized:Sanitized;
    let validatingResult=false;
    try {
      raw = await adapter.assess(item.request);
      validatingResult=true;
      if (manifest.mode === "subscription") {
        const verified = readSubscriptionResult(raw);
        raw = verified.response; telemetry = verified.telemetry; diagnostic=verified.diagnostic;
      }
      sanitized=sanitize(item.request,raw);
      // Diagnostic is advisory; no label can authorize a response that the
      // unchanged strict scorer/validator rejects. Reject contradictory
      // metadata rather than journaling it as a genuine worker observation.
      if(diagnostic!==undefined) {
        const expected=diagnostic==="accepted"?"proposal_only":
          diagnostic==="model_abstained"?"model_abstained":"invalid_response";
        if((manifest.protocol!=="propositions"&&manifest.protocol!=="propositions-quote-v1"&&manifest.protocol!=="propositions-quote-v2"&&manifest.protocol!=="propositions-typed-quote-v1")||sanitized.state!==expected||(diagnostic==="label_kind"&&manifest.protocol!=="propositions-typed-quote-v1"))
          throw new Error("inconsistent_proposition_diagnostic");
      }
    }
    catch(error) {
      transportFailures++;
      const failure=manifest.mode==="subscription"?
        (validatingResult?transportFailure("result_invalid",telemetry?"attempted":"unknown"):
          failureFromError(error)??transportFailure("unknown","unknown")):undefined;
      appendDurable(journal, { attempt: attempted, state: "transport_failed", ...(failure?{failure}:{}), elapsedMs: Math.max(0, performance.now() - started) });
      break;
    }
    const {response,state} = sanitized;
    if (state === "model_abstained") modelAbstentions++;
    else if (state === "invalid_response") invalidResponses++;
    // Only validator-detached source-bound proposals, a valid abstention,
    // or a sanitized invalid envelope are persisted. No raw model errors.
    const prediction = { id: item.id, response };
    appendDurable(predictionPath, prediction);
    predictions.push(JSON.stringify(prediction) + "\n");
    appendDurable(journal, { attempt: attempted, state, ...(telemetry ? { telemetry } : {}),
      ...(diagnostic!==undefined?{diagnostic}:{}), elapsedMs: Math.max(0, performance.now() - started) });
  }
  const report = {
    ...summary, attempted, transportFailures, invalidResponses, modelAbstentions,
    complete: attempted === requests.length && transportFailures === 0,
    // These are local worker invocations, not measured provider HTTP calls or billing.
    actualProviderRequests: null, actualProviderSpend: null,
    scoring: score(goldRaw, predictions.join(""), manifest.partition),
  };
  writeExclusive(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n");
  syncDirectory(directory);
  return report;
}

function sanitizeProposition(request:SemanticRequest,raw:unknown):Sanitized {
    const review=validateSemanticProposal(request,raw);
    if (review.status === "proposal_only") return {response:review.result,state:"proposal_only"};
    if (review.reason === "model_abstained") return {response:{version:1,sourceHash:request.source.hash,outcome:"abstain",propositions:[]},state:"model_abstained"};
    return {response:{},state:"invalid_response"};
}
function sanitizeCanonical(request:CanonicalContextRequest,raw:unknown):Sanitized {
  const response=sanitizeCanonicalResponse(request,raw);
  return response === null ? {response:null,state:"invalid_response"} : {response,state:"relations_validated"};
}
export async function runApprovedSemanticBenchmark(input: RunInput<SemanticRequest> & {
  createAdapter: (context: BenchmarkRunContext) => SemanticAdapter;
}) {
  return execute(input,plan(input.manifestRaw,input.goldRaw),sanitizeProposition,scoreSemanticBenchmark);
}
export async function runApprovedCanonicalBenchmark(input: RunInput<CanonicalContextRequest>) {
  return execute(input,canonicalPlan(input.manifestRaw,input.goldRaw),sanitizeCanonical,scoreCanonicalBenchmark);
}
export async function runApprovedSubscriptionPropositionRun(input:RunInput<SemanticRequest>,quoteOnly:SubscriptionPropositionMode=false) {
  if(quoteOnly==="quotes-typed-v1")throw Error("explicit_typed_runner_required");
  return execute(input,plan(input.manifestRaw,input.goldRaw,true,quoteOnly),sanitizeProposition,scoreSemanticBenchmark);
}
export async function runApprovedSubscriptionTypedPropositionRun(input:RunInput<SemanticRequest>) {
  return execute(input,plan(input.manifestRaw,input.goldRaw,true,"quotes-typed-v1"),(req,raw)=>{
    const checked=inspectTypedSemanticProposal(req,raw,"normalized");
    return checked.review.status==="proposal_only"?{response:checked.review.result,state:"proposal_only"}:
      checked.diagnostic==="model_abstained"?{response:{version:1,sourceHash:req.source.hash,outcome:"abstain",propositions:[]},state:"model_abstained"}:
      {response:{},state:"invalid_response"};
  },scoreTypedSemanticBenchmark);
}
export async function runApprovedSubscriptionCanonicalRun(input:RunInput<CanonicalContextRequest>) {
  return execute(input,canonicalPlan(input.manifestRaw,input.goldRaw,true),sanitizeCanonical,scoreCanonicalBenchmark);
}
