import {semanticRequest,inspectTypedSemanticProposal} from "./semantic-assessment";
import {spawnSync} from "node:child_process";
import {closeSync,constants,fsyncSync,lstatSync,mkdirSync,mkdtempSync,openSync,readFileSync,
  readdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {prepareReplay,type ReplaySample} from "./semantic-replay";
import {projectOfflineArm,sha256} from "./semantic-projection";
import {parsePairedDispatch} from "./semantic-paired-dispatch";
import {readSubscriptionResult,SUBSCRIPTION_PROVIDER,SUBSCRIPTION_MODEL,SUBSCRIPTION_ENDPOINT} from "./semantic-subscription";

type Cases=Parameters<typeof prepareReplay>[1];
export type CampaignConfig={
  registry:string;
  transport:{mode:"synthetic";preload:string}|{mode:"subscription"};
  sourceCommit:string;dependencyManifest:string;scoringManifest:string;
  maxAttempts:number;maxFrameBytes:number;maxTotalFrameBytes:number;
  maxInputBytes:number;maxOutputBytes:number;maxTotalOutputBytes:number;timeoutMs:number;
};
export type CampaignApproval={
  identity:string;mode:"synthetic"|"subscription";reviewedSynthetic:true;
  includedOnly:true;expiresAt:number;allowanceConfirmed:true;
};
const worker=fileURLToPath(new URL("../scripts/r4-pi-semantic-worker.ts",import.meta.url));
const encode=(x:unknown)=>JSON.stringify(x);
const digest=(x:unknown)=>sha256(encode(x));
const hashFile=(p:string)=>sha256(readFileSync(p));
function privateDir(path:string){
  const s=lstatSync(path);
  if(!s.isDirectory() || s.uid!==process.getuid?.() || (s.mode&0o777)!==0o700 ||
    realpathSync(path)!==path)throw Error("campaign_directory");
}
function flush(path:string){
  const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY);
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function publish(dir:string,name:string,value:unknown){
  const fd=openSync(join(dir,name),"wx",0o600);
  try{writeFileSync(fd,encode(value));fsyncSync(fd);}finally{closeSync(fd);}
  flush(dir);
}
function read(dir:string,name:string){
  const path=join(dir,name),s=lstatSync(path);
  if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.()||(s.mode&0o777)!==0o600)
    throw Error("campaign_file");
  const raw=readFileSync(path,"utf8"),value:unknown=JSON.parse(raw);
  if(encode(value)!==raw)throw Error("campaign_encoding");
  return value;
}

function sdkIdentity(){
  const url=import.meta.resolve("@earendil-works/pi-coding-agent");
  const entry=realpathSync(url.startsWith("file:")?fileURLToPath(url):url);
  let dir=dirname(entry);
  while(dirname(dir)!==dir){
    if(readdirSync(dir).includes("package.json")){
      const file=join(dir,"package.json");
      const pkg=JSON.parse(readFileSync(file,"utf8"));
      if(pkg.name==="@earendil-works/pi-coding-agent"){
        if(pkg.version!=="1.10.0")throw Error("campaign_sdk_version");
        return {version:pkg.version as string,packageHash:hashFile(file),entryHash:hashFile(entry)};
      }
    }
    dir=dirname(dir);
  }
  throw Error("campaign_sdk_missing");
}

function prepare(cases:Cases,c:CampaignConfig){
  privateDir(c.registry);
  const run=prepareReplay("regression",cases);
  const {maxAttempts,maxFrameBytes,maxTotalFrameBytes,maxInputBytes,maxOutputBytes,maxTotalOutputBytes,timeoutMs}=c;
  const limits={maxAttempts,maxFrameBytes,maxTotalFrameBytes,maxInputBytes,maxOutputBytes,maxTotalOutputBytes,timeoutMs};
  if(!Object.values(limits).every(n=>Number.isSafeInteger(n)&&n>0)||
    maxAttempts!==run.tasks.length||maxFrameBytes>128000||maxOutputBytes>131072||
    timeoutMs>90000||maxOutputBytes*maxAttempts>maxTotalOutputBytes)
    throw Error("campaign_limits");
  const {sourceCommit,dependencyManifest,scoringManifest,registry}=c;
  if(!/^[a-f0-9]{40}$/.test(sourceCommit)||
    ![dependencyManifest,scoringManifest].every(x=>/^[a-f0-9]{64}$/.test(x)))
    throw Error("campaign_identity");
  const mode=c.transport.mode;
  if(mode!=="synthetic"&&mode!=="subscription")throw Error("campaign_mode");
  const preload=c.transport.mode==="synthetic"?realpathSync(c.transport.preload):null;
  const frames=run.tasks.map(({kind,role,payload,systemSupplement})=>
    JSON.stringify({kind,role,payload,systemSupplement}));
  const arms=frames.map((wire,i)=>{
    const a=projectOfflineArm(wire);
    parsePairedDispatch(Buffer.from(wire),a.frameHash);
    if(a.frameBytes>maxFrameBytes)throw Error("campaign_frame_limit");
    return {ordinal:i+1,id:run.tasks[i].id,...a};
  });
  const frameBytes=arms.reduce((n,a)=>n+a.frameBytes,0);
  const inputBytes=arms.reduce((n,a)=>n+a.systemBytes+a.payloadBytes,0);
  if(frameBytes>maxTotalFrameBytes||inputBytes>maxInputBytes)throw Error("campaign_input_limit");
  const runtime=realpathSync(process.execPath);
  const manifest={version:1,mode,partition:run.partition,plan:run.plan,registry,
    sourceCommit,dependencyManifest,scoringManifest,workerHash:hashFile(worker),
    controllerHash:hashFile(fileURLToPath(import.meta.url)),runtime,runtimeHash:hashFile(runtime),
    sdk:mode==="subscription"?sdkIdentity():null,provider:SUBSCRIPTION_PROVIDER,endpoint:SUBSCRIPTION_ENDPOINT,
    model:SUBSCRIPTION_MODEL,revision:"unattested",effort:"low",tools:false,retries:0,
    preloadHash:preload===null?null:hashFile(preload),limits,frameBytes,inputBytes,arms} as const;
  return {run,manifest,identity:digest(manifest),frames,preload,dir:join(registry,mode+"-"+run.plan)};
}

