/** Explicit, read-only Codex OAuth route for synthetic benchmark subprocesses.
 * This is not a general network sandbox or a service-side quota control. */
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { semanticRequest, type SemanticRequest } from "./semantic-assessment";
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
/** Strict benchmark-only proposition envelope. The source and instructions
 * must be exactly those produced by the unchanged accepted constructor. */
export function parseSubscriptionPropositionRequest(raw:unknown):SemanticRequest {
  if(!obj(raw)||!exact(raw,["version","source","instructions"])||raw.version!==1||!obj(raw.source)
    ||!exact(raw.source,["role","sessionId","turnId","hash","text"])
    ||raw.source.role!=="user"||raw.source.sessionId!=="benchmark-session"
    ||typeof raw.source.turnId!=="string"||!/^case-(?:[1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$/.test(raw.source.turnId)
    ||typeof raw.source.text!=="string"||!raw.source.text.trim()||raw.source.text.length>32_000
    ||scanSecrets(raw.source.text).hasHighConfidenceSecret)throw error();
  const req=semanticRequest({sessionId:raw.source.sessionId,turnId:raw.source.turnId,text:raw.source.text});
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
/** Allow exactly one fetch dispatch with the pinned OAuth bearer and request
 * identity. Explicit SSE settings disable WebSocket use in the supported SDK.
 * The guard checks the selected transport, not arbitrary process networking.
 * Mark attempts before dispatch, refuse redirects/retries, never log headers. */
export function installSubscriptionFetchGuard(credentials:ReturnType<typeof subscriptionCredentials>,requestText:string,systemText:string) {
  const original=globalThis.fetch;
  let attempts=0,denied=false;
  const reject=()=>{denied=true;throw error();};
  const exactInput=(value:unknown):boolean=>{
    if(!Array.isArray(value)||value.length!==1||!obj(value[0])||value[0].role!=="user"
      ||(value[0].type!==undefined&&value[0].type!=="message"))return false;
    const parts=value[0].content;
    return Array.isArray(parts)&&parts.length===1&&obj(parts[0])
      &&exact(parts[0],["type","text"])&&parts[0].type==="input_text"&&parts[0].text===requestText;
  };
  const dispatch=async(input:RequestInfo|URL,init?:RequestInit)=>{
    if(attempts!==0||denied)return reject();
    const request=new Request(input,init);
    if(request.url!==SUBSCRIPTION_ENDPOINT||request.method!=="POST")return reject();
    const credential=await credentials.read(SUBSCRIPTION_PROVIDER);
    if(!credential||request.headers.get("authorization")!=="Bearer "+credential.access)return reject();
    const body:unknown=JSON.parse(await request.clone().text());
    if(!obj(body)||body.model!==SUBSCRIPTION_MODEL||!obj(body.reasoning)||body.reasoning.effort!=="low"
      ||body.stream!==true||body.store!==false||body.previous_response_id!==undefined
      ||(body.tools!==undefined&&(!Array.isArray(body.tools)||body.tools.length!==0))
      ||(body.service_tier!==undefined&&body.service_tier!=="default"&&body.service_tier!=="auto")
      ||body.instructions!==systemText||!exactInput(body.input))return reject();
    // Check again after asynchronous reads: concurrent calls cannot both win.
    if(attempts!==0||denied)return reject();
    attempts++;
    return original(request,{redirect:"error"});
  };
  const guarded=async(input:RequestInfo|URL,init?:RequestInit)=>{
    try{return await dispatch(input,init);}catch{denied=true;throw error();}
  };
  globalThis.fetch=guarded as typeof fetch;
  return {attempts:()=>attempts,assertComplete:()=>{if(attempts!==1||denied)throw error();},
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
export function readSubscriptionResult(value:unknown):{response:unknown;telemetry:Telemetry} {
  if(!obj(value)||!exact(value,["response","telemetry"])||!obj(value.telemetry))throw error();
  const t=value.telemetry;
  if(!exact(t,["provider","model","api","thinkingLevel","providerThinkingLevel","reportedThinkingLevel","reportedProviderThinkingLevel","observedFetches","usage"])
    ||t.thinkingLevel!=="low"||t.providerThinkingLevel!=="low"
    ||(t.reportedThinkingLevel!==null&&t.reportedThinkingLevel!=="low")
    ||(t.reportedProviderThinkingLevel!==null&&t.reportedProviderThinkingLevel!=="low")||t.observedFetches!==1||!obj(t.usage)||!exact(t.usage,[...tokenFields,"reasoning"]))throw error();
  const u=t.usage;
  if(u.reasoning!==null&&!token(u.reasoning))throw error();
  return {response:value.response,telemetry:subscriptionTelemetry({...t,role:"assistant",
    thinkingLevel:t.reportedThinkingLevel??undefined,providerThinkingLevel:t.reportedProviderThinkingLevel??undefined,
    usage:{...u,reasoning:u.reasoning??undefined}})};
}
