import {test,expect} from "bun:test";
import {transportHost,type SyntheticTransport} from "../../src/semantic-promotion-transport";
import type {SemanticRequest} from "../../src/semantic-assessment";
import type {CanonicalContextRequest} from "../../src/semantic-canonical-context";

const req={version:1,source:{role:"user",sessionId:"s",turnId:"t",text:"fixture",hash:"h"},instructions:"test"} as const satisfies SemanticRequest;
const canonical:CanonicalContextRequest={version:1,contextHash:"h",candidate:"fixture",rules:[],instructions:"test"};
async function fixture(run:(input:SyntheticTransport,calls:string[])=>Promise<void>){
  const env={PI_R4_PI_PROVIDER:"fixture",PI_R4_PI_MODEL:"model",PI_R4_TYPED_DESTINATION:"offline",PI_R4_TYPED_RETENTION:"none"};
  const prior=Object.keys(env).map(k=>[k,process.env[k]] as const);
  const calls:string[]=[];
  try{
    Object.assign(process.env,env);
    await run({worker:{root:"fixture",projectId:"p",lane:"fact",maxAssessments:3,
      experimentalSyntheticOnly:true,approved:()=>true},
      target:{provider:"fixture",model:"model",destination:"offline",retention:"none"},
      timeoutMs:500,approveCanonicalContext:()=>false,
      exchange:async(stage,json)=>{calls.push(stage);return json;}},calls);
  }finally{for(const [key,value] of prior)if(value===undefined)delete process.env[key];else process.env[key]=value;}
}
test("transport separates stages and requires independent canonical consent",()=>fixture(async(input,calls)=>{
  const host=transportHost(input);
  for(const adapter of [host.review!,host.worker.primary,host.worker.confirmation,host.worker.guarded!])
    expect(await adapter.assess(req)).toEqual(req);
  const signal=new AbortController().signal;
  await expect(host.worker.canonical.assess(canonical,signal)).rejects.toThrow("promotion_transport_unavailable");
  expect(calls).toEqual(["review","primary","confirmation","guarded"]);
  input.approveCanonicalContext=()=>true;
  expect(await transportHost(input).worker.canonical.assess(canonical,signal)).toEqual(canonical);
}));
test("transport refuses changed targets and oversized serialized requests",()=>fixture(async(input,calls)=>{
  const host=transportHost(input);
  await expect(host.worker.primary.assess({...req,instructions:"ü".repeat(18000)})).rejects.toThrow();
  process.env.PI_R4_PI_MODEL="changed";
  expect(host.worker.approved()).toBe(false);
  await expect(host.worker.primary.assess(req)).rejects.toThrow();
  expect(calls).toEqual([]);
}));
test("transport bounds responses, hides errors and cancels stalled calls",()=>fixture(async(input)=>{
  for(const reply of ["malformed",JSON.stringify("a".repeat(16000))]){
    input.exchange=async()=>reply;
    await expect(transportHost(input).worker.primary.assess(req)).rejects.toThrow("promotion_transport_unavailable");
  }
  let cancelled=false;
  input.timeoutMs=10;
  input.exchange=(_,__,signal)=>new Promise<string>(()=>signal.addEventListener("abort",()=>{cancelled=true;}));
  await expect(transportHost(input).worker.primary.assess(req)).rejects.toThrow("promotion_transport_unavailable");
  expect(cancelled).toBe(true);
}));

test("transport discards a response after admission closes",()=>fixture(async(input)=>{
  let active=true;
  input.exchange=async()=>{active=false;return "{}";};
  const host=transportHost(input,()=>active);
  await expect(host.worker.primary.assess(req)).rejects.toThrow("promotion_transport_unavailable");
  expect(host.worker.approved()).toBe(false);
}));
