/** Explicit, read-only Codex OAuth route for synthetic benchmark subprocesses.
 * This is not a general network sandbox or a service-side quota control. */
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import * as zlib from "node:zlib";
import { semanticRequest, isSemanticDiagnostic, type SemanticDiagnostic, type SemanticRequest, type SemanticRequestFormat } from "./semantic-assessment";
import { scanSecrets } from "./secret-scanner";
export const SUBSCRIPTION_PROVIDER="openai-codex";
export const SUBSCRIPTION_MODEL="gpt-6.1-terra";
export const SUBSCRIPTION_API="openai-codex-responses";
export const SUBSCRIPTION_BASE="https://chatgpt.com/backend-api";
export const SUBSCRIPTION_ENDPOINT=SUBSCRIPTION_BASE+"/codex/responses";
const error=()=>new Error("subscription_boundary_rejected");
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const exact=(v:Record<string,unknown>,keys:readonly string[])=>Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
type OAuth=Record<string,unknown>&{type:"oauth";access:string;refresh:string;expires:number};
type Operation={signal?:AbortSignal};
/** Preserve the existing boolean API (false=offsets, true=quote v1).
 * The new semantic instruction experiment has an explicit third mode.
 * Never treat an arbitrary truthy value as an approved protocol. */
export type SubscriptionPropositionMode = boolean | "quotes-v2" | "quotes-typed-v1";
export function subscriptionPropositionFormat(mode:SubscriptionPropositionMode):SemanticRequestFormat {
  if(mode===false)return "offsets";
  if(mode===true)return "quotes";
  if(mode==="quotes-v2")return "quotes-v2";
  if(mode==="quotes-typed-v1")return "quotes-typed-v1";
  throw error();
}
export function subscriptionPropositionProtocol(mode:SubscriptionPropositionMode) {
  const format=subscriptionPropositionFormat(mode);
  return format==="offsets"?"propositions" as const:format==="quotes"?"propositions-quote-v1" as const:format==="quotes-v2"?"propositions-quote-v2" as const:"propositions-typed-quote-v1" as const;
}
/** Strict benchmark-only proposition envelope. The source and instructions
 * must be exactly those produced by the explicitly selected constructor. */
