import {describe,expect,test} from "bun:test";
import {mkdtempSync,writeFileSync,readFileSync,rmSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {zstdCompressSync} from "node:zlib";
import {semanticRequest,inspectQuoteSemanticProposal} from "../../src/semantic-assessment";
import {SUBSCRIPTION_PROVIDER,SUBSCRIPTION_MODEL,SUBSCRIPTION_API,SUBSCRIPTION_BASE,SUBSCRIPTION_ENDPOINT,
  subscriptionCredentials,assertSubscriptionModel,installSubscriptionFetchGuard,subscriptionTelemetry,readSubscriptionResult,parseSubscriptionPropositionRequest,SUBSCRIPTION_WIRE_MAX_BYTES}
  from "../../src/semantic-subscription";
import {describeSubscriptionPropositionRun,prepareSubscriptionPropositionRun,prepareSemanticBenchmarkRun,
  runApprovedSubscriptionPropositionRun} from "../../src/semantic-benchmark-run";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const text="Use readable names.";
const prop={start:0,end:text.length,quote:text,disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"};
const gold=JSON.stringify({id:"case",group:"family",partition:"development",original:{sessionId:"s",turnId:"t",text},expected:[prop]})+"\n";
function fixture(){
 const root=mkdtempSync(join(tmpdir(),"pi-subscription-")),auth=join(root,"auth.json"),ledger=join(root,"ledger");
 const credential={type:"oauth" as const,access:"fixture-access",refresh:"fixture-refresh",expires:Date.now()+3_600_000};
 const write=(value:unknown)=>writeFileSync(auth,JSON.stringify(value),{mode:0o600});
 write({[SUBSCRIPTION_PROVIDER]:credential,openai:{type:"api_key",key:"never-use"}});
 const d=describeSubscriptionPropositionRun(gold,"development");
 const manifest={version:3,protocol:"propositions",datasetSha256:d.datasetSha256,requestSetSha256:d.requestSetSha256,
  partition:"development",dataClass:"reviewed-public-synthetic",mode:"subscription",provider:SUBSCRIPTION_PROVIDER,model:SUBSCRIPTION_MODEL,
  declaredDestination:SUBSCRIPTION_ENDPOINT,declaredRetention:"reviewed",ledgerRoot:ledger,authFile:auth,thinkingLevel:"low",usagePolicy:"included-only",
  maxAttempts:1,maxRequestBytes:36000,maxTotalRequestBytes:36000,reserveMicrosPerAttempt:0,maxReservedMicros:0,
  operatorReview:"confirmed",externalControls:"confirmed"};
 return {root,auth,ledger,credential,write,manifest,raw:JSON.stringify(manifest),close:()=>rmSync(root,{recursive:true,force:true})};
}
const sdkBody=()=>({model:SUBSCRIPTION_MODEL,reasoning:{effort:"low",summary:"auto"},stream:true,store:false,
  input:[{role:"developer",content:"system"},{role:"user",content:[{type:"input_text",text:"fixture prompt"}]}],
  text:{verbosity:"low"},include:["reasoning.encrypted_content"],prompt_cache_key:"fixture-session",tool_choice:"auto",parallel_tool_calls:true});
const message={role:"assistant",provider:SUBSCRIPTION_PROVIDER,model:SUBSCRIPTION_MODEL,api:SUBSCRIPTION_API,
  thinkingLevel:"low",providerThinkingLevel:"low",usage:{input:12,output:4,cacheRead:0,cacheWrite:0,totalTokens:16,reasoning:2}};
describe("subscription-only assessment boundary",()=>{
 test("manifest requires exact subscription protocol, destination, effort, hashes and zero monetary reservation",()=>{
  const f=fixture();try{
   const p=prepareSubscriptionPropositionRun(f.raw,gold);
   expect(p.fingerprint).toBe(sha(f.raw));expect(p.plannedAttempts).toBe(1);expect(p.includedQuotaEnforcedHere).toBe(false);
   expect(()=>prepareSemanticBenchmarkRun(f.raw,gold)).toThrow();
   for(const patch of [{provider:"openai"},{model:"other"},{thinkingLevel:"medium"},{mode:"loopback"},
     {reserveMicrosPerAttempt:1},{maxReservedMicros:1},{externalControls:"not-applicable"},{requestSetSha256:"0".repeat(64)},
     {declaredDestination:"https://api.openai.com/v1"},{usagePolicy:"credits"}])
    expect(()=>prepareSubscriptionPropositionRun(JSON.stringify({...f.manifest,...patch}),gold)).toThrow();
   expect(readdirSync(f.root)).toEqual(["auth.json"]);
  }finally{f.close();}
 });
 test("quote protocol has separate explicit request and approval identity",async()=>{
  const f=fixture();try{
   const desc=describeSubscriptionPropositionRun(gold,"development",true);
   expect(desc.protocol).toBe("propositions-quote-v1");
   expect(desc.requestSetSha256).not.toBe(f.manifest.requestSetSha256);
   const raw=JSON.stringify({...f.manifest,protocol:desc.protocol,requestSetSha256:desc.requestSetSha256});
   expect(()=>prepareSubscriptionPropositionRun(raw,gold)).toThrow();
   expect(()=>prepareSubscriptionPropositionRun(f.raw,gold,true)).toThrow();
   expect(()=>prepareSubscriptionPropositionRun(JSON.stringify({...f.manifest,protocol:desc.protocol}),gold,true)).toThrow();
   expect(prepareSubscriptionPropositionRun(raw,gold,true).fingerprint).toBe(sha(raw));
   const req=semanticRequest({sessionId:"benchmark-session",turnId:"case-1",text},"quotes");
   expect(parseSubscriptionPropositionRequest(req,true)).toEqual(req);
   expect(()=>parseSubscriptionPropositionRequest(req)).toThrow();
   expect(()=>parseSubscriptionPropositionRequest(semanticRequest(req.source),true)).toThrow();
   const {mkdirSync}=await import("node:fs");mkdirSync(f.ledger,{mode:0o700});
   const out=await runApprovedSubscriptionPropositionRun({manifestRaw:raw,goldRaw:gold,approvedFingerprint:sha(raw),
    createAdapter:()=>({assess:async request=>{
     const {start,end,...quote}=prop;
     const result=inspectQuoteSemanticProposal(request,{version:1,sourceHash:request.source.hash,outcome:"proposed",propositions:[quote]});
     if(result.review.status!=="proposal_only")throw Error("fixture_rejected");
     return {response:result.review.result,diagnostic:result.diagnostic,telemetry:subscriptionTelemetry(message)};
    }})},true);
   expect(out.complete).toBe(true);expect(out.scoring.counts.correctUseful).toBe(1);
   expect(JSON.parse(readFileSync(join(f.ledger,sha(raw),"predictions.jsonl"),"utf8")).response.propositions).toEqual([prop]);
  }finally{f.close();}
 });
 test("semantic quote v2 binds new instructions without changing v1 or offset approvals",async()=>{
  const f=fixture();try{
   const modes=[false,true,"quotes-v2"] as const;
   const original={sessionId:"benchmark-session",turnId:"case-1",text};
   const requests=[semanticRequest(original),semanticRequest(original,"quotes"),semanticRequest(original,"quotes-v2")];
   const descriptions=modes.map(mode=>describeSubscriptionPropositionRun(gold,"development",mode));
   expect(descriptions.map(d=>d.protocol)).toEqual(["propositions","propositions-quote-v1","propositions-quote-v2"]);
   expect(new Set(descriptions.map(d=>d.requestSetSha256)).size).toBe(3);
   const manifests=descriptions.map(d=>JSON.stringify({...f.manifest,protocol:d.protocol,requestSetSha256:d.requestSetSha256}));
   for(let i=0;i<modes.length;i++){
    for(let j=0;j<modes.length;j++){
     if(i===j){
      expect(parseSubscriptionPropositionRequest(requests[i],modes[j])).toEqual(requests[i]!);
      expect(prepareSubscriptionPropositionRun(manifests[i]!,gold,modes[j]).fingerprint).toBe(sha(manifests[i]!));
     }else{
      expect(()=>parseSubscriptionPropositionRequest(requests[i],modes[j])).toThrow();
      expect(()=>prepareSubscriptionPropositionRun(manifests[i]!,gold,modes[j])).toThrow();
     }
    }
   }
   const raw=manifests[2]!;
   expect(()=>prepareSemanticBenchmarkRun(raw,gold)).toThrow();
   expect(()=>prepareSubscriptionPropositionRun(JSON.stringify({...JSON.parse(raw),requestSetSha256:descriptions[1]!.requestSetSha256}),gold,"quotes-v2")).toThrow();
   expect(readdirSync(f.root)).toEqual(["auth.json"]);
   const {mkdirSync}=await import("node:fs");mkdirSync(f.ledger,{mode:0o700});
   let calls=0;
   const out=await runApprovedSubscriptionPropositionRun({manifestRaw:raw,goldRaw:gold,approvedFingerprint:sha(raw),
    createAdapter:()=>({assess:async request=>{
     calls++;
     expect(request).toEqual(requests[2]!);
     const {start,end,...quote}=prop;
     const inspected=inspectQuoteSemanticProposal(request,{version:1,sourceHash:request.source.hash,outcome:"proposed",propositions:[quote]});
     if(inspected.review.status!=="proposal_only")throw Error("fixture_rejected");
     return {response:inspected.review.result,diagnostic:inspected.diagnostic,telemetry:subscriptionTelemetry(message)};
    }})},"quotes-v2");
   expect(calls).toBe(1);expect(out.complete).toBe(true);expect(out.scoring.counts.correctUseful).toBe(1);
   expect(JSON.parse(readFileSync(join(f.ledger,sha(raw),"predictions.jsonl"),"utf8")).response.propositions).toEqual([prop]);
  }finally{f.close();}
 });
 test("read-only provider-scoped OAuth storage refuses expiry, API keys, and write callbacks",async()=>{
  const f=fixture();try{
   const original=readFileSync(f.auth,"utf8"),store=subscriptionCredentials(f.auth);
   expect(await store.list()).toEqual([{providerId:SUBSCRIPTION_PROVIDER,type:"oauth"}]);
   expect(await store.read("openai")).toBeUndefined();
   expect(await store.read(SUBSCRIPTION_PROVIDER)).toEqual(f.credential);
   await expect(store.modify()).rejects.toThrow();await expect(store.delete()).rejects.toThrow();
   expect(readFileSync(f.auth,"utf8")).toBe(original);
   f.write({[SUBSCRIPTION_PROVIDER]:{...f.credential,expires:Date.now()+60_000}});
   await expect(store.read(SUBSCRIPTION_PROVIDER)).rejects.toThrow();
   f.write({[SUBSCRIPTION_PROVIDER]:{type:"api_key",key:"invalid"}});
   expect(()=>subscriptionCredentials(f.auth)).toThrow();
  }finally{f.close();}
 });
 test("benchmark proposition envelope rebuilt before subscription use",()=>{
  const req=semanticRequest({sessionId:"benchmark-session",turnId:"case-1",text});
  expect(parseSubscriptionPropositionRequest(req)).toEqual(req);
  expect(()=>parseSubscriptionPropositionRequest({...req,instructions:"changed"})).toThrow();
  expect(()=>parseSubscriptionPropositionRequest({...req,source:{...req.source,sessionId:"real-session"}})).toThrow();
  expect(()=>parseSubscriptionPropositionRequest({...req,source:{...req.source,text:"changed"}})).toThrow();
 });
 test("fixed physical model and effort",()=>{
  const m={provider:SUBSCRIPTION_PROVIDER,id:SUBSCRIPTION_MODEL,api:SUBSCRIPTION_API,baseUrl:SUBSCRIPTION_BASE,reasoning:true,thinkingLevelMap:{low:"low"}};
  expect(()=>assertSubscriptionModel(m)).not.toThrow();
  expect(()=>assertSubscriptionModel({...m,api:"openai-responses"})).toThrow();
  expect(()=>assertSubscriptionModel({...m,thinkingLevelMap:{low:"medium"}})).toThrow();
 });
 test("one exact OAuth SSE fetch, no retry or redirect",async()=>{
  const f=fixture(),original=globalThis.fetch;let calls=0;
  globalThis.fetch=(async(_req:Request,init?:RequestInit)=>{calls++;expect(init?.redirect).toBe("error");return new Response("ok");}) as unknown as typeof fetch;
  const guard=installSubscriptionFetchGuard(subscriptionCredentials(f.auth),"fixture prompt","system");
  const body=sdkBody();
  const init={method:"POST",headers:{Authorization:"Bearer "+f.credential.access},body:JSON.stringify(body)};
  try{
   await fetch(SUBSCRIPTION_ENDPOINT,init);guard.assertComplete();expect(calls).toBe(1);
   await expect(fetch(SUBSCRIPTION_ENDPOINT,init)).rejects.toThrow();expect(calls).toBe(1);
   expect(()=>guard.assertComplete()).toThrow();
  }finally{guard.restore();globalThis.fetch=original;f.close();}
 });
 test("wrong route, bearer, payload or effort never dispatched",async()=>{
  const f=fixture(),original=globalThis.fetch;let calls=0;
  globalThis.fetch=(async()=>{calls++;return new Response("ok");}) as unknown as typeof fetch;
  const body=sdkBody();
  try{
   for(const [url,token,payload] of [
    ["https://api.openai.com/v1/responses",f.credential.access,body],
    [SUBSCRIPTION_ENDPOINT,"wrong",body],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,reasoning:{effort:"high"}}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,input:[]}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,service_tier:"priority"}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,instructions:"unexpected context"}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,input:[{role:"developer",content:"system\n<cwd>/private</cwd>"},body.input[1]]}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,input:[{role:"developer",content:"system\n<model>unexpected</model>"},body.input[1]]}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,input:[body.input[0],{role:"user",content:[{type:"input_text",text:"fixture prompt"},{type:"input_text",text:"extra context"}]}]}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,metadata:{extra:"hidden"}}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,reasoning:{effort:"low",extra:"hidden"}}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,previous_response_id:"previous"}],
    [SUBSCRIPTION_ENDPOINT,f.credential.access,{...body,input:[...body.input,{role:"assistant",content:[]}]}],
   ] as const){
    const g=installSubscriptionFetchGuard(subscriptionCredentials(f.auth),"fixture prompt","system");
    try{await expect(fetch(url,{method:"POST",headers:{Authorization:"Bearer "+token},body:JSON.stringify(payload)})).rejects.toThrow();}
    finally{g.restore();}
   }
   expect(calls).toBe(0);
  }finally{globalThis.fetch=original;f.close();}
 });
 test("SDK zstd developer/user wire is decoded and only verified JSON dispatched",async()=>{
  const f=fixture(),original=globalThis.fetch;let calls=0;
  const body=sdkBody();
  globalThis.fetch=(async(req:Request,init?:RequestInit)=>{
   calls++;expect(req.headers.get("content-encoding")).toBeNull();expect(req.headers.get("content-length")).toBeNull();
   expect(req.headers.get("content-type")).toBe("application/json");expect(init?.redirect).toBe("error");
   expect(await req.json()).toEqual(body);return new Response("ok");
  }) as unknown as typeof fetch;
  const guard=installSubscriptionFetchGuard(subscriptionCredentials(f.auth),"fixture prompt","system");
  try{
   const compressed=new Uint8Array(zstdCompressSync(JSON.stringify(body)));
   await fetch(SUBSCRIPTION_ENDPOINT,{method:"POST",headers:{Authorization:"Bearer "+f.credential.access,
    "content-encoding":"zstd","content-type":"application/json"},body:compressed});
   guard.assertComplete();expect(calls).toBe(1);
  }finally{guard.restore();globalThis.fetch=original;f.close();}
 });
 test("compressed malformed, oversized or context-bearing wire never dispatches",async()=>{
  const f=fixture(),original=globalThis.fetch;let calls=0;
  globalThis.fetch=(async()=>{calls++;return new Response("ok");}) as unknown as typeof fetch;
  const body=sdkBody(),compress=(v:string)=>new Uint8Array(zstdCompressSync(v));
  const variants=[
    {encoding:"zstd",bytes:new Uint8Array([1,2,3])},
    {encoding:"zstd",bytes:compress(JSON.stringify(body)).slice(0,8)},
    {encoding:"zstd",bytes:compress(JSON.stringify({...body,input:[{role:"developer",content:"system extra"},body.input[1]]}))},
    {encoding:"zstd",bytes:compress(JSON.stringify({...body,reasoning:{effort:"high"}}))},
    {encoding:"zstd",bytes:compress(" ".repeat(SUBSCRIPTION_WIRE_MAX_BYTES+1))},
    {encoding:"gzip",bytes:compress(JSON.stringify(body))},
    {encoding:"identity",bytes:new Uint8Array(SUBSCRIPTION_WIRE_MAX_BYTES+1)},
    {encoding:"identity",bytes:new Uint8Array([0xc0,0xaf])},
  ];
  try{
   for(const {encoding,bytes} of variants){
    const guard=installSubscriptionFetchGuard(subscriptionCredentials(f.auth),"fixture prompt","system");
    try{
     await expect(fetch(SUBSCRIPTION_ENDPOINT,{method:"POST",headers:{Authorization:"Bearer "+f.credential.access,
      "content-encoding":encoding},body:bytes})).rejects.toThrow();
     expect(guard.attempts()).toBe(0);
    }finally{guard.restore();}
   }
   expect(calls).toBe(0);
  }finally{globalThis.fetch=original;f.close();}
 });
 test("telemetry requires actual pinned identity/effort and finite token counts",()=>{
  const t=subscriptionTelemetry(message);
  expect(readSubscriptionResult({response:null,telemetry:t}).telemetry).toEqual(t);
  expect(()=>subscriptionTelemetry({...message,providerThinkingLevel:"medium"})).toThrow();
  const optional=subscriptionTelemetry({...message,thinkingLevel:undefined,providerThinkingLevel:undefined});
  expect(optional.reportedThinkingLevel).toBeNull();expect(optional.reportedProviderThinkingLevel).toBeNull();
  expect(readSubscriptionResult({response:null,telemetry:optional}).telemetry).toEqual(optional);
  expect(()=>readSubscriptionResult({response:null,telemetry:{...t,usage:{...t.usage,output:-1}}})).toThrow();
 });
 test("quota-mode run journals sanitized telemetry and preserves strict proposition scoring",async()=>{
  const f=fixture();try{
   const {mkdirSync}=await import("node:fs");mkdirSync(f.ledger,{mode:0o700});
   const out=await runApprovedSubscriptionPropositionRun({manifestRaw:f.raw,goldRaw:gold,approvedFingerprint:sha(f.raw),
    createAdapter:()=>({assess:async req=>({response:{version:1,sourceHash:req.source.hash,outcome:"proposed",propositions:[prop]},telemetry:subscriptionTelemetry(message),diagnostic:"accepted"})})});
   expect(out.complete).toBe(true);expect(out.scoring.counts.correctUseful).toBe(1);
   expect(out.actualProviderSpend).toBeNull();
   const journal=readFileSync(join(f.ledger,sha(f.raw),"attempts.jsonl"),"utf8");
   expect(journal).toContain('"providerThinkingLevel":"low"');expect(journal).toContain('"diagnostic":"accepted"');expect(journal).not.toContain(f.credential.access);
  }finally{f.close();}
 });
 test("invalid diagnostic is bounded, recorded separately and never scored as a proposal",async()=>{
  const f=fixture();try{
   const {mkdirSync}=await import("node:fs");mkdirSync(f.ledger,{mode:0o700});
   const out=await runApprovedSubscriptionPropositionRun({manifestRaw:f.raw,goldRaw:gold,approvedFingerprint:sha(f.raw),
    createAdapter:()=>({assess:async()=>({response:{},telemetry:subscriptionTelemetry(message),diagnostic:"span_quote_mismatch_unique"})})});
   expect(out.complete).toBe(true);expect(out.invalidResponses).toBe(1);expect(out.scoring.counts.correctUseful).toBe(0);
   const directory=join(f.ledger,sha(f.raw));
   expect(readFileSync(join(directory,"attempts.jsonl"),"utf8")).toContain('"diagnostic":"span_quote_mismatch_unique"');
   expect(JSON.parse(readFileSync(join(directory,"predictions.jsonl"),"utf8")).response).toEqual({});
   expect(()=>readSubscriptionResult({response:{},telemetry:subscriptionTelemetry(message),diagnostic:"SYNTHETIC_PRIVATE_SENTINEL"})).toThrow();
  }finally{f.close();}
 });
 test("contradictory diagnostic cannot turn invalid response into a proposal",async()=>{
  const f=fixture();try{
   const {mkdirSync}=await import("node:fs");mkdirSync(f.ledger,{mode:0o700});
   const out=await runApprovedSubscriptionPropositionRun({manifestRaw:f.raw,goldRaw:gold,approvedFingerprint:sha(f.raw),
    createAdapter:()=>({assess:async()=>({response:{},telemetry:subscriptionTelemetry(message),diagnostic:"accepted"})})});
   expect(out.complete).toBe(false);expect(out.transportFailures).toBe(1);expect(out.scoring.counts.correctUseful).toBe(0);
  }finally{f.close();}
 });
 test("missing telemetry stops execution rather than crediting a prediction",async()=>{
  const f=fixture();try{
   const {mkdirSync}=await import("node:fs");mkdirSync(f.ledger,{mode:0o700});
   const out=await runApprovedSubscriptionPropositionRun({manifestRaw:f.raw,goldRaw:gold,approvedFingerprint:sha(f.raw),
    createAdapter:()=>({assess:async()=>({})})});
   expect(out.complete).toBe(false);expect(out.transportFailures).toBe(1);expect(out.scoring.counts.missingResponses).toBe(1);
  }finally{f.close();}
 });
});
