import {expect,test} from "bun:test";
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {sha256} from "../../src/semantic-projection";
import {prepareHistoricalRegression,inspectHistoricalRegression} from "../../src/semantic-historical-regression";
import {campaignManifest,executeCampaign,type CampaignConfig} from "../../src/semantic-campaign";
import {scoreTypedSemanticBenchmark} from "../../src/semantic-typed-benchmark";

const text="The kiln uses steam.";
const original={sessionId:"old",turnId:"turn",text};
const expected=[{start:0,end:text.length,quote:text,kind:"fact",scope:"project",
  disposition:"durable",duration:"standing",endorsement:"direct_user"}];
const row={id:"original id",group:"one",partition:"development",original,expected};
const raw=JSON.stringify(row);
const prepare=(s:string)=>prepareHistoricalRegression("typed",s,sha256(s));

test("raw identity, source grounding and original ID binding",()=>{
  const p=prepare(raw);
  expect(p.reference.mapping[0].originalId).toBe(row.id);
  expect(p.cases[0].id).toBe("case-1");
  expect(prepare(raw+"\n").scoringManifest).not.toBe(p.scoringManifest);
  expect(()=>prepareHistoricalRegression("typed",raw+" ",sha256(raw))).toThrow();
  expect(()=>prepare(raw.replace(text,"Changed."))).toThrow();
  expect(()=>prepare(raw+"\n"+raw)).toThrow();
});
test("exposed canonical holdout remains regression with ordered refs",()=>{
  const rule={scope:"project",layer:"L2",appliesWhen:[],doesNotApplyWhen:[],exceptions:[]};
  const s=JSON.stringify({id:"old",group:"g",partition:"holdout",candidate:"Keep logs.",
    rules:[{...rule,statement:"Delete logs."},{...rule,statement:"Use paper."}],
    expected:["contradicts","unrelated"]});
  const p=prepareHistoricalRegression("canonical",s,sha256(s));
  expect(p.reference.purpose).toBe("exposed-regression");
  expect(JSON.parse(p.cases[0].gold).relations).toEqual([
    {ref:"r1",relation:"contradicts"},{ref:"r2",relation:"unrelated"}]);
});
test("committed normalized responses score under original IDs in both arms",()=>{
  const registry=realpathSync(mkdtempSync(join(tmpdir(),"historical-")));
  try{
    const {cases,scoringManifest}=prepare(raw);
    const response={version:1,sourceHash:sha256(text),outcome:"proposed",propositions:expected};
    const envelope={response,diagnostic:"accepted",telemetry:{provider:"openai-codex",
      model:"gpt-6.1-terra",api:"openai-codex-responses",thinkingLevel:"low",
      providerThinkingLevel:"low",observedFetches:1,reportedThinkingLevel:"low",
      reportedProviderThinkingLevel:"low",usage:{input:12,output:4,cacheRead:0,cacheWrite:0,totalTokens:16,reasoning:2}}};
    const preload=join(registry,"fixture.ts"),auth=join(registry,"fake");
    writeFileSync(auth,"{}");
    writeFileSync(preload,'import {writeFileSync} from "node:fs";writeFileSync(1,'+
      JSON.stringify(JSON.stringify(envelope))+');process.exit(0);');
    const c:CampaignConfig={registry,transport:{mode:"synthetic",preload},scoringManifest,
      sourceCommit:"a".repeat(40),dependencyManifest:"b".repeat(64),maxAttempts:2,
      maxFrameBytes:128000,maxTotalFrameBytes:256000,maxInputBytes:128000,
      maxOutputBytes:16000,maxTotalOutputBytes:32000,timeoutMs:5000};
    const {identity}=campaignManifest(cases,c);
    executeCampaign(cases,c,{identity,mode:"synthetic",reviewedSynthetic:true,
      includedOnly:true,allowanceConfirmed:true,expiresAt:Date.now()+60000},auth);
    const result=inspectHistoricalRegression("typed",raw,sha256(raw),c);
    const direct=scoreTypedSemanticBenchmark(raw,JSON.stringify({id:row.id,response})+"\n","development");
    expect(result.summary.complete).toBe(true);
    expect(result.baseline.metrics).toEqual(direct);
    expect(result.challenge.metrics).toEqual(direct);
    expect(result.baseline.routes?.fact.recall).toBe(1);
    expect(()=>inspectHistoricalRegression("typed",raw,sha256(raw),{...c,scoringManifest:"c".repeat(64)})).toThrow();
  }finally{rmSync(registry,{recursive:true,force:true});}
});

test("sanitized canonical null retains telemetry and scores invalid in both arms",()=>{
  const registry=realpathSync(mkdtempSync(join(tmpdir(),"historical-")));
  try{
    const corpus=JSON.stringify({id:"canonical-original",group:"g",partition:"holdout",
      candidate:"Keep logs.",rules:[{scope:"project",layer:"L2",appliesWhen:[],doesNotApplyWhen:[],
        exceptions:[],statement:"Delete logs."}],expected:["contradicts"]});
    const {cases,scoringManifest}=prepareHistoricalRegression("canonical",corpus,sha256(corpus));
    const envelope={response:null,telemetry:{provider:"openai-codex",
      model:"gpt-6.1-terra",api:"openai-codex-responses",thinkingLevel:"low",
      providerThinkingLevel:"low",observedFetches:1,reportedThinkingLevel:"low",
      reportedProviderThinkingLevel:"low",usage:{input:12,output:4,cacheRead:0,cacheWrite:0,totalTokens:16,reasoning:2}}};
    const preload=join(registry,"fixture.ts"),auth=join(registry,"fake");
    writeFileSync(auth,"{}");
    writeFileSync(preload,'import {writeFileSync} from "node:fs";writeFileSync(1,'+
      JSON.stringify(JSON.stringify(envelope))+');process.exit(0);');
    const c:CampaignConfig={registry,transport:{mode:"synthetic",preload},scoringManifest,
      sourceCommit:"a".repeat(40),dependencyManifest:"b".repeat(64),maxAttempts:2,
      maxFrameBytes:128000,maxTotalFrameBytes:256000,maxInputBytes:128000,
      maxOutputBytes:16000,maxTotalOutputBytes:32000,timeoutMs:5000};
    const {identity}=campaignManifest(cases,c);
    executeCampaign(cases,c,{identity,mode:"synthetic",reviewedSynthetic:true,
      includedOnly:true,allowanceConfirmed:true,expiresAt:Date.now()+60000},auth);
    const result=inspectHistoricalRegression("canonical",corpus,sha256(corpus),c);
    expect(result.summary.complete).toBe(true);
    expect(result.summary.sealed).toBe(true);
    expect(result.summary.reportedTokens).toBe(32);
    expect(result.summary.attempts.map(a=>a.state)).toEqual(["returned","returned"]);
    for(const arm of [result.baseline,result.challenge]){
      expect(arm.metrics.counts).toMatchObject({invalidResponses:1,missingResponses:0,
        validResponses:0,correctRelations:0,fallbackHolds:1,validCorrectHold:0});
      expect(arm.predictionHash).toBe(sha256(JSON.stringify({id:"canonical-original",response:null})+"\n"));
    }
  }finally{rmSync(registry,{recursive:true,force:true});}
});
