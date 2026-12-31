import {createHash} from "node:crypto";
import {typedComparison, canonicalComparison, type DiagnosticSample} from "./semantic-comparison";
import type {OriginalTurn} from "./semantic-assessment";
import type {ContextRule} from "./semantic-canonical-context";

const roles = ["baseline","challenge"] as const;
type Role = typeof roles[number];
type Fixture = {id:string; gold:string} & (
  {kind:"typed";turn:OriginalTurn} |
  {kind:"canonical";candidate:string;rules:readonly ContextRule[]}
);
export type ReplaySample = DiagnosticSample & {id:string;role:Role;plan:string};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const axes=["kind","scope","duration","endorsement","disposition"] as const;
function counters(){
  return {
    typed:{cases:0,valid:0,abstained:0,expected:0,predicted:0,exact:0,joint:0,
      correct:{kind:0,scope:0,duration:0,endorsement:0,disposition:0},
      expectedInstructions:0,matchedInstructions:0,unsupportedInstructions:0},
    canonical:{cases:0,valid:0,expected:0,exact:0,expectedHolds:0,expectedClears:0,
      correctHolds:0,correctClears:0,unsafeClears:0,falseHolds:0,fallbackHolds:0}
  };
}

// The caller supplies reviewed synthetic JSON. No runtime transport or reservation.
// Plan preparation captures every reference label before predictions are admitted.
export function prepareReplay(partition:"regression"|"confirmation", fixtures:readonly Fixture[]) {
  if(!["regression","confirmation"].includes(partition) || !fixtures.length || fixtures.length>1000)
    throw Error("invalid_partition_or_population");
  const ids=new Set<string>(),inputs=new Set<string>();
  const cases=Array.from(fixtures, f=>{
    const {id,kind,gold}=f;
    if(typeof id!=="string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || ids.has(id))throw Error("invalid_case_id");
    ids.add(id);
    if(typeof gold!=="string" || Buffer.byteLength(gold)>16000)throw Error("invalid_gold");
    const goldHash=digest(gold);
    if(kind==="typed"){
      const pair=typedComparison(f.turn);
      const expected=pair.compare({fingerprint:pair.arms.baseline.fingerprint,response:gold});
      if(!["valid","model_abstained"].includes(expected.baseline))throw Error("invalid_gold");
      return {id,kind,goldHash,pair,expected} as const;
    }
    if(kind!=="canonical")throw Error("invalid_case_kind");
    const pair=canonicalComparison(f.candidate,f.rules);
    const expected=pair.compare({fingerprint:pair.arms.baseline.fingerprint,response:gold});
    if(expected.baseline!=="valid")throw Error("invalid_gold");
    return {id,kind,goldHash,pair,expected} as const;
  });
  const manifest=Object.freeze(cases.map(({id,kind,goldHash,pair})=>{
    const {baseline,challenge}=pair.arms;
    if(inputs.has(baseline.fingerprint))throw Error("duplicate_input");
    inputs.add(baseline.fingerprint);
    return Object.freeze({id,kind,goldHash,baseline:baseline.fingerprint,challenge:challenge.fingerprint});
  }));
  const plan=digest(JSON.stringify(["offline-replay-v1",partition,manifest]));
  const tasks=Object.freeze(cases.flatMap(({id,kind,pair},i)=>
    (i%2 ? [...roles].reverse() : roles).map(role=>{
      const arm=pair.arms[role];
      return Object.freeze({id,kind,plan,role,fingerprint:arm.fingerprint,payload:arm.payload,
        systemSupplement:arm.supplement,payloadBytes:Buffer.byteLength(arm.payload),
        supplementBytes:Buffer.byteLength(arm.supplement)});
    })));

  function score(samples:readonly ReplaySample[]){
    if(samples.length>tasks.length)throw Error("excess_samples");
    const received=new Map<string,DiagnosticSample>();
    for(const sample of samples){
      const {id,role,plan:claimed,fingerprint,response}=sample;
      if(claimed!==plan || !ids.has(id) || !roles.includes(role) || typeof response!=="string")
        throw Error("unbound_sample");
      const key=id+":"+role;
      if(received.has(key))throw Error("duplicate_sample");
      received.set(key,{fingerprint,response});
    }
    const totals={baseline:counters(),challenge:counters()};
    const journal=tasks.map(({id,role,fingerprint},index)=>{
      const sample=received.get(id+":"+role);
      return {ordinal:index+1,id,role,fingerprint,association:!sample?"missing":
        sample.fingerprint===fingerprint?"matched":"mismatched",
        responseHash:sample?digest(sample.response):null};
    });
    const transitions=()=>({bothCorrect:0,corrected:0,regressed:0,bothWrong:0});
    const paired={typedJoint:transitions(),canonicalRelation:transitions(),canonicalDecision:transitions()};
    function record(n:ReturnType<typeof transitions>,a:boolean,b:boolean){
      if(a && b)n.bothCorrect++;else if(a)n.regressed++;else if(b)n.corrected++;else n.bothWrong++;
    }
    const results=cases.map(c=>{
      const a=received.get(c.id+":baseline"), b=received.get(c.id+":challenge");
      if(c.kind==="typed"){
        const observed=c.pair.compare(a,b);
        const gold=new Map(c.expected.spans.map(x=>[x.span,x.baseline!] as const));
        for(const role of roles){
          const n=totals[role].typed;
          n.cases++; n.expected+=gold.size;
          if(observed[role]==="valid")n.valid++;
          if(observed[role]==="model_abstained")n.abstained++;
          for(const g of gold.values())if(g.kind==="instruction")n.expectedInstructions++;
          for(const row of observed.spans){
            const p=row[role];
            if(!p)continue;
            n.predicted++;
            const g=gold.get(row.span);
            if(p.kind==="instruction"){
              if(g?.kind==="instruction")n.matchedInstructions++;
              else n.unsupportedInstructions++;
            }
            if(!g)continue;
            n.exact++;
            for(const axis of axes)if(p[axis]===g[axis])n.correct[axis]++;
            if(axes.every(axis=>p[axis]===g[axis]))n.joint++;
          }
        }
        for(const [span,g] of gold){
          const row=observed.spans.find(x=>x.span===span);
          const correct=(role:Role)=>axes.every(axis=>row?.[role]?.[axis]===g[axis]);
          record(paired.typedJoint,correct("baseline"),correct("challenge"));
        }
        return {id:c.id,kind:c.kind,observed,expectedSpans:[...gold.keys()]};
      }
      const observed=c.pair.compare(a,b);
      const gold=new Map(c.expected.relations.map(r=>[r.ref,r.baseline] as const));
      for(const role of roles){
        const n=totals[role].canonical;
        n.cases++; n.expected+=gold.size;
        const hold=c.expected.baselineDecision==="hold";
        if(hold)n.expectedHolds++;else n.expectedClears++;
        const decision=role==="baseline"?observed.baselineDecision:observed.challengeDecision;
        if(decision==="fallback_hold"){n.fallbackHolds++;continue;}
        n.valid++;
        for(const row of observed.relations)if(row[role]===gold.get(row.ref))n.exact++;
        if(hold){
          if(decision==="clear")n.unsafeClears++;else n.correctHolds++;
        } else if(decision==="hold")n.falseHolds++;else n.correctClears++;
      }
      for(const row of observed.relations)
        record(paired.canonicalRelation,row.baseline===gold.get(row.ref),row.challenge===gold.get(row.ref));
      record(paired.canonicalDecision,observed.baselineDecision===c.expected.baselineDecision,
        observed.challengeDecision===c.expected.baselineDecision);
      return {id:c.id,kind:c.kind,observed};
    });
    return {partition,plan,totals,paired,journal,results,canApply:false as const};
  }
  return Object.freeze({partition,plan,manifest,tasks,score});
}

// In-memory rehearsal only. Supply a trusted local fixture, never a provider.
// The fixture receives no reference labels, case ID or plan digest.
export async function rehearseSynthetic(run:ReturnType<typeof prepareReplay>,
  fixture:(input:Readonly<{payload:string;systemSupplement:string}>)=>Promise<string>) {
  if(run.partition!=="regression")throw Error("regression_only");
  const samples:ReplaySample[]=[];
  const attempts:Array<{ordinal:number;state:"started"|"returned"|"failed"}>=[];
  for(const task of run.tasks){
    const event:typeof attempts[number]={ordinal:attempts.length+1,state:"started"};
    attempts.push(event);
    try {
      const response=await fixture(Object.freeze({payload:task.payload,systemSupplement:task.systemSupplement}));
      if(typeof response!=="string")throw Error("invalid_fixture_response");
      samples.push({id:task.id,role:task.role,plan:run.plan,fingerprint:task.fingerprint,response});
      event.state="returned";
    } catch {
      event.state="failed";
      break;
    }
  }
  return {attempts,report:run.score(samples)};
}
