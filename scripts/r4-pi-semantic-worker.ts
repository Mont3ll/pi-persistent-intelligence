/**
 * Opt-in R4 semantic inference worker for the Pi SDK.
 *
 * No production hook imports this module. Invoke only through the existing
 * hard-deadline commandSemanticAdapter from the read-only evaluator:
 *
 * PI_R4_MODEL_BIN=bun
 * PI_R4_MODEL_ARGS='["scripts/r4-pi-semantic-worker.ts"]'
 * PI_R4_PI_PROVIDER=<explicit provider>
 * PI_R4_PI_MODEL=<explicit model id>
 * bun scripts/r4-semantic-evaluate.ts <privacy-reviewed-labelled.jsonl>
 *
 * The worker does not emit prompts or raw error messages. Its SDK session is
 * in-memory, tools disabled and resource discovery disabled. Its process still
 * inherits ambient OS/network privileges; isolate it at the OS level for
 * private real-session inputs. An outer subprocess hard timeout is required.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectSemanticProposal, inspectQuoteSemanticProposal, inspectTypedSemanticProposal, type SemanticDiagnostic, type SemanticRequest } from "../src/semantic-assessment";
import { assertSuccessfulSemanticCompletion } from "../src/semantic-completion";
import { parseCanonicalWorkerRequest, sanitizeCanonicalResponse } from "../src/semantic-canonical-wire";
import { CANONICAL_CONTEXT_MAX_BYTES } from "../src/semantic-canonical-context";
import { SUBSCRIPTION_PROVIDER,SUBSCRIPTION_MODEL,subscriptionCredentials,assertSubscriptionModel,installSubscriptionFetchGuard,subscriptionTelemetry,parseSubscriptionPropositionRequest, type SubscriptionPropositionMode } from "../src/semantic-subscription";

import {transportFailure,type TransportFailureCode} from "../src/semantic-transport-diagnostic";

const SDK_PACKAGE="@earendil-works/pi-coding-agent";
let failureCode:TransportFailureCode="request_invalid";
let observedGuard:ReturnType<typeof installSubscriptionFetchGuard>|undefined;

/** The CLI invokes this in a private, no-credential child before reservation.
 * Import from THIS installed worker (not the cwd or global Bun installation).
 * No inference or SDK session; deny fetch throughout import. The CLI disables
 * Bun auto-install. This is an import/shape check, not network isolation. */
async function preflightSdk(){
 const original=globalThis.fetch;
 globalThis.fetch=(async()=>{throw Error("offline_preflight_fetch_denied");}) as typeof fetch;
 try{
  failureCode="sdk_unavailable";
  const sdk=await import(SDK_PACKAGE);
  failureCode="sdk_incompatible";
  if(typeof sdk.SettingsManager?.inMemory!=="function"||typeof sdk.DefaultResourceLoader!=="function"
    ||typeof sdk.ModelRuntime?.create!=="function"||typeof sdk.createAgentSession!=="function"
    ||typeof sdk.SessionManager?.inMemory!=="function")throw Error("incompatible_sdk");
  process.stdout.write(JSON.stringify({sdk:"available"})+"\n");
 }finally{globalThis.fetch=original;}
}

const MAX_REQUEST_BYTES = 36_000;
const MAX_MODEL_OUTPUT = 64 * 1024;
const MODEL_TIMEOUT_MS = 15_000;
import {parsePairedDispatch} from "../src/semantic-paired-dispatch";
import {systemInstruction,canonicalInstruction} from "../src/semantic-projection";

function assertInput(raw: unknown): asserts raw is SemanticRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid_request");
  const r = raw as Partial<SemanticRequest>;
  if (r.version !== 1 || !r.source || r.source.role !== "user"
    || typeof r.source.text !== "string" || r.source.text.length === 0
    || r.source.text.length > 32_000 || typeof r.source.hash !== "string"
    || typeof r.source.sessionId !== "string" || typeof r.source.turnId !== "string"
    || typeof r.instructions !== "string") throw new Error("invalid_request");
}

