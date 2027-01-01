import {test,expect} from "bun:test";
import {mkdtempSync,realpathSync,rmSync,mkdirSync,writeFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {typedComparison,canonicalComparison} from "../../src/semantic-comparison";
import {prepareReplay} from "../../src/semantic-replay";
import {projectOfflineArm} from "../../src/semantic-projection";
import {projectionManifest,superviseProjection,inspectProjection} from "../../src/semantic-supervisor";

const turn={sessionId:"demo",turnId:"one",text:"The kiln uses steam."};
const sourceHash=JSON.parse(typedComparison(turn).arms.baseline.payload).source.hash;
const typed=JSON.stringify({version:1,sourceHash,outcome:"proposed",propositions:[
  {quote:turn.text,kind:"fact",scope:"project",endorsement:"direct_user",disposition:"durable",duration:"standing"}
]});
const candidate="Log repairs digitally.";
const rules=[{ref:"r1",statement:"Use paper for repairs.",scope:"project",layer:"L2",
  appliesWhen:[],doesNotApplyWhen:[],exceptions:[]}] as const;
const contextHash=JSON.parse(canonicalComparison(candidate,rules).arms.baseline.payload).contextHash;
const canonical=JSON.stringify({version:1,contextHash,relations:[{ref:"r1",relation:"contradicts"}]});
const cases=[{id:"a",kind:"typed" as const,turn,gold:typed},
  {id:"b",kind:"canonical" as const,candidate,rules,gold:canonical}];
const run=prepareReplay("regression",cases);
const settings={provider:"fixture",endpoint:"local",model:"demo",revision:"1",effort:"low",
  decoding:"fixed",runtime:"bun",source:"test"};
const limits={maxAttempts:4,maxInputBytes:150000,maxResponseBytes:16000,
  maxFrameBytes:128000,maxTotalFrameBytes:250000,maxSystemAndPayloadBytes:200000};
const m=projectionManifest(run,settings,limits);
test("same payload and different system prompt in both protocols",()=>{
  for(const i of [0,2]){
    expect(m.arms[i]!.payloadHash).toBe(m.arms[i+1]!.payloadHash);
    expect(m.arms[i]!.systemHash===m.arms[i+1]!.systemHash).toBe(false);
  }
});
test("reject arbitrary supplement or extra field",()=>{
  const {kind,role,payload,systemSupplement}=run.tasks[0]!;
  expect(()=>projectOfflineArm(JSON.stringify({kind,role,payload,systemSupplement:"extra"}))).toThrow();
  expect(()=>projectOfflineArm(JSON.stringify({kind,role,payload,systemSupplement,extra:true}))).toThrow();
});
test("settings and framing ceilings are bound",()=>{
  expect(projectionManifest(run,{...settings,revision:"2"},limits).identity===m.identity).toBe(false);
  expect(()=>projectionManifest(run,settings,{...limits,maxTotalFrameBytes:m.frameBytes-1})).toThrow();
  expect(()=>projectionManifest(run,settings,{...limits,maxSystemAndPayloadBytes:m.inputBytes-1})).toThrow();
});
test("confirmation never enters offline projection",()=>{
  expect(()=>projectionManifest(prepareReplay("confirmation",cases),settings,limits)).toThrow();
});
test("worker projections, independent registry, read-only recovery",async()=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),"pi-projection-test-")));
  const [registry,root,other]=["registry","first","other"].map(x=>join(base,x));
  try{
    for(const dir of [registry,root,other])mkdirSync(dir,{mode:0o700});
    const execute=(dir:string,identity:string)=>superviseProjection(registry,dir,run,settings,limits,identity,
      [typed,typed,canonical,canonical]);
    await expect(execute(root,"wrong")).rejects.toThrow();
    const out=await execute(root,m.identity);
    expect(out.sealed).toBe(true);
    expect(out.rehearsal.complete).toBe(true);
    expect(out.rehearsal.report.totals.challenge.canonical.exact).toBe(1);
    expect(out.rehearsal.report.totals.baseline.typed.joint).toBe(1);
    expect(inspectProjection(registry,root,run,settings,limits)).toEqual(out);
    await expect(execute(other,m.identity)).rejects.toThrow();
    expect(existsSync(join(other,run.plan))).toBe(false);
    writeFileSync(join(root,run.plan,"1.projection"),"{}");
    expect(()=>inspectProjection(registry,root,run,settings,limits)).toThrow();
  }finally{rmSync(base,{recursive:true,force:true});}
});
