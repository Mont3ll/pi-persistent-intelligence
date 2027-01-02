import {test,expect} from "bun:test";
import {mkdtempSync,realpathSync,rmSync,readFileSync,writeFileSync,appendFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {typedComparison} from "../../src/semantic-comparison";
import {prepareReplay} from "../../src/semantic-replay";
import {inspectOfflineRehearsal,rehearsalSpec,runOfflineRehearsal} from "../../src/semantic-rehearsal";

const turn={sessionId:"demo",turnId:"one",text:"The archive contains six volumes."};
const sourceHash=JSON.parse(typedComparison(turn).arms.baseline.payload).source.hash;
const gold=JSON.stringify({version:1,sourceHash,outcome:"proposed",propositions:[
  {quote:turn.text,kind:"fact",scope:"project",endorsement:"direct_user",disposition:"durable",duration:"standing"}
]});
const cases=[{id:"a",kind:"typed" as const,turn,gold}];
const run=prepareReplay("regression",cases);
const limits={maxAttempts:2,maxInputBytes:72000,maxResponseBytes:16000};
const spec=rehearsalSpec(run,limits);
function check(name:string,body:(root:string,dir:string)=>Promise<void>){
  test(name,async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),"replay-")));
    try{await body(root,join(root,run.plan));}finally{rmSync(root,{recursive:true,force:true});}
  });
}
test("regression only and bounded before starting",()=>{
  expect(()=>rehearsalSpec(prepareReplay("confirmation",cases),limits)).toThrow();
  expect(()=>rehearsalSpec(run,{...limits,maxAttempts:1})).toThrow();
  expect(()=>rehearsalSpec(run,{...limits,maxInputBytes:spec.inputBytes-1})).toThrow();
  expect(()=>rehearsalSpec(run,{...limits,maxResponseBytes:16001})).toThrow();
});
check("wrong identity consumes nothing",async(root,dir)=>{
  await expect(runOfflineRehearsal(root,run,limits,"wrong",async()=>gold)).rejects.toThrow();
  expect(existsSync(dir)).toBe(false);
});
check("start is visible before fixture and results reconstruct",async(root,dir)=>{
  const observed:string[]=[];
  const out=await runOfflineRehearsal(root,run,limits,spec.identity,async input=>{
    observed.push(inspectOfflineRehearsal(root,run,limits).attempts.at(-1)!.state);
    if(Object.keys(input).length!==2)throw Error();
    return gold;
  });
  expect(observed).toEqual(["unresolved","unresolved"]);
  expect(out.complete).toBe(true);
  expect(out.report.totals.challenge.typed.joint).toBe(1);
  expect(inspectOfflineRehearsal(root,run,limits)).toEqual(out);
  expect(readFileSync(join(dir,"events.jsonl"),"utf8").includes(turn.text)).toBe(false);
});
check("one shot even after failure",async(root)=>{
  const out=await runOfflineRehearsal(root,run,limits,spec.identity,async()=>{throw Error("private text");});
  expect(out.attempts[0]?.state).toBe("failed");
  expect(out.report.totals.challenge.typed.expected).toBe(1);
  expect(JSON.stringify(out).includes("private text")).toBe(false);
  await expect(runOfflineRehearsal(root,run,limits,spec.identity,async()=>gold)).rejects.toThrow();
});
check("oversize stops before response storage",async(root,dir)=>{
  const out=await runOfflineRehearsal(root,run,limits,spec.identity,async()=>"🧭".repeat(4001));
  expect(out.attempts[0]?.state).toBe("rejected");
  expect(existsSync(join(dir,"1.response"))).toBe(false);
});
check("malformed returned text gets no semantic credit",async root=>{
  const out=await runOfflineRehearsal(root,run,limits,spec.identity,async()=>"bad");
  expect(out.complete).toBe(true);
  expect(out.report.totals.baseline.typed.valid).toBe(0);
});
check("response mismatch refuses replay",async(root,dir)=>{
  await runOfflineRehearsal(root,run,limits,spec.identity,async()=>gold);
  writeFileSync(join(dir,"1.response"),"wrong");
  expect(()=>inspectOfflineRehearsal(root,run,limits)).toThrow();
});
check("partial tail refuses inspection",async(root,dir)=>{
  await runOfflineRehearsal(root,run,limits,spec.identity,async()=>gold);
  appendFileSync(join(dir,"events.jsonl"),"{");
  expect(()=>inspectOfflineRehearsal(root,run,limits)).toThrow();
});