async function run(): Promise<void> {
  const args=process.argv.slice(2);
  if(args.length===1 && args[0]==="--offline-paired-projection"){
    const {projectOfflineArm}=await import("../src/semantic-projection");
    const bytes=readFileSync(0);
    if(bytes.length>128000)throw Error("frame_limit");
    const wire=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
    process.stdout.write(JSON.stringify(projectOfflineArm(wire))+"\n");
    return;
  }
  if(args.length===1&&args[0]==="--subscription-preflight"){await preflightSdk();return;}
  const subscription=args[0]==="--subscription";
  const paired=subscription && args.length===3 && args[1]==="--paired-v1"
    ?parsePairedDispatch(readFileSync(0),args[2]!) : undefined;
  const mode=paired?[paired.kind==="canonical"?"--canonical":"--typed-quote-v1"]:subscription?args.slice(1):args;
  const canonical=mode.length===1 && mode[0]==="--canonical";
  const quoteOnly:SubscriptionPropositionMode=subscription&&mode.length===1&&mode[0]==="--typed-quote-v1"
    ?"quotes-typed-v1":subscription&&mode.length===1&&mode[0]==="--quote-v2"
    ?"quotes-v2":subscription&&mode.length===1&&mode[0]==="--quote";
  if (mode.length && !canonical && !quoteOnly) throw new Error("invalid_worker_mode");
  const provider = process.env.PI_R4_PI_PROVIDER?.trim();
  const modelId = process.env.PI_R4_PI_MODEL?.trim();
  if (!provider || !modelId) throw new Error("explicit_model_required");
  failureCode="credential_unavailable";
  const apiKey = process.env.PI_R4_PI_API_KEY?.trim();
  if (subscription ? (!!apiKey||provider!==SUBSCRIPTION_PROVIDER||modelId!==SUBSCRIPTION_MODEL||!process.env.PI_R4_SUBSCRIPTION_AUTH_FILE) : !apiKey)
    throw new Error("explicit_model_credential_required");
  failureCode="request_invalid";
  const bytes = paired ? Buffer.from(paired.payload) : readFileSync(0);
  if (bytes.byteLength > (canonical ? CANONICAL_CONTEXT_MAX_BYTES : MAX_REQUEST_BYTES)) throw new Error("request_too_large");
  const input = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  let parsed: unknown;
  try { parsed = JSON.parse(input) as unknown; }
  catch { throw new Error("invalid_request_json"); }
  const canonicalRequest = canonical ? parseCanonicalWorkerRequest(parsed) : undefined;
  if (canonical && !canonicalRequest) throw new Error("invalid_canonical_request");
  if (!canonical) {
    assertInput(parsed);
    if(subscription)parsed=parseSubscriptionPropositionRequest(parsed,quoteOnly);
  }
  const selectedSystemInstruction=paired?.system ?? (canonical ? canonicalInstruction : systemInstruction);
  const promptPayload=JSON.stringify(canonicalRequest ?? parsed);
  if(paired && paired.payload!==promptPayload)throw Error("paired_payload_changed");

  // Optional SDK import: not loaded in normal PI extension/runtime paths.
  const sdkPackage = SDK_PACKAGE;
  // Pi 1.4.0 removed getModel() from the pi-ai root entrypoint.
  // Use the same isolated ModelRuntime that creates the SDK session;
  // its getModel() is the supported catalog lookup and avoids the legacy
  // pi-ai/compat shim and a second, potentially divergent model registry.
  failureCode="credential_unavailable";
  const credentials=subscription?subscriptionCredentials(process.env.PI_R4_SUBSCRIPTION_AUTH_FILE!):undefined;
  const guard=credentials?installSubscriptionFetchGuard(credentials,promptPayload,selectedSystemInstruction):undefined;
  observedGuard=guard;
  failureCode="sdk_unavailable";
  const sdk = await import(sdkPackage);
  failureCode="resource_load_failed";

  const sandbox = mkdtempSync(join(tmpdir(), "pi-r4-llm-eval-"));
  const agentDir = join(sandbox, "agent");
  mkdirSync(agentDir, { recursive: true });
  let session: {
    prompt(msg: string): Promise<void>;
    getLastAssistantText(): string | undefined;
    getActiveToolNames(): string[];
    agent: { state: { messages: Array<{ role: string; stopReason?: string; errorMessage?: string }>;
      errorMessage?: string; isStreaming?: boolean } };
    isStreaming: boolean;
    dispose(): void;
    abort(): Promise<void> | void;
  } | undefined;
  let deadlineExpired = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    let fixedPromptProjections=0;
    const settingsManager = sdk.SettingsManager.inMemory(subscription
      ? {compaction:{enabled:false},cacheWarming:"off",transport:"sse",retry:{enabled:false,maxRetries:0,provider:{maxRetries:0}}}
      : { compaction: { enabled: false } });
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: sandbox, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true,
      systemPromptOverride: () => selectedSystemInstruction,
      // SDK 1.10.0 augments systemPromptOverride with model/cwd sections.
      // This one locally defined hook uses the supported exact forced prompt
      // projection instead. No discovered or externally supplied extension.
      ...(subscription?{extensionFactories:[(pi:{on(event:"before_agent_start",handler:()=>{systemPrompt:string}):void})=>{
        pi.on("before_agent_start",()=>{fixedPromptProjections++;return {systemPrompt:selectedSystemInstruction};});
      }]}:{}),
    });
    await resourceLoader.reload();
    const loaded=resourceLoader.getExtensions();
    const extensions=loaded.extensions as Array<{path:string}>;
    if (extensions.length !== (subscription?1:0)
      || (subscription&&(extensions[0]?.path!=="<inline:1>"||loaded.errors.length!==0))
      || resourceLoader.getSkills().skills.length !== 0
      || resourceLoader.getAgentsFiles().agentsFiles.length !== 0) {
      throw new Error("unexpected_discovered_resources");
    }
    // Default mode uses only an ephemeral explicit key. Subscription mode
    // uses an explicitly approved read-only OAuth store; no refresh writes.
    failureCode="model_unavailable";
    const modelRuntime = await sdk.ModelRuntime.create(subscription
      ? {credentials,modelsPath:null,allowModelNetwork:false}
      : {authPath:join(agentDir,"auth.json"),modelsPath:join(agentDir,"models.json")});
    if(subscription) {
      if(!modelRuntime.isUsingOAuth(provider)||!modelRuntime.isUsingSubscription(provider))
        throw new Error("subscription_route_unavailable");
    } else {
      if (!apiKey) throw new Error("explicit_model_credential_required");
      await modelRuntime.setRuntimeApiKey(provider, apiKey);
    }
    const model = modelRuntime.getModel(provider, modelId);
    if (!model) throw new Error("model_unavailable");
    if (model.provider !== provider || model.id !== modelId)
      throw new Error("model_identity_mismatch");
    if(subscription)assertSubscriptionModel(model);
    failureCode="session_init_failed";
    const created = await sdk.createAgentSession({
      cwd: sandbox, agentDir, model, thinkingLevel: subscription?"low":"off", modelRuntime,
      noTools: "all", tools: [], customTools: [],
      sessionManager: sdk.SessionManager.inMemory(),
      settingsManager, resourceLoader,
    });
    session = created.session;
    if(subscription) {
      if(created.session.thinkingLevel!=="low")throw new Error("subscription_effort_mismatch");
      await created.session.bindExtensions({});
    }
    if (session.getActiveToolNames().length !== 0) throw new Error("tools_not_disabled");
    deadline = setTimeout(() => {
      // An SDK prompt() may resolve normally with a partial assistant message
      // after abort. Latch the deadline independently of its return status.
      deadlineExpired = true;
      try { void Promise.resolve(session?.abort()).catch(() => {}); }
      catch { /* the deadline remains latched */ }
    }, subscription?45_000:MODEL_TIMEOUT_MS);
    failureCode="prompt_failed";
    await session.prompt(promptPayload);
    failureCode="completion_incomplete";
    // The inference lifetime ends with prompt completion, not with JSON
    // serialization; preserve any deadline already latched by the timer.
    if (deadline) { clearTimeout(deadline); deadline = undefined; }
    if (!session) throw new Error("missing_session");
    // Pi's completed assistant message carries stopReason. A buffered JSON
    // string from an aborted/error/deferred/length-limited stream is NOT a
    // successful inference, irrespective of parseability.
    assertSuccessfulSemanticCompletion({
      messages: session.agent.state.messages,
      errorMessage: session.agent.state.errorMessage,
      isStreaming: session.isStreaming,
    }, deadlineExpired);
    failureCode="result_invalid";
    let telemetry:ReturnType<typeof subscriptionTelemetry>|undefined;
    if(subscription){
      if(fixedPromptProjections!==1)throw new Error("subscription_prompt_projection_mismatch");
      guard!.assertComplete();
      const messages=session.agent.state.messages;
      telemetry=subscriptionTelemetry(messages[messages.length-1]);
    }
    const result = session.getLastAssistantText();
    if (!result || Buffer.byteLength(result) > MAX_MODEL_OUTPUT) throw new Error("invalid_model_output");
    if (canonicalRequest) {
      // JSON-encoded TEXT for the relation scorer; never emit raw invalid model output.
      const response=sanitizeCanonicalResponse(canonicalRequest,result);
      process.stdout.write(JSON.stringify(subscription?{response,telemetry}:response) + "\n");
      return;
    }
    let output: unknown;
    try { output = JSON.parse(result) as unknown; }
    catch { throw new Error("invalid_model_json"); }
    // Validate and detach subscription output before it crosses the worker
    // boundary. Invalid envelopes are scored as invalid, not emitted raw.
    let diagnostic:SemanticDiagnostic|undefined;
    if(subscription){
      const request=parseSubscriptionPropositionRequest(parsed,quoteOnly);
      const inspected=quoteOnly==="quotes-typed-v1"?inspectTypedSemanticProposal(request,output):quoteOnly?inspectQuoteSemanticProposal(request,output):inspectSemanticProposal(request,output);
      const review=inspected.review;
      diagnostic=inspected.diagnostic;
      output=review.status==="proposal_only"?review.result:review.reason==="model_abstained"
        ?{version:1,sourceHash:request.source.hash,outcome:"abstain",propositions:[]}:{};
    }
    if(subscription)process.stdout.write(JSON.stringify({response:output,telemetry,diagnostic}) + "\n");
    else process.stdout.write(JSON.stringify(output) + "\n");
  } finally {
    if (deadline) clearTimeout(deadline);
    session?.dispose();
    guard?.restore();
    rmSync(sandbox, { recursive: true, force: true });
  }
}

try {
  await run();
} catch {
  if(process.argv[2]==="--subscription"||process.argv[2]==="--subscription-preflight"){
    const code=observedGuard?.failure()??failureCode;
    process.stderr.write(JSON.stringify(transportFailure(code,observedGuard?.attempts()?"attempted":"not_attempted"))+"\n");
  }else process.stderr.write("semantic_worker_unavailable\n");
  process.exitCode = 1;
}
