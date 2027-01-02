import {createHash} from "node:crypto";
import {closeSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import type {prepareReplay,ReplaySample} from "./semantic-replay";

type Run=ReturnType<typeof prepareReplay>;
type Limits=Readonly<{maxAttempts:number;maxInputBytes:number;maxResponseBytes:number}>;
type Input=Readonly<{payload:string;systemSupplement:string}>;
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
const encode=(value:unknown)=>JSON.stringify(value);
const fail=():never=>{throw Error("invalid_rehearsal_evidence");};

export function rehearsalSpec(run:Run,limits:Limits){
  const {maxAttempts,maxInputBytes,maxResponseBytes}=limits;
  const inputBytes=run.tasks.reduce((n,t)=>n+t.payloadBytes+t.supplementBytes,0);
  if(run.partition!=="regression" || !/^[a-f0-9]{64}$/.test(run.plan) ||
    ![maxAttempts,maxInputBytes,maxResponseBytes].every(x=>Number.isSafeInteger(x)&&x>0) ||
    run.tasks.length>maxAttempts || inputBytes>maxInputBytes || maxResponseBytes>16000)
    throw Error("invalid_rehearsal_scope");
  const spec={version:1,mode:"offline-fixture",plan:run.plan,attempts:run.tasks.length,
    inputBytes,maxAttempts,maxInputBytes,maxResponseBytes};
  return Object.freeze({...spec,identity:hash(encode(spec))});
}

function privatePath(path:string,dir:boolean){
  const s=lstatSync(path);
  if((dir?!s.isDirectory():!s.isFile()||s.nlink!==1) || (s.mode&0o077)!==0 ||
    (process.getuid && s.uid!==process.getuid()) || realpathSync(path)!==path)fail();
}
function save(path:string,text:string){
  const fd=openSync(path,"wx",0o600);
  try {writeFileSync(fd,text);fsyncSync(fd);} finally {closeSync(fd);}
}
function read(path:string,limit:number){
  privatePath(path,false);
  if(lstatSync(path).size>limit)fail();
  return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(readFileSync(path));
}
function location(root:string,run:Run){
  const parent=resolve(root);
  privatePath(parent,true);
  return join(parent,run.plan);
}
function start(run:Run,index:number){
  const t=run.tasks[index]!;
  return {state:"started",ordinal:index+1,role:t.role,fingerprint:t.fingerprint,
    payloadHash:hash(t.payload),supplementHash:hash(t.systemSupplement)};
}

// Trusted synthetic callbacks only. Exclusive directory creation consumes this
// plan in this evidence root even if the process exits before its first call.
export async function runOfflineRehearsal(root:string,run:Run,limits:Limits,identity:string,
  fixture:(input:Input)=>Promise<string>){
  const spec=rehearsalSpec(run,limits);
  if(identity!==spec.identity)throw Error("rehearsal_spec_mismatch");
  const dir=location(root,run);
  mkdirSync(dir,{mode:0o700});
  privatePath(dir,true);
  const fd=openSync(join(dir,"events.jsonl"),"ax",0o600);
  let previous=spec.identity;
  function append(event:object){
    const line=encode({previous,time:new Date().toISOString(),event});
    writeFileSync(fd,line+"\n");
    fsyncSync(fd);
    previous=hash(line);
  }
  try{
    append(spec);
    for(const [index,t] of run.tasks.entries()){
      const ordinal=index+1;
      append(start(run,index));
      let response:string;
      try{
        response=await fixture(Object.freeze({payload:t.payload,systemSupplement:t.systemSupplement}));
      }catch{
        append({state:"failed",ordinal});
        break;
      }
      if(typeof response!=="string" || Buffer.byteLength(response)>spec.maxResponseBytes ||
          Buffer.from(response).toString("utf8")!==response){
        append({state:"rejected",ordinal});
        break;
      }
      save(join(dir,ordinal+".response"),response);
      append({state:"returned",ordinal,bytes:Buffer.byteLength(response),responseHash:hash(response)});
    }
  }finally{closeSync(fd);}
  return inspectOfflineRehearsal(root,run,spec);
}

// Read-only. Only a committed return with matching private bytes earns credit.
export function inspectOfflineRehearsal(root:string,run:Run,limits:Limits){
  const spec=rehearsalSpec(run,limits);
  const dir=location(root,run);
  privatePath(dir,true);
  const lines=read(join(dir,"events.jsonl"),4096+run.tasks.length*2048).split("\n");
  if(lines.pop()!=="" || !lines.length)fail();
  let previous=spec.identity;
  const samples:ReplaySample[]=[];
  let pending=false,stopped=false;
  const attempts:{ordinal:number;state:string;startedAt:string;endedAt?:string}[]=[];
  for(const [i,line] of lines.entries()){
    let row;
    try{row=JSON.parse(line);}catch{return fail();}
    if(!row || row.previous!==previous || typeof row.time!=="string" ||
       !Number.isFinite(Date.parse(row.time)) || new Date(row.time).toISOString()!==row.time ||
       line!==encode({previous,time:row.time,event:row.event}) || stopped)fail();
    previous=hash(line);
    const e=row.event;
    if(i===0){if(encode(e)!==encode(spec))fail();continue;}
    const index=samples.length,ordinal=index+1,t=run.tasks[index];
    if(!t || !e)fail();
    if(!pending){
      if(encode(e)!==encode(start(run,index)))fail();
      attempts.push({ordinal,state:"unresolved",startedAt:row.time});
      pending=true;
      continue;
    }
    if(e.state==="returned"){
      const response=read(join(dir,ordinal+".response"),spec.maxResponseBytes);
      if(encode(e)!==encode({state:"returned",ordinal,bytes:Buffer.byteLength(response),responseHash:hash(response)}))fail();
      samples.push({id:t.id,role:t.role,plan:run.plan,fingerprint:t.fingerprint,response});
    }else{
      if(!["failed","rejected"].includes(e.state)||encode(e)!==encode({state:e.state,ordinal}))fail();
      stopped=true;
    }
    Object.assign(attempts[index]!,{state:e.state,endedAt:row.time});
    pending=false;
  }
  return {spec,attempts,tail:previous,complete:samples.length===run.tasks.length,report:run.score(samples)};
}
