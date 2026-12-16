import {expect,test} from "bun:test";
import {spawnSync} from "node:child_process";
import {cpSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {commandJsonAdapter} from "../../src/semantic-assessment-command";
import {failureFromError,parseTransportFailure,transportFailure} from "../../src/semantic-transport-diagnostic";
import {describeSubscriptionPropositionRun} from "../../src/semantic-benchmark-run";

const secret="fixture-raw-error-never-persist";
const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
const source="The synthetic sensor reports in pascals.";
const expected={start:0,end:source.length,quote:source,kind:"fact",disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"};
const gold=JSON.stringify({id:"fixture",group:"fixture-family",partition:"development",original:{sessionId:"fixture-session",turnId:"fixture-turn",text:source},expected:[expected]})+"\n";
const descriptor=describeSubscriptionPropositionRun(gold,"development","quotes-typed-v1");
const repo=fileURLToPath(new URL("../../",import.meta.url));
const env=(home:string,tmp:string)=>({PATH:"/usr/bin:/bin",HOME:home,TMPDIR:tmp});

/** Test-only disposable module, not a real SDK or provider. Calls the real
 * worker's installed fetch guard. The separate fixture transport never
 * delegates to the network. Neither fixture file is shipped in the package. */
function fakeSdk(mode:"ok"|"guard"|"completion"|"usage"|"fetch"){
 return `
 const mode=${JSON.stringify(mode)};
 export const SettingsManager={inMemory:()=>({})};
 export const SessionManager={inMemory:()=>({})};
 export class DefaultResourceLoader{
  constructor(options){this.options=options;}
  async reload(){this.options.extensionFactories[0]({on:(_event,handler)=>{this.handler=handler;}});}
  getExtensions(){return {extensions:[{path:"<inline:1>"}],errors:[]};}
  getSkills(){return {skills:[]};}
  getAgentsFiles(){return {agentsFiles:[]};}
 }
 export const ModelRuntime={create:async({credentials})=>({
  credentials,isUsingOAuth:()=>true,isUsingSubscription:()=>true,
  getModel:()=>({provider:"openai-codex",id:"gpt-6.1-terra",api:"openai-codex-responses",baseUrl:"https://chatgpt.com/backend-api",reasoning:true,thinkingLevelMap:{low:"low"}}),
 })};
 export async function createAgentSession(options){
  let result;const state={messages:[],isStreaming:false};
  return {session:{
   thinkingLevel:"low",isStreaming:false,agent:{state},async bindExtensions(){},getActiveToolNames:()=>[],
   getLastAssistantText:()=>result,dispose(){},abort(){},
   async prompt(msg){
    if(process.env.NODE_PATH||process.env.PI_R4_PI_API_KEY||process.env.BUN_OPTIONS)throw Error("ambient environment leaked");
    const credential=await options.modelRuntime.credentials.read("openai-codex");
    const system=options.resourceLoader.handler().systemPrompt;
    const response=await fetch("https://chatgpt.com/backend-api/codex/responses",{method:"POST",
     headers:{authorization:"Bearer "+credential.access,"content-type":"application/json"},
     body:JSON.stringify({model:"gpt-6.1-terra",store:false,stream:true,
      reasoning:{effort:mode==="guard"?"high":"low"},input:[{role:"developer",content:system},{role:"user",content:[{type:"input_text",text:msg}]}]})});
    result=await response.text();
    state.messages.push({role:"assistant",stopReason:mode==="completion"?"error":"stop",provider:"openai-codex",model:"gpt-6.1-terra",api:"openai-codex-responses",thinkingLevel:"low",providerThinkingLevel:"low",
     usage:{input:5,output:3,cacheRead:0,cacheWrite:0,totalTokens:mode==="usage"?-1:8,reasoning:1}});
   }
  }};
 }
 `;
}
function fixture(mode:"missing"|"ok"|"guard"|"completion"|"usage"|"fetch"){
 const root=mkdtempSync(join(tmpdir(),"pi-r4-child-fixture-"));
 try{
  const pkg=join(root,"consumer","node_modules","pi-persistent-intelligence");
  mkdirSync(pkg,{recursive:true,mode:0o700});
  cpSync(join(repo,"src"),join(pkg,"src"),{recursive:true});
  mkdirSync(join(pkg,"scripts"));for(const name of ["r4-subscription-run.ts","r4-pi-semantic-worker.ts"])
   cpSync(join(repo,"scripts",name),join(pkg,"scripts",name));
  writeFileSync(join(pkg,"package.json"),JSON.stringify({name:"pi-persistent-intelligence",type:"module"}));
  const home=join(root,"home"),tmp=join(root,"tmp"),ledger=join(root,"ledger"),auth=join(root,"auth.json");
  for(const path of [home,tmp,ledger])mkdirSync(path,{mode:0o700});
  writeFileSync(auth,JSON.stringify({"openai-codex":{type:"oauth",access:"fixture-only-access",refresh:"fixture-only-refresh",expires:Date.now()+3_600_000}}),{mode:0o600});
  if(mode!=="missing"){
   const sdk=join(root,"consumer","node_modules","@earendil-works","pi-coding-agent");
   mkdirSync(sdk,{recursive:true});
   writeFileSync(join(sdk,"package.json"),JSON.stringify({name:"@earendil-works/pi-coding-agent",version:"1.10.0",type:"module",exports:"./index.js"}));
   writeFileSync(join(sdk,"index.js"),fakeSdk(mode));
   // Explicit test-only worker instrumentation in the disposable COPY.
   // The CLI and guard source remain unchanged. No environment-selected
   // transport or production testing flag exists.
   const worker=join(pkg,"scripts","r4-pi-semantic-worker.ts");
   writeFileSync(join(pkg,"scripts","fixture-fetch.ts"),`
   globalThis.fetch=async(input:RequestInfo|URL,init?:RequestInit)=>{
    if(${JSON.stringify(mode)}==="fetch")throw Error(${JSON.stringify(secret)});
    const request=new Request(input,init),body=await request.json();
    const turn=JSON.parse(body.input[1].content[0].text);
    return new Response(JSON.stringify({version:1,sourceHash:turn.source.hash,outcome:"proposed",
     propositions:[{quote:turn.source.text,kind:"fact",disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"}]}));
   };
   `);
   writeFileSync(worker,'import "./fixture-fetch";\n'+readFileSync(worker,"utf8"));
  }
  const manifest=JSON.stringify({version:3,protocol:descriptor.protocol,requestSetSha256:descriptor.requestSetSha256,datasetSha256:descriptor.datasetSha256,partition:"development",
   dataClass:"reviewed-public-synthetic",mode:"subscription",provider:"openai-codex",model:"gpt-6.1-terra",
   declaredDestination:"https://chatgpt.com/backend-api/codex/responses",declaredRetention:"synthetic fixture",ledgerRoot:ledger,maxAttempts:1,maxRequestBytes:36000,maxTotalRequestBytes:36000,
   reserveMicrosPerAttempt:0,maxReservedMicros:0,operatorReview:"confirmed",externalControls:"confirmed",authFile:auth,thinkingLevel:"low",usagePolicy:"included-only"});
  const manifestPath=join(root,"manifest.json"),goldPath=join(root,"gold.jsonl");
  writeFileSync(manifestPath,manifest);writeFileSync(goldPath,gold);
  const fingerprint=sha(manifest);
  const run=(action:"prepare"|"run")=>spawnSync(process.execPath,["--no-install",join(pkg,"scripts","r4-subscription-run.ts"),action,descriptor.protocol,manifestPath,goldPath,...(action==="run"?[fingerprint]:[])],
    {cwd:root,env:env(home,tmp),encoding:"utf8",timeout:30_000});
  return {root,ledger,fingerprint,run,close:()=>rmSync(root,{recursive:true,force:true})};
 }catch(error){rmSync(root,{recursive:true,force:true});throw error;}
}

test("missing installed SDK stops actual CLI before reservation, prepare remains offline",()=>{
 const f=fixture("missing");try{
  const prepared=f.run("prepare");expect(prepared.status).toBe(0);expect(readdirSync(f.ledger)).toEqual([]);
  const run=f.run("run");expect(run.status).toBe(1);
  expect(JSON.parse(run.stderr)).toEqual(transportFailure("sdk_unavailable","not_attempted"));
  expect(readdirSync(f.ledger)).toEqual([]);
 }finally{f.close();}
},35000);

for(const mode of ["ok","guard","completion","usage","fetch"] as const){
 test("actual CLI through disposable instrumented worker and synthetic SDK: "+mode,()=>{
  const f=fixture(mode);try{
   const run=f.run("run");expect(run.status).toBe(mode==="ok"?0:2);
   const report=JSON.parse(run.stdout);expect(report.attempted).toBe(1);
   const dir=join(f.ledger,f.fingerprint);
   const journal=readFileSync(join(dir,"attempts.jsonl"),"utf8");
   const rows=journal.trim().split("\n").map(line=>JSON.parse(line));
   expect(rows).toHaveLength(2);expect(rows[0]).toEqual({attempt:1,state:"started"});
   const predictions=readFileSync(join(dir,"predictions.jsonl"),"utf8");
   if(mode==="ok"){
    expect(report.complete).toBe(true);expect(report.scoring.counts.correctUseful).toBe(1);
    expect(rows[1].state).toBe("proposal_only");
    expect(JSON.parse(predictions).response.propositions).toEqual([expected]);
   }else{
    const code=mode==="guard"?"guard_rejected":mode==="completion"?"completion_incomplete":mode==="usage"?"result_invalid":"fetch_failed";
    expect(report.complete).toBe(false);expect(rows[1].state).toBe("transport_failed");
    expect(rows[1].failure).toEqual(transportFailure(code,mode==="guard"?"not_attempted":"attempted"));
    expect(predictions).toBe("");
   }
   expect(journal+run.stdout+run.stderr).not.toContain(secret);
   expect(journal+run.stdout+run.stderr).not.toContain("fixture-only-access");
   expect(f.run("run").status).toBe(1);
   expect(readFileSync(join(dir,"attempts.jsonl"),"utf8")).toBe(journal);
  }finally{f.close();}
 },65000);
}

test("failure wire accepts only one exact bounded code and never raw error text",()=>{
 const failure=transportFailure("sdk_unavailable","not_attempted"),line=JSON.stringify(failure)+"\n";
 expect(parseTransportFailure(Buffer.from(line))).toEqual(failure);
 for(const bad of [line+secret,secret+line,JSON.stringify({...failure,detail:secret})+"\n",
  JSON.stringify({...failure,code:secret})+"\n",JSON.stringify({...failure,stage:"result"})+"\n","x".repeat(513)])
  expect(parseTransportFailure(Buffer.from(bad))).toBeUndefined();
});

test("command adapter maps bounded stderr, nonzero exit, malformed stdout and timeout without leaking raw output",async()=>{
 const run=async(script:string,timeout=2000)=>{
  try{await commandJsonAdapter<null>(process.execPath,["-e",script],timeout,undefined,undefined,true).assess(null);}
  catch(e){return failureFromError(e);}
  throw Error("Expected rejection");
 };
 const failure=transportFailure("sdk_unavailable","not_attempted");
 expect(await run("process.stderr.write("+JSON.stringify(JSON.stringify(failure)+"\n")+");process.exit(1)")).toEqual(failure);
 expect(await run("process.stderr.write("+JSON.stringify(secret)+");process.exit(1)")).toEqual(transportFailure("child_exit","unknown"));
 expect(await run("process.stdout.write("+JSON.stringify(secret)+")")).toEqual(transportFailure("invalid_json","unknown"));
 expect(await run("setInterval(()=>{},1000)",100)).toEqual(transportFailure("timeout","unknown"));
},15000);
