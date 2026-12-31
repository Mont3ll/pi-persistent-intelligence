import { expect, test } from "bun:test";
import { typedComparison, canonicalComparison } from "../../src/semantic-comparison";
const turn={sessionId:"demo",turnId:"one",text:"The kiln must stay below 800 degrees."};
const pair=typedComparison(turn);
type Arm={fingerprint:string;payload:string};
const sample=(arm:Arm,data:unknown)=>({fingerprint:arm.fingerprint,response:JSON.stringify(data)});
const typed=(arm:Arm,overrides:Record<string,string>={})=>sample(arm,{
  version:1,sourceHash:JSON.parse(arm.payload).source.hash,outcome:"proposed",
  propositions:[{quote:turn.text,kind:"fact",disposition:"durable",duration:"standing",
    scope:"project",endorsement:"direct_user",...overrides}]
});
const {baseline:a,challenge:b}=pair.arms;
test("same input, distinct instructions and fingerprints",()=>{
  expect(a.payload).toBe(b.payload);
  expect(a.fingerprint===b.fingerprint).toBe(false);
  expect(typedComparison(turn).arms.challenge.fingerprint).toBe(b.fingerprint);
  expect(pair.compare(typed(a),typed(a)).challenge).toBe("mismatched");
});
test("authority drift is visible without exposing the quote",()=>{
  const out=pair.compare(typed(a,{kind:"instruction"}),typed(b));
  expect(out.spans[0]?.differences).toEqual(["kind"]);
  expect(out.spans[0]?.instructionRouteChanged).toBe(true);
  expect(JSON.stringify(out).includes(turn.text)).toBe(false);
  expect(out.canApply).toBe(false);
});
test("preserve all independent retention differences",()=>{
  const out=pair.compare(typed(a),typed(b,{kind:"task",scope:"session",duration:"bounded",
    disposition:"temporary",endorsement:"reported"}));
  expect(out.spans[0]?.differences).toEqual(["kind","endorsement","duration","scope","disposition"]);
});
test("partial quotation is not aligned as an exact match",()=>{
  const out=pair.compare(typed(a),typed(b,{quote:"The kiln"}));
  expect(out.spans.length).toBe(2);
});
test("abstention, wrong hash and missing sample are distinct",()=>{
  const body={version:1,sourceHash:JSON.parse(a.payload).source.hash,outcome:"abstain",propositions:[]};
  const out=pair.compare(sample(a,body),sample(b,{...body,sourceHash:"wrong"}));
  expect(out.baseline).toBe("model_abstained");
  expect(out.challenge).toBe("envelope_source_hash");
  expect(pair.compare().baseline).toBe("missing");
});
const context=canonicalComparison("Use a paper log for emergency repairs.",[{
  ref:"r1",statement:"Log all repairs digitally.",scope:"project",layer:"L2",
  appliesWhen:[],doesNotApplyWhen:[],exceptions:[]
}]);
const {baseline:c,challenge:d}=context.arms;
const relation=(arm:Arm,value:string)=>sample(arm,{version:1,contextHash:JSON.parse(arm.payload).contextHash,
  relations:[{ref:"r1",relation:value}]});
test("relation changes remain visible within two holds",()=>{
  const out=context.compare(relation(c,"contradicts"),relation(d,"qualifies"));
  expect(out.relations).toEqual([{ref:"r1",baseline:"contradicts",challenge:"qualifies"}]);
  expect(out.baselineDecision).toBe("hold");
  expect(out.challengeDecision).toBe("hold");
});
test("fallback never counts as a semantic hold",()=>{
  const out=context.compare(relation(c,"uncertain"),relation(d,"invalid"));
  expect(out.challengeDecision).toBe("fallback_hold");
  expect(out.relations[0]?.challenge).toBe(null);
});
test("two advisory clears cannot authorize application",()=>{
  const out=context.compare(relation(c,"unrelated"),relation(d,"unrelated"));
  expect(out.challengeDecision).toBe("clear");
  expect(out.canApply).toBe(false);
});
test("reject oversized response and empty inventory",()=>{
  expect(context.compare(undefined,{fingerprint:d.fingerprint,response:"x".repeat(16001)}).challenge).toBe("invalid");
  expect(()=>canonicalComparison("candidate",[])).toThrow();
});