export function parseSubscriptionPropositionRequest(raw:unknown,quoteOnly:SubscriptionPropositionMode=false):SemanticRequest {
  if(!obj(raw)||!exact(raw,["version","source","instructions"])||raw.version!==1||!obj(raw.source)
    ||!exact(raw.source,["role","sessionId","turnId","hash","text"])
    ||raw.source.role!=="user"||raw.source.sessionId!=="benchmark-session"
    ||typeof raw.source.turnId!=="string"||!/^case-(?:[1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$/.test(raw.source.turnId)
    ||typeof raw.source.text!=="string"||!raw.source.text.trim()||raw.source.text.length>32_000
    ||scanSecrets(raw.source.text).hasHighConfidenceSecret)throw error();
  const req=semanticRequest({sessionId:raw.source.sessionId,turnId:raw.source.turnId,text:raw.source.text},subscriptionPropositionFormat(quoteOnly));
  if(raw.source.hash!==req.source.hash||raw.instructions!==req.instructions)throw error();
  return req;
}
/** Re-read the owner-selected file. No credentials copied to a ledger or
 * persisted separately. Deny refresh BEFORE invoking any SDK write callback.
 * Ordinary Pi login/refresh is outside this short-lived benchmark worker. */
export function subscriptionCredentials(authFile:string) {
  if(!isAbsolute(authFile)||resolve(authFile)!==authFile||realpathSync(authFile)!==authFile)throw error();
  const read=():OAuth=>{
    const fd=openSync(authFile,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const stat=fstatSync(fd);
      if(!stat.isFile()||(stat.mode&0o077)!==0||(typeof process.getuid==="function"&&stat.uid!==process.getuid())
        ||stat.size>1_048_576)throw error();
      const bytes=readFileSync(fd);if(bytes.length>1_048_576)throw error();
      const data:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
      if(!obj(data))throw error();
      const entry=data[SUBSCRIPTION_PROVIDER];
      if(!obj(entry)||entry.type!=="oauth"||typeof entry.access!=="string"||!entry.access
        ||typeof entry.refresh!=="string"||!entry.refresh||typeof entry.expires!=="number"
        ||!Number.isSafeInteger(entry.expires)||entry.expires<=Date.now()+360_000)throw error();
      return structuredClone(entry) as OAuth;
    } finally {closeSync(fd);}
  };
  // Validate immediately, and again on every actual credential read.
  read();
  return {
    async read(provider:string,options?:Operation) {
      options?.signal?.throwIfAborted();
      return provider===SUBSCRIPTION_PROVIDER?read():undefined;
    },
    async list(options?:Operation) {
      options?.signal?.throwIfAborted();read();
      return [{providerId:SUBSCRIPTION_PROVIDER,type:"oauth" as const}];
    },
    async modify():Promise<never>{throw error();},
    async delete():Promise<never>{throw error();},
  };
}
export function assertSubscriptionModel(model:unknown) {
  if(!obj(model)||model.provider!==SUBSCRIPTION_PROVIDER||model.id!==SUBSCRIPTION_MODEL
    ||model.api!==SUBSCRIPTION_API||model.baseUrl!==SUBSCRIPTION_BASE
    ||model.reasoning!==true||!obj(model.thinkingLevelMap)||model.thinkingLevelMap.low!=="low")throw error();
}
// JSON escaping can expand the original bounded request. Limit both the
// encoded wire and decoded body; no unrestricted compressed input allocation.
export const SUBSCRIPTION_WIRE_MAX_BYTES=128*1024;
async function readSubscriptionWireBody(request:Request):Promise<unknown> {
  const encoding=request.headers.get("content-encoding");
  if(encoding!==null&&encoding!=="identity"&&encoding!=="zstd")throw error();
  const stream=request.clone().body;
  if(!stream)throw error();
  const reader=stream.getReader();
  const chunks:Uint8Array[]=[];
  let size=0,ended=false;
  try {
    for(;;){
      const item=await reader.read();
      if(item.done){ended=true;break;}
      size+=item.value.byteLength;
      if(size>SUBSCRIPTION_WIRE_MAX_BYTES)throw error();
      chunks.push(item.value);
    }
  } finally {
    if(!ended)void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
  const encoded=Buffer.concat(chunks);
  const bytes=encoding==="zstd"
    ?zlib.zstdDecompressSync(encoded,{maxOutputLength:SUBSCRIPTION_WIRE_MAX_BYTES})
    :encoded;
  if(!bytes.byteLength||bytes.byteLength>SUBSCRIPTION_WIRE_MAX_BYTES)throw error();
  return JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes)) as unknown;
}
const sdkWireKeys=new Set(["model","store","stream","input","text","include","prompt_cache_key",
  "tool_choice","parallel_tool_calls","max_output_tokens","temperature","service_tier","tools","reasoning"]);
/** SDK v1.10.0 uses a leading developer string, followed by a single user
 * input_text item. Never accept an arbitrary developer message, prefix match,
 * additional context, configuration_update item or extra content part. */
function exactSubscriptionInput(value:unknown,requestText:string,systemText:string):boolean {
  if(!Array.isArray(value)||value.length!==2)return false;
  const [developer,user]=value;
  if(!obj(developer)||!exact(developer,["role","content"])||developer.role!=="developer"||developer.content!==systemText
    ||!obj(user)||!exact(user,["role","content"])||user.role!=="user")return false;
  const parts=user.content;
  return Array.isArray(parts)&&parts.length===1&&obj(parts[0])
    &&exact(parts[0],["type","text"])&&parts[0].type==="input_text"&&parts[0].text===requestText;
}
function validSubscriptionWire(body:unknown,requestText:string,systemText:string):body is Record<string,unknown> {
  if(!obj(body)||Object.keys(body).some(k=>!sdkWireKeys.has(k))
    ||body.model!==SUBSCRIPTION_MODEL||body.stream!==true||body.store!==false
    ||!obj(body.reasoning)||body.reasoning.effort!=="low"
    ||Object.keys(body.reasoning).some(k=>k!=="effort"&&k!=="summary")
    ||(body.reasoning.summary!==undefined&&body.reasoning.summary!=="auto")
    ||(body.tools!==undefined&&(!Array.isArray(body.tools)||body.tools.length!==0))
    ||(body.service_tier!==undefined&&body.service_tier!=="default"&&body.service_tier!=="auto")
    ||(body.tool_choice!==undefined&&body.tool_choice!=="auto"&&body.tool_choice!=="none")
    ||(body.parallel_tool_calls!==undefined&&typeof body.parallel_tool_calls!=="boolean")
    ||(body.prompt_cache_key!==undefined&&(typeof body.prompt_cache_key!=="string"||!/^[A-Za-z0-9_-]{1,64}$/.test(body.prompt_cache_key)))
    ||(body.text!==undefined&&(!obj(body.text)||!exact(body.text,["verbosity"])||!["low","medium","high"].includes(String(body.text.verbosity))))
    ||(body.include!==undefined&&(!Array.isArray(body.include)||body.include.length!==1||body.include[0]!=="reasoning.encrypted_content"))
    ||(body.max_output_tokens!==undefined&&(typeof body.max_output_tokens!=="number"||!Number.isSafeInteger(body.max_output_tokens)||body.max_output_tokens<=0||body.max_output_tokens>1_000_000))
    ||(body.temperature!==undefined&&(typeof body.temperature!=="number"||!Number.isFinite(body.temperature)||body.temperature<0||body.temperature>2)))
    return false;
  return exactSubscriptionInput(body.input,requestText,systemText);
}
/** Allow exactly one fetch dispatch with the pinned OAuth bearer and request
 * identity. Explicit SSE settings disable WebSocket use in the supported SDK.
 * The guard checks the selected transport, not arbitrary process networking.
 * Mark attempts before dispatch, refuse redirects/retries, never log headers. */
export function installSubscriptionFetchGuard(credentials:ReturnType<typeof subscriptionCredentials>,requestText:string,systemText:string) {
  const original=globalThis.fetch;
  let attempts=0,denied=false;
  let failure:"guard_rejected"|"fetch_failed"|undefined;
  const reject=()=>{denied=true;failure="guard_rejected";throw error();};
  const dispatch=async(input:RequestInfo|URL,init?:RequestInit)=>{
    if(attempts!==0||denied)return reject();
    const request=new Request(input,init);
    if(request.url!==SUBSCRIPTION_ENDPOINT||request.method!=="POST")return reject();
    const credential=await credentials.read(SUBSCRIPTION_PROVIDER);
    if(!credential||request.headers.get("authorization")!=="Bearer "+credential.access)return reject();
    const body=await readSubscriptionWireBody(request);
    if(!validSubscriptionWire(body,requestText,systemText))return reject();
    // Send the validated JSON object, not unchecked compressed/trailing bytes.
    // Pi 1.10.0 itself uses plain JSON if compression is unavailable. This
    // normalization changes transport encoding only, never prompt contents.
    const normalized=JSON.stringify(body);
    if(Buffer.byteLength(normalized)>SUBSCRIPTION_WIRE_MAX_BYTES)return reject();
    const headers=new Headers(request.headers);
    headers.delete("content-encoding");headers.delete("content-length");
    headers.set("content-type","application/json");
    const forwarded=new Request(request,{headers,body:normalized,redirect:"error"});
    // Check again after asynchronous reads: concurrent calls cannot both win.
    if(attempts!==0||denied)return reject();
    attempts++;
    return original(forwarded,{redirect:"error"});
  };
  const guarded=async(input:RequestInfo|URL,init?:RequestInit)=>{
    try{return await dispatch(input,init);}catch{denied=true;failure??=attempts===0?"guard_rejected":"fetch_failed";throw error();}
  };
  globalThis.fetch=guarded as typeof fetch;
  return {attempts:()=>attempts,failure:()=>failure,assertComplete:()=>{if(attempts!==1||denied)throw error();},
    restore:()=>{globalThis.fetch=original;}};
}
const token=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const tokenFields=["input","output","cacheRead","cacheWrite","totalTokens"] as const;
type Telemetry={provider:typeof SUBSCRIPTION_PROVIDER;model:typeof SUBSCRIPTION_MODEL;api:typeof SUBSCRIPTION_API;
  thinkingLevel:"low";providerThinkingLevel:"low";observedFetches:1;
  reportedThinkingLevel:"low"|null;reportedProviderThinkingLevel:"low"|null;
  usage:Record<typeof tokenFields[number],number>&{reasoning:number|null}};
/** Only finite counts and pinned identity; never raw provider messages,
 * estimated monetary cost, auth data or arbitrary response metadata. */
export function subscriptionTelemetry(message:unknown):Telemetry {
  if(!obj(message)||message.role!=="assistant"||message.provider!==SUBSCRIPTION_PROVIDER||message.model!==SUBSCRIPTION_MODEL
    ||message.api!==SUBSCRIPTION_API||(message.thinkingLevel!==undefined&&message.thinkingLevel!=="low")
    ||(message.providerThinkingLevel!==undefined&&message.providerThinkingLevel!=="low")
    ||!obj(message.usage))throw error();
  const u=message.usage;
  if(!tokenFields.every(k=>token(u[k]))||(u.reasoning!==undefined&&!token(u.reasoning)))throw error();
  return {provider:SUBSCRIPTION_PROVIDER,model:SUBSCRIPTION_MODEL,api:SUBSCRIPTION_API,thinkingLevel:"low",
    providerThinkingLevel:"low",observedFetches:1,
    reportedThinkingLevel:message.thinkingLevel==="low"?"low":null,
    reportedProviderThinkingLevel:message.providerThinkingLevel==="low"?"low":null,usage:{
      input:u.input as number,output:u.output as number,cacheRead:u.cacheRead as number,cacheWrite:u.cacheWrite as number,
      totalTokens:u.totalTokens as number,reasoning:u.reasoning===undefined?null:u.reasoning as number}};
}
export function readSubscriptionResult(value:unknown):{response:unknown;telemetry:Telemetry;diagnostic?:SemanticDiagnostic} {
  if(!obj(value)||(!exact(value,["response","telemetry"])&&!exact(value,["response","telemetry","diagnostic"]))
    ||!obj(value.telemetry)||(Object.hasOwn(value,"diagnostic")&&!isSemanticDiagnostic(value.diagnostic)))throw error();
  const t=value.telemetry;
  if(!exact(t,["provider","model","api","thinkingLevel","providerThinkingLevel","reportedThinkingLevel","reportedProviderThinkingLevel","observedFetches","usage"])
    ||t.thinkingLevel!=="low"||t.providerThinkingLevel!=="low"
    ||(t.reportedThinkingLevel!==null&&t.reportedThinkingLevel!=="low")
    ||(t.reportedProviderThinkingLevel!==null&&t.reportedProviderThinkingLevel!=="low")||t.observedFetches!==1||!obj(t.usage)||!exact(t.usage,[...tokenFields,"reasoning"]))throw error();
  const u=t.usage;
  if(u.reasoning!==null&&!token(u.reasoning))throw error();
  return {response:value.response,...(isSemanticDiagnostic(value.diagnostic)?{diagnostic:value.diagnostic}:{}),
    telemetry:subscriptionTelemetry({...t,role:"assistant",
    thinkingLevel:t.reportedThinkingLevel??undefined,providerThinkingLevel:t.reportedProviderThinkingLevel??undefined,
    usage:{...u,reasoning:u.reasoning??undefined}})};
}
