import {test,expect} from "bun:test";
import {mkdtempSync,realpathSync,rmSync,writeFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {typedComparison,canonicalComparison} from "../../src/semantic-comparison";
import {campaignManifest,executeCampaign,inspectCampaign,type CampaignConfig} from "../../src/semantic-campaign";
const turn={sessionId:"benchmark-session",turnId:"case-1",text:"The kiln uses steam."};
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

function fixture(check:(c:CampaignConfig,auth:string)=>void){
  const registry=realpathSync(mkdtempSync(join(tmpdir(),"campaign-")));
  try{
    const preload=join(registry,"fail.ts"),auth=join(registry,"fake");
    writeFileSync(preload,"process.exit(7)");
    writeFileSync(auth,"{}");
    check({registry,transport:{mode:"synthetic",preload},sourceCommit:"a".repeat(40),
      dependencyManifest:"b".repeat(64),scoringManifest:"c".repeat(64),
      maxAttempts:4,maxFrameBytes:128000,maxTotalFrameBytes:250000,maxInputBytes:200000,
      maxOutputBytes:16000,maxTotalOutputBytes:64000,timeoutMs:5000},auth);
  }finally{rmSync(registry,{recursive:true,force:true});}
}
function permit(c:CampaignConfig){
  return {identity:campaignManifest(cases,c).identity,mode:"synthetic",reviewedSynthetic:true,
    includedOnly:true,expiresAt:Date.now()+60000,allowanceConfirmed:true} as const;
}
test("binds both arms, mode and declared dependencies",()=>fixture(c=>{
  const {identity,manifest}=campaignManifest(cases,c);
  expect(manifest.arms.length).toBe(4);
  expect(manifest.arms[0].payloadHash).toBe(manifest.arms[1].payloadHash);
  expect(manifest.arms[0].systemHash).not.toBe(manifest.arms[1].systemHash);
  expect(campaignManifest(cases,{...c,transport:{mode:"subscription"}}).identity).not.toBe(identity);
  expect(campaignManifest(cases,{...c,dependencyManifest:"d".repeat(64)}).identity).not.toBe(identity);
}));
test("rejects incomplete resource budgets",()=>fixture(c=>{
  for(const change of [{maxAttempts:3},{maxTotalOutputBytes:63999},{maxInputBytes:10},
    {maxFrameBytes:10},{maxTotalFrameBytes:10},{timeoutMs:0}]){
    expect(()=>campaignManifest(cases,{...c,...change})).toThrow();
  }
}));
test("approval refusal precedes reservation",()=>fixture((c,auth)=>{
  const a=permit(c);
  for(const change of [{identity:""},{expiresAt:0},{mode:"subscription" as const}]){
    expect(()=>executeCampaign(cases,c,{...a,...change},auth)).toThrow("campaign_approval");
  }
  expect(existsSync(join(c.registry,"synthetic-"+campaignManifest(cases,c).manifest.plan))).toBe(false);
}));
test("failure consumes one attempt and cannot be replayed",()=>fixture((c,auth)=>{
  const a=permit(c);
  const result=executeCampaign(cases,c,a,auth);
  expect(result.reserved).toBe(1);
  expect(result.attempts[0].state).toBe("failed");
  expect(result.complete).toBe(false);
  expect(result.sealed).toBe(true);
  expect(result.report.journal.length).toBe(4);
  expect(inspectCampaign(cases,c)).toEqual(result);
  expect(()=>executeCampaign(cases,c,a,auth)).toThrow();
  const dir=join(c.registry,"synthetic-"+campaignManifest(cases,c).manifest.plan);
  rmSync(join(dir,"tail"));
  rmSync(join(dir,"1.end"));
  expect(inspectCampaign(cases,c).attempts[0].state).toBe("unresolved");
  writeFileSync(join(dir,"1.start"),"{}");
  expect(()=>inspectCampaign(cases,c)).toThrow("campaign_start");
}));
