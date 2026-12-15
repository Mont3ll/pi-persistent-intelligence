import {semanticRequest,inspectTypedSemanticProposal,SEMANTIC_KINDS,type TypedSemanticProposition,type TypedSemanticReview,type OriginalTurn} from "./semantic-assessment";
import {parseSemanticBenchmark,scoreSemanticBenchmark} from "./semantic-benchmark";
import {planTypedSemanticCapture} from "./semantic-typed-capture";
import {isGlobalSemanticReviewCandidate,isTypedInstructionReviewCandidate} from "./semantic-capture-plan";

type Partition="development"|"holdout";
type TypedGold={id:string;group:string;partition:Partition;original:OriginalTurn;expected:readonly TypedSemanticProposition[]};
const obj=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
function rows(raw:string,allowEmpty=false):unknown[]{
  if(Buffer.byteLength(raw)>8_000_000)throw Error("benchmark_file_too_large");
  const result=raw.split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line) as unknown);
  if((!allowEmpty&&!result.length)||result.length>1000)throw Error("invalid_benchmark_count");
  return result;
}
const withoutKind=({kind:_kind,...p}:TypedSemanticProposition)=>p;
const jsonl=(items:readonly unknown[])=>items.map(item=>JSON.stringify(item)+"\n").join("");
const useful=(p:TypedSemanticProposition)=>p.disposition==="durable"&&p.endorsement==="direct_user"&&p.duration==="standing"&&(p.scope==="project"||p.scope==="global");
const exact=(p:TypedSemanticProposition,g:TypedSemanticProposition)=>p.start===g.start&&p.end===g.end;
const labels=(p:TypedSemanticProposition,g:TypedSemanticProposition)=>p.kind===g.kind&&p.disposition===g.disposition&&p.endorsement===g.endorsement&&p.duration===g.duration&&p.scope===g.scope;
const fraction=(numerator:number,denominator:number)=>({numerator,denominator,value:denominator?numerator/denominator:null});

/** Separately labelled typed gold. Keep the original four-label scorer and
 * source/group partition fences intact. Never infer kind from old gold.
 * The new quote protocol requires exact unique quote grounding even in gold.
 */
export function parseTypedSemanticBenchmark(raw:string):TypedGold[]{
  const entries=rows(raw);
  const baseRaw=jsonl(entries.map(value=>{
    if(!obj(value)||!Array.isArray(value.expected))throw Error("invalid_typed_gold");
    const expected=value.expected.map(p=>{
      if(!obj(p)||!SEMANTIC_KINDS.some(k=>k===p.kind))throw Error("invalid_typed_gold_kind");
      const {kind:_kind,...base}=p;return base;
    });
    return {...value,expected};
  }));
  const base=parseSemanticBenchmark(baseRaw);
  return base.map((row,i)=>{
    const req=semanticRequest(row.original,"quotes-typed-v1");
    const source=entries[i] as Record<string,unknown>;
    const checked=inspectTypedSemanticProposal(req,{version:1,sourceHash:req.source.hash,
      outcome:row.expected.length?"proposed":"abstain",propositions:source.expected},"normalized");
    if(checked.review.status==="proposal_only")return {...row,expected:checked.review.result.propositions};
    if(!row.expected.length&&checked.diagnostic==="model_abstained")return {...row,expected:[]};
    throw Error("invalid_typed_gold_spans");
  });
}

/** Separate strict kind and joint label measurements. The projected legacy
 * score deliberately retains historical route definitions; typed routes below
 * are advisory candidate routes, never governed apply/automatic eligibility. */
