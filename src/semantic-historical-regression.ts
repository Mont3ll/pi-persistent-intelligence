import {semanticRequest} from "./semantic-assessment";
import {parseTypedSemanticBenchmark,scoreTypedSemanticBenchmark} from "./semantic-typed-benchmark";
import {prepareCanonicalBenchmark,scoreCanonicalBenchmark} from "./semantic-canonical-benchmark";
import {prepareReplay} from "./semantic-replay";
import {sha256} from "./semantic-projection";
import {inspectCampaignEvidence,type CampaignConfig} from "./semantic-campaign";

type Kind="typed"|"canonical";
type Cases=Parameters<typeof prepareReplay>[1];
type Entry={originalId:string;fixture:Cases[number]};
const encode=(x:unknown)=>JSON.stringify(x);

function typedEntries(raw:string):Entry[]{
  return parseTypedSemanticBenchmark(raw).filter(row=>row.partition==="development").map((row,i)=>{
    const id="case-"+(i+1);
    const turn={sessionId:"benchmark-session",turnId:id,text:row.original.text};
    const req=semanticRequest(turn,"quotes-typed-v1");
    const propositions=row.expected.map(({start,end,...p})=>{
      if(turn.text.slice(start,end)!==p.quote)throw Error("historical_span");
      return p;
    });
    const gold=encode({version:1,sourceHash:req.source.hash,
      outcome:propositions.length?"proposed":"abstain",propositions});
    return {originalId:row.id,fixture:{id,kind:"typed",turn,gold}};
  });
}

function canonicalEntries(raw:string):Entry[]{
  const prepared=prepareCanonicalBenchmark(raw,"holdout");
  const refs=new Map<string,string[]>();
  for(const line of raw.split(/\r?\n/).filter(l=>l.trim())){
    const row=JSON.parse(line);
    if(row.partition==="holdout")refs.set(row.id,row.expected);
  }
  return prepared.map(({id,request},i)=>{
    const labels=refs.get(id);
    if(!labels||labels.length!==request.rules.length)throw Error("historical_reference");
    const {candidate,rules,contextHash}=request;
    const gold=encode({version:1,contextHash,relations:rules.map(({ref},j)=>({ref,relation:labels[j]}))});
    return {originalId:id,fixture:{id:"case-"+(i+1),kind:"canonical",candidate,rules,gold}};
  });
}

// Exposed historical material only. The old holdout is regression data here.
export function prepareHistoricalRegression(kind:Kind,raw:string,expectedHash:string){
  if((kind!=="typed"&&kind!=="canonical")||sha256(raw)!==expectedHash)
    throw Error("historical_identity");
  const entries=kind==="typed"?typedEntries(raw):canonicalEntries(raw);
  if(!entries.length||entries.length>500)throw Error("historical_population");
  const cases=entries.map(e=>e.fixture);
  const run=prepareReplay("regression",cases);
  const mapping=entries.map(({originalId,fixture},i)=>({originalId,id:fixture.id,
    goldHash:run.manifest[i].goldHash}));
  const reference={version:1,kind,corpusHash:expectedHash,plan:run.plan,mapping,
    partition:kind==="typed"?"development":"holdout",purpose:"exposed-regression"};
  return {cases,reference,scoringManifest:sha256(encode(reference))};
}

export function inspectHistoricalRegression(kind:Kind,raw:string,expectedHash:string,c:CampaignConfig){
  const {cases,reference,scoringManifest}=prepareHistoricalRegression(kind,raw,expectedHash);
  if(c.scoringManifest!==scoringManifest)throw Error("historical_scoring_manifest");
  const {summary,predictions}=inspectCampaignEvidence(cases,c);
  const ids=new Map(reference.mapping.map(m=>[m.id,m.originalId]));
  const lines={baseline:"",challenge:""};
  for(const {ordinal,response} of predictions){
    const item=summary.report.journal[ordinal-1];
    const id=ids.get(item.id);
    if(!id||item.ordinal!==ordinal||item.association!=="matched")throw Error("historical_association");
    lines[item.role]+=encode({id,response})+"\n";
  }
  function score(predictionRaw:string){
    const metrics=kind==="typed"?scoreTypedSemanticBenchmark(raw,predictionRaw,"development"):
      scoreCanonicalBenchmark(raw,predictionRaw,"holdout");
    const route=(correct:number,predicted:number,expected:number)=>({
      precision:predicted?correct/predicted:null,recall:expected?correct/expected:null,
      missed:expected-correct});
    const n=metrics.counts;
    const routes="correctFactRoutes" in n?{
      fact:route(n.correctFactRoutes,n.predictedFactRoutes,n.expectedFactRoutes),
      instruction:route(n.correctInstructionRoutes,n.predictedInstructionRoutes,n.expectedInstructionRoutes)
    }:null;
    return {predictionHash:sha256(predictionRaw),metrics,routes};
  }
  return {reference,scoringManifest,summary,baseline:score(lines.baseline),
    challenge:score(lines.challenge),canApply:false as const};
}