export function campaignManifest(cases:Cases,c:CampaignConfig){
  const {manifest,identity}=prepare(cases,c);
  return {manifest,identity};
}

function authorize(a:CampaignApproval,p:ReturnType<typeof prepare>){
  if(a.identity!==p.identity||a.mode!==p.manifest.mode||a.reviewedSynthetic!==true||
    a.includedOnly!==true||a.allowanceConfirmed!==true||
    !Number.isSafeInteger(a.expiresAt)||a.expiresAt<=Date.now())throw Error("campaign_approval");
}

// Only the replay sample changes representation. Retain exact worker bytes in the journal.
export function typedReplayResponse(payload:string,response:unknown,diagnostic:string|undefined){
  const {sessionId,turnId,text}=JSON.parse(payload).source;
  const req=semanticRequest({sessionId,turnId,text},"quotes-typed-v1");
  if(JSON.stringify(req)!==payload)throw Error("campaign_typed_payload");
  const checked=inspectTypedSemanticProposal(req,response,"normalized");
  if(checked.diagnostic!==diagnostic)return "{}";
  if(checked.diagnostic==="model_abstained")return JSON.stringify(response);
  if(checked.review.status!=="proposal_only")return "{}";
  const propositions=checked.review.result.propositions.map(
    ({quote,kind,scope,endorsement,disposition,duration})=>
      ({quote,kind,scope,endorsement,disposition,duration}));
  return JSON.stringify({version:1,sourceHash:req.source.hash,outcome:"proposed",propositions});
}

function decode(raw:string,task:ReturnType<typeof prepareReplay>["tasks"][number]){
  const result=readSubscriptionResult(JSON.parse(raw));
  // A completed canonical exchange can carry the worker's sanitized null.
  // Replay needs text. Historical predictions retain the actual JSON null.
  const response=task.kind==="canonical"?
    (result.response===null && result.diagnostic===undefined?"null":result.response):
    typedReplayResponse(task.payload,result.response,result.diagnostic);
  if(typeof response!=="string")throw Error("campaign_response");
  return {response,telemetry:result.telemetry};
}

export function executeCampaign(cases:Cases,c:CampaignConfig,approval:CampaignApproval,authFile:string){
  const p=prepare(cases,c),{dir,manifest:m,identity,frames,preload}=p;
  authorize(approval,p);
  const auth=realpathSync(authFile);
  mkdirSync(dir,{mode:0o700});
  flush(m.registry);
  privateDir(dir);
  publish(dir,"manifest",m);
  publish(dir,"approval",{identity,mode:m.mode,expiresAt:approval.expiresAt,reviewedSynthetic:true,includedOnly:true,allowanceConfirmed:true});
  let previous=digest(read(dir,"approval"));
  for(const arm of m.arms){
    authorize(approval,p);
    if(hashFile(worker)!==m.workerHash||(preload!==null&&hashFile(preload)!==m.preloadHash))
      throw Error("campaign_worker_changed");
    if(m.mode==="subscription"&&encode(sdkIdentity())!==encode(m.sdk))throw Error("campaign_sdk_changed");
    authorize(approval,p);
    const n=arm.ordinal;
    const start={previous,n,frame:arm.frameHash,time:Date.now()};
    publish(dir,n+".start",start);
    const home=mkdtempSync(join(dir,"tmp-"));
    let raw:string|null=null;
    try{
      const child=spawnSync(m.runtime,["--no-install",...(preload===null?[]:["--preload",preload]),
        worker,"--subscription","--paired-v1",arm.frameHash],{
        cwd:home,input:frames[n-1],timeout:m.limits.timeoutMs,killSignal:"SIGKILL",
        maxBuffer:m.limits.maxOutputBytes,env:{HOME:home,TMPDIR:home,
          PI_R4_PI_PROVIDER:m.provider,PI_R4_PI_MODEL:m.model,PI_R4_SUBSCRIPTION_AUTH_FILE:auth,
          ...(preload===null?{}:{TRACE:join(dir,n+".synthetic-trace")})}});
      if(!child.error&&child.status===0&&child.stdout.length<=m.limits.maxOutputBytes){
        const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(child.stdout);
        decode(text,p.run.tasks[n-1]);
        raw=text;
      }
    }catch{ /* An uncertain exchange still consumes its reservation. */ }
    finally{rmSync(home,{recursive:true,force:true});}
    const end={start:digest(start),time:Date.now(),response:raw===null?null:sha256(raw)};
    if(raw!==null)publish(dir,n+".result",raw);
    publish(dir,n+".end",end);
    previous=digest(end);
    if(raw===null)break;
  }
  publish(dir,"tail",{identity,previous});
  return inspectCampaign(cases,c);
}