export function scoreTypedSemanticBenchmark(goldRaw:string,predictionRaw:string,partition:Partition){
  if(partition!=="development"&&partition!=="holdout")throw Error("invalid_partition");
  const all=parseTypedSemanticBenchmark(goldRaw),selected=all.filter(r=>r.partition===partition);
  if(!selected.length)throw Error("empty_benchmark_partition");
  const ids=new Set(selected.map(r=>r.id)),predictions=new Map<string,unknown>();
  for(const row of rows(predictionRaw,true)){
    if(!obj(row)||typeof row.id!=="string"||!ids.has(row.id)||predictions.has(row.id)||!Object.hasOwn(row,"response"))
      throw Error("invalid_typed_prediction");
    predictions.set(row.id,row.response);
  }
  const projected:unknown[]=[];
  const counts={cases:selected.length,exactSpans:0,kindCorrect:0,jointCorrect:0,expectedUseful:0,predictedUseful:0,correctUseful:0,
    missedUseful:0,unsupportedUseful:0,unsupportedInstructionKinds:0,nonInstructionAsInstruction:0,
    expectedFactRoutes:0,predictedFactRoutes:0,correctFactRoutes:0,unsupportedFactRoutes:0,
    expectedInstructionRoutes:0,predictedInstructionRoutes:0,correctInstructionRoutes:0,unsupportedInstructionRoutes:0};
  const confusion:Record<string,number>={};
  for(const row of selected){
    const req=semanticRequest(row.original,"quotes-typed-v1");
    const checked=predictions.has(row.id)?inspectTypedSemanticProposal(req,predictions.get(row.id),"normalized"):undefined;
    const actual=checked?.review.status==="proposal_only"?checked.review.result.propositions:[];
    if(checked)projected.push({id:row.id,response:checked.review.status==="proposal_only"
      ?{...checked.review.result,propositions:actual.map(withoutKind)}
      :checked.diagnostic==="model_abstained"?{version:1,sourceHash:req.source.hash,outcome:"abstain",propositions:[]}:{}});
    counts.expectedUseful+=row.expected.filter(useful).length;
    for(const p of actual){
      const g=row.expected.find(g=>exact(p,g));
      if(g){
        counts.exactSpans++;
        const key=g.kind+":"+p.kind;confusion[key]=(confusion[key]??0)+1;
        if(g.kind===p.kind)counts.kindCorrect++;
        if(labels(p,g))counts.jointCorrect++;
      }
      if(p.kind==="instruction"&&g?.kind!=="instruction"){
        counts.unsupportedInstructionKinds++;
        if(g)counts.nonInstructionAsInstruction++;
      }
      if(useful(p)){
        counts.predictedUseful++;
        if(g&&useful(g)&&labels(p,g))counts.correctUseful++;
        else counts.unsupportedUseful++;
      }
    }
    const goldReview:TypedSemanticReview=row.expected.length?{status:"proposal_only",canApply:false,
      result:{version:1,sourceHash:req.source.hash,outcome:"proposed",propositions:row.expected}}:
      {status:"abstain",canApply:false,reason:"empty_gold"};
    const goldPlan=planTypedSemanticCapture(row.original,goldReview,"benchmark-project");
    const actualPlan=planTypedSemanticCapture(row.original,checked?.review??{status:"abstain",canApply:false,reason:"missing"}, "benchmark-project");
    const facts=(plan:typeof goldPlan)=>plan.entries.filter(e=>e.reason==="fact_requires_review"&&e.proposedMemoryKind==="fact");
    const instructions=(plan:typeof goldPlan)=>plan.entries.filter(e=>isTypedInstructionReviewCandidate(plan,e)||isGlobalSemanticReviewCandidate(plan,e));
    const gf=facts(goldPlan),af=facts(actualPlan),gi=instructions(goldPlan),ai=instructions(actualPlan);
    counts.expectedFactRoutes+=gf.length;counts.predictedFactRoutes+=af.length;
    counts.expectedInstructionRoutes+=gi.length;counts.predictedInstructionRoutes+=ai.length;
    for(const p of af){if(gf.some(g=>g.start===p.start&&g.end===p.end))counts.correctFactRoutes++;else counts.unsupportedFactRoutes++;}
    for(const p of ai){if(gi.some(g=>g.start===p.start&&g.end===p.end&&g.projectId===p.projectId))counts.correctInstructionRoutes++;else counts.unsupportedInstructionRoutes++;}
  }
  counts.missedUseful=counts.expectedUseful-counts.correctUseful;
  const legacyProjection=scoreSemanticBenchmark(jsonl(all.map(row=>({...row,expected:row.expected.map(withoutKind)}))),jsonl(projected),partition);
  return {protocol:"propositions-typed-quote-v1",legacyProjection,counts,kindConfusion:confusion,
    kindAccuracy:fraction(counts.kindCorrect,counts.exactSpans),jointAccuracy:fraction(counts.jointCorrect,counts.exactSpans),
    usefulPrecision:fraction(counts.correctUseful,counts.predictedUseful),usefulRecall:fraction(counts.correctUseful,counts.expectedUseful)};
}
