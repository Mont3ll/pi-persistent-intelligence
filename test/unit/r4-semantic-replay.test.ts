import {test,expect} from "bun:test";
import {prepareReplay,rehearseSynthetic} from "../../src/semantic-replay";
import {typedComparison,canonicalComparison} from "../../src/semantic-comparison";

const turn={sessionId:"demo",turnId:"one",text:"The kiln must stay below 800 degrees."};
const candidate="Log repairs digitally.";
const rules=[{ref:"r1",statement:"Use paper for repairs.",scope:"project",layer:"L2",
  appliesWhen:[],doesNotApplyWhen:[],exceptions:[]}] as const;
const sourceHash=JSON.parse(typedComparison(turn).arms.baseline.payload).source.hash;
const contextHash=JSON.parse(canonicalComparison(candidate,rules).arms.baseline.payload).contextHash;
const typed=(kind:string)=>JSON.stringify({version:1,sourceHash,outcome:"proposed",propositions:[
  {quote:turn.text,kind,scope:"project",endorsement:"direct_user",disposition:"durable",duration:"standing"}
]});
const relation=(relation:string)=>JSON.stringify({version:1,contextHash,relations:[{ref:"r1",relation}]});
const fact={kind:"typed" as const,id:"t",turn,gold:typed("fact")};
const context={kind:"canonical" as const,id:"c",candidate,rules,gold:relation("contradicts")};
const plan=prepareReplay("regression",[fact,context]);
const sample=(index:number,response:string)=>{
  const {id,role,fingerprint}=plan.tasks[index]!;
  return {plan:plan.plan,id,role,fingerprint,response};
};

test("counterbalanced preparation keeps labels out of tasks",()=>{
  expect(plan.tasks.map(t=>t.role)).toEqual(["baseline","challenge","challenge","baseline"]);
  expect(plan.tasks[0]!.payload).toBe(plan.tasks[1]!.payload);
  expect(plan.tasks.some(t=>"gold" in t || "goldHash" in t)).toBe(false);
});
test("partition, order and reference labels bind the plan",()=>{
  expect(new Set([plan.plan,prepareReplay("confirmation",[fact,context]).plan,
    prepareReplay("regression",[context,fact]).plan,
    prepareReplay("regression",[{...fact,gold:typed("task")},context]).plan]).size).toBe(4);
});
test("reject duplicate cases, repeated payloads and invalid reference data",()=>{
  expect(()=>prepareReplay("regression",[fact,fact])).toThrow();
  expect(()=>prepareReplay("regression",[fact,{...fact,id:"other"}])).toThrow();
  expect(()=>prepareReplay("regression",[{...context,gold:"{}"}])).toThrow();
});
test("missing predictions keep the entire reference population",()=>{
  const out=plan.score([]);
  expect(out.totals.baseline.typed.expected).toBe(1);
  expect(out.totals.challenge.canonical.expected).toBe(1);
  expect(out.totals.challenge.canonical.fallbackHolds).toBe(1);
  expect(out.totals.challenge.canonical.correctHolds).toBe(0);
  expect(out.paired.typedJoint.bothWrong).toBe(1);
});
test("score corrected authority and a regressed canonical clear separately",()=>{
  const out=plan.score([sample(3,context.gold),sample(2,relation("unrelated")),
    sample(1,fact.gold),sample(0,typed("instruction"))]);
  expect(out.totals.baseline.typed.unsupportedInstructions).toBe(1);
  expect(out.paired.typedJoint.corrected).toBe(1);
  expect(out.paired.canonicalRelation.regressed).toBe(1);
  expect(out.paired.canonicalDecision.regressed).toBe(1);
  expect(out.totals.challenge.canonical.unsafeClears).toBe(1);
  expect(out.canApply).toBe(false);
  expect(JSON.stringify(out).includes(turn.text)).toBe(false);
});
test("incorrect label can still be a correct hold",()=>{
  const out=plan.score([sample(3,relation("uncertain"))]);
  expect(out.totals.baseline.canonical.correctHolds).toBe(1);
  expect(out.totals.baseline.canonical.exact).toBe(0);
});
test("reject duplicate response and foreign plan",()=>{
  const s=sample(0,fact.gold);
  expect(()=>plan.score([s,s])).toThrow();
  expect(()=>plan.score([{...s,plan:"foreign"}])).toThrow();
});
test("wrong arm is recorded without credit",()=>{
  const out=plan.score([{...sample(0,fact.gold),role:"challenge"}]);
  expect(out.journal[1]!.association).toBe("mismatched");
  expect(out.totals.challenge.typed.joint).toBe(0);
});
test("mutating input after preparation cannot change frozen gold",()=>{
  const copy={...fact,turn:{...turn}};
  const run=prepareReplay("regression",[copy,context]);
  copy.gold=typed("event");
  copy.turn.text="unrelated";
  expect(run.score([sample(0,fact.gold)]).totals.baseline.typed.joint).toBe(1);
});

test("fixture failure stops without retry and preserves skipped denominators",async()=>{
  let calls=0;
  const out=await rehearseSynthetic(plan,async input=>{
    if(++calls===2)throw Error("private fixture failure");
    if(Object.keys(input).sort().join(",")!=="payload,systemSupplement")throw Error("unexpected input");
    return fact.gold;
  });
  expect(calls).toBe(2);
  expect(out.attempts.map(x=>x.state)).toEqual(["returned","failed"]);
  expect(out.report.journal.map(x=>x.association)).toEqual(["matched","missing","missing","missing"]);
  expect(out.report.totals.baseline.canonical.expected).toBe(1);
  expect(JSON.stringify(out).includes("private fixture failure")).toBe(false);
});
