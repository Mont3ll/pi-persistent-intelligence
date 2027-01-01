import {spawnSync} from "node:child_process";
import {closeSync,existsSync,fsyncSync,lstatSync,mkdtempSync,openSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {projectOfflineArm,sha256} from "./semantic-projection";
import {inspectOfflineRehearsal,rehearsalSpec,runOfflineRehearsal} from "./semantic-rehearsal";

type Run=Parameters<typeof rehearsalSpec>[0];
type Task=Run["tasks"][number];
type Limits=Parameters<typeof rehearsalSpec>[1] & {maxFrameBytes:number;maxTotalFrameBytes:number;maxSystemAndPayloadBytes:number};
export type ProjectionSettings=Readonly<{provider:string;endpoint:string;model:string;revision:string;
  effort:string;decoding:string;runtime:string;source:string}>;
const worker=fileURLToPath(new URL("../scripts/r4-pi-semantic-worker.ts",import.meta.url));
const frame=({kind,role,payload,systemSupplement}:Task)=>JSON.stringify({kind,role,payload,systemSupplement});
const encode=(x:unknown)=>JSON.stringify(x);

export function projectionManifest(run:Run,settings:ProjectionSettings,limits:Limits){
  const spec=rehearsalSpec(run,limits);
  const {provider,endpoint,model,revision,effort,decoding,runtime,source}=settings;
  const declared=Object.freeze({provider,endpoint,model,revision,effort,decoding,runtime,source});
  if(!Object.values(declared).every(s=>typeof s==="string" && /^[a-zA-Z0-9._-]{1,100}$/.test(s)))
    throw Error("invalid_projection_labels");
  const {maxFrameBytes,maxTotalFrameBytes,maxSystemAndPayloadBytes}=limits;
  const arms=Object.freeze(run.tasks.map(t=>projectOfflineArm(frame(t))));
  const frameBytes=arms.reduce((n,a)=>n+a.frameBytes,0);
  const inputBytes=arms.reduce((n,a)=>n+a.payloadBytes+a.systemBytes,0);
  if(![maxFrameBytes,maxTotalFrameBytes,maxSystemAndPayloadBytes].every(n=>Number.isSafeInteger(n)&&n>0)
     || arms.some(a=>a.frameBytes>maxFrameBytes) || frameBytes>maxTotalFrameBytes || inputBytes>maxSystemAndPayloadBytes)
    throw Error("projection_budget");
  const projectionHash=sha256(readFileSync(fileURLToPath(new URL("./semantic-projection.ts",import.meta.url))));
  const manifest={projectionHash,version:1,mode:"offline-paired-projection",tools:false,retries:0,
    declared,workerHash:sha256(readFileSync(worker)),spec,arms,frameBytes,inputBytes,
    maxFrameBytes,maxTotalFrameBytes,maxSystemAndPayloadBytes};
  return Object.freeze({...manifest,identity:sha256(encode(manifest))});
}

function privateDir(root:string){
  const path=resolve(root),s=lstatSync(path);
  if(!s.isDirectory() || realpathSync(path)!==path || (s.mode&0o077) ||
     (process.getuid && s.uid!==process.getuid()))throw Error("private_directory_required");
  return path;
}
function save(path:string,value:unknown){
  const fd=openSync(path,"wx",0o600);
  try{writeFileSync(fd,encode(value));fsyncSync(fd);}finally{closeSync(fd);}
}
function verify(path:string,value:unknown){
  const s=lstatSync(path);
  if(!s.isFile() || s.nlink!==1 || (s.mode&0o077) || (process.getuid && s.uid!==process.getuid()) ||
     readFileSync(path,"utf8")!==encode(value))throw Error("projection_evidence_mismatch");
}
function paths(registry:string,root:string,plan:string){
  const dir=privateDir(root),base=privateDir(registry);
  return {dir,ledger:join(base,plan+".projection"),rootHash:sha256(dir)};
}

export async function superviseProjection(registry:string,root:string,run:Run,settings:ProjectionSettings,
  limits:Limits,identity:string,responses:readonly string[]){
  const manifest=projectionManifest(run,settings,limits);
  if(identity!==manifest.identity || responses.length!==run.tasks.length)throw Error("projection_mismatch");
  const supplied=Array.from(responses);
  if(!supplied.every(r=>typeof r==="string" && Buffer.byteLength(r)<=manifest.spec.maxResponseBytes &&
    Buffer.from(r).toString("utf8")===r))throw Error("invalid_fixture");
  const {dir,ledger,rootHash}=paths(registry,root,run.plan);
  if(existsSync(join(dir,run.plan)))throw Error("evidence_exists");
  save(ledger,{identity,rootHash});
  save(ledger+".fixtures",supplied.map(sha256));
  let index=0;
  const result=await runOfflineRehearsal(dir,run,manifest.spec,manifest.spec.identity,async input=>{
    const i=index++,task=run.tasks[i]!,expected=manifest.arms[i]!;
    if(task.payload!==input.payload || task.systemSupplement!==input.systemSupplement ||
       sha256(readFileSync(worker))!==manifest.workerHash)throw Error("worker_drift");
    const home=mkdtempSync(join(tmpdir(),"pi-projection-"));
    try{
      const child=spawnSync(process.execPath,["--no-install",worker,"--offline-paired-projection"],{
        cwd:home,env:{HOME:home,TMPDIR:home,PATH:"/usr/bin:/bin"},input:frame(task),
        timeout:10000,killSignal:"SIGKILL",maxBuffer:4096});
      if(child.error || child.status!==0 || !child.stdout.equals(Buffer.from(encode(expected)+"\n")))
        throw Error("projection_failed");
      save(join(dir,run.plan,(i+1)+".projection"),expected);
      return supplied[i]!;
    }finally{rmSync(home,{recursive:true,force:true});}
  });
  save(ledger+".tail",{identity,tail:result.tail});
  return inspectProjection(registry,dir,run,settings,limits);
}

export function inspectProjection(registry:string,root:string,run:Run,settings:ProjectionSettings,limits:Limits){
  const manifest=projectionManifest(run,settings,limits);
  const {dir,ledger,rootHash}=paths(registry,root,run.plan);
  const {identity}=manifest;
  verify(ledger,{identity,rootHash});
  const result=inspectOfflineRehearsal(dir,run,manifest.spec);
  const fixturePath=ledger+".fixtures";
  const info=lstatSync(fixturePath);
  if(!info.isFile() || info.size>run.tasks.length*70+2 || info.nlink!==1 || (info.mode&0o077) ||
     (process.getuid && info.uid!==process.getuid()))throw Error("invalid_fixture_records");
  const hashes:unknown=JSON.parse(readFileSync(fixturePath,"utf8"));
  if(!Array.isArray(hashes)||hashes.length!==run.tasks.length ||
     !hashes.every(h=>typeof h==="string" && /^[a-f0-9]{64}$/.test(h)))throw Error("invalid_fixture_records");
  for(const {state,ordinal} of result.attempts){
    if(state==="returned" && hashes[ordinal-1]!==result.report.journal[ordinal-1]!.responseHash)throw Error("fixture_mismatch");
    if(state==="returned")verify(join(dir,run.plan,ordinal+".projection"),manifest.arms[ordinal-1]);
  }
  const sealed=existsSync(ledger+".tail");
  if(sealed)verify(ledger+".tail",{identity,tail:result.tail});
  return {identity,sealed,rehearsal:result};
}