// Inspection has no dispatch or repair capability. An interrupted publication
// with malformed bytes fails closed and must be reconciled from preserved files.
export function inspectCampaign(cases:Cases,c:CampaignConfig){
  return inspectCampaignEvidence(cases,c).summary;
}

// Restricted scoring input. Retain normalized typed worker evidence separately
// from the quote-form sample without rereading files after validation.
export function inspectCampaignEvidence(cases:Cases,c:CampaignConfig){
  const predictions:Array<{ordinal:number;response:unknown}>=[];
  const {dir,run,manifest:m,identity}=prepare(cases,c);
  privateDir(dir);
  if(digest(read(dir,"manifest"))!==identity)throw Error("campaign_manifest");
  const files=new Set(readdirSync(dir));
  files.delete("manifest");
  const approval=read(dir,"approval") as CampaignApproval;
  if(!files.delete("approval")||approval.identity!==identity||approval.mode!==m.mode||
     approval.includedOnly!==true||approval.allowanceConfirmed!==true||approval.reviewedSynthetic!==true||
     !Number.isSafeInteger(approval.expiresAt))throw Error("campaign_approval_record");
  const samples:ReplaySample[]=[];
  const attempts:Array<{ordinal:number;state:"returned"|"failed"|"unresolved";elapsedMs?:number;
    telemetry?:ReturnType<typeof decode>["telemetry"]}>=[];
  let previous=digest(approval),outputBytes=0;
  for(const arm of m.arms){
    const n=arm.ordinal;
    if(!files.delete(n+".start"))break;
    const start=read(dir,n+".start") as {time:number};
    if(!Number.isSafeInteger(start.time)||encode(start)!==encode({previous,n,frame:arm.frameHash,time:start.time}))
      throw Error("campaign_start");
    if(!files.delete(n+".end")){
      files.delete(n+".result");
      attempts.push({ordinal:n,state:"unresolved"});
      break;
    }
    const end=read(dir,n+".end") as {time:number;response:string|null};
    if(!Number.isSafeInteger(end.time)||encode(end)!==encode({start:digest(start),time:end.time,response:end.response}))
      throw Error("campaign_end");
    previous=digest(end);
    const elapsedMs=end.time-start.time;
    if(end.response===null){
      attempts.push({ordinal:n,state:"failed",elapsedMs});
      break;
    }
    const raw=read(dir,n+".result");
    if(!files.delete(n+".result")||typeof raw!=="string"||sha256(raw)!==end.response||
       Buffer.byteLength(raw)>m.limits.maxOutputBytes)throw Error("campaign_result");
    outputBytes+=Buffer.byteLength(raw);
    const {response,telemetry}=decode(raw,run.tasks[n-1]);
    const worker=readSubscriptionResult(JSON.parse(raw));
    predictions.push({ordinal:n,response:arm.kind==="typed"&&response==="{}"?{}:worker.response});
    samples.push({id:arm.id,plan:run.plan,role:arm.role,fingerprint:arm.fingerprint,response});
    attempts.push({ordinal:n,state:"returned",elapsedMs,telemetry});
  }
  const sealed=files.delete("tail");
  const complete=samples.length===m.arms.length;
  if(sealed&&(!complete&&attempts.at(-1)?.state!=="failed"||
     encode(read(dir,"tail"))!==encode({identity,previous})))throw Error("campaign_tail");
  const residual=[...files];
  if(residual.some(f=>!/^tmp-[a-zA-Z0-9]+$/.test(f)&&
    !(m.mode==="synthetic"&&/^\d+\.synthetic-trace$/.test(f))))throw Error("campaign_extra");
  const summary={identity,mode:m.mode,complete,sealed,residual,reserved:attempts.length,outputBytes,attempts,
    reportedTokens:attempts.reduce((n,a)=>n+(a.telemetry?.usage.totalTokens??0),0),
    charges:null,report:run.score(samples)};
  return {summary,predictions};
}
