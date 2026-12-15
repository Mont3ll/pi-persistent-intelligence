import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config";
import { ensureMemoryDirs } from "../../src/paths";
import { resolveProjectIdentity } from "../../src/profile";
import { semanticRequest, validateSemanticProposal, type OriginalTurn, type SemanticProposition } from "../../src/semantic-assessment";
import { planSemanticCapture } from "../../src/semantic-capture-plan";
import { planSemanticFactReview } from "../../src/semantic-fact-review";
import { materializeSemanticCaptureCandidates } from "../../src/semantic-capture-materialize";
import { listCandidates, replaceCandidates } from "../../src/inbox";
import { readEvidenceRecords } from "../../src/evidence";
import { readCanonicalGeneration } from "../../src/governance-generation";
import { loadActiveRecords } from "../../src/store";
import { curateInbox } from "../../src/curator";
import { applyPatch } from "../../src/patch";
import { verifyCandidateTranscriptSource } from "../../src/transcript-proof";
import { semanticAutoCurrentStateAllowsNewAdd } from "../../src/semantic-auto-current-state";
import { extractHardRules } from "../../src/rules";
import { hasDirectiveAuthority } from "../../src/policy-authority";
import { isAutoApplyEligibleCandidate } from "../../src/trust";
import { buildRetrievalContext } from "../../src/retriever";
import type { MemoryPatch, MemoryRecord } from "../../src/types";

const now="2026-12-15T12:00:00.000Z";
const fact="The sensor reports in pascals.";
function setup(text=fact) {
 const tmp=mkdtempSync(join(tmpdir(),"pi-typed-fact-")),root=join(tmp,"store"),project=join(tmp,"project"),sessions=join(tmp,"sessions");
 mkdirSync(project);mkdirSync(sessions);
 const projectId=resolveProjectIdentity(project).project_id;
 const paths=ensureMemoryDirs(root);
 writeFileSync(paths.config,JSON.stringify({...defaultConfig,curator:{...defaultConfig.curator,semanticAuto:"guarded-project"}}));
 const original:OriginalTurn={sessionId:"fact-session",turnId:"fact-turn",text};
 const sessionFile=join(sessions,"session.jsonl");
 writeFileSync(sessionFile,[JSON.stringify({type:"session",id:original.sessionId,cwd:project}),
 JSON.stringify({type:"message",id:original.turnId,message:{role:"user",content:[{type:"text",text}]}}),""].join("\n"));
 const p:SemanticProposition={start:text.indexOf(fact),end:text.indexOf(fact)+fact.length,quote:fact,
 disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"};
 const review=(ps=[p])=>validateSemanticProposal(semanticRequest(original),{version:1,sourceHash:semanticRequest(original).source.hash,outcome:"proposed",propositions:ps});
 const typed=()=>planSemanticFactReview(original,review(),projectId,[{start:p.start,end:p.end,quote:p.quote,kind:"fact"}]);
 const legacy=()=>planSemanticCapture(original,review(),projectId);
 const trustedTranscriptOptions={trustedSessionDirs:[sessions]};
 const run=(plan=typed())=>materializeSemanticCaptureCandidates(root,original,plan,projectId,now);
 const proposal=()=>curateInbox(root,{now,mode:"supervised",trustedTranscriptOptions});
 return {root,project,original,projectId,p,typed,legacy,review,run,proposal,trustedTranscriptOptions,close:()=>rmSync(tmp,{recursive:true,force:true})};
}
describe("R4 explicitly classified factual review",()=>{
 test("source-proven factual candidate, supervised retention and later recall without directive authority",async()=>{
  const f=setup();try{
   expect(f.typed().entries[0]?.reason).toBe("fact_requires_review");
   expect(f.run().created).toBe(1);
   const c=listCandidates(f.root)[0]!,e=readEvidenceRecords(f.root)[0]!;
   expect(c.memory_kind).toBe("fact");expect(c.ruleType).toBeUndefined();
   expect(c.capture_intent).toBeUndefined();expect(c.source.type).toBe("direct_user_assertion");
   expect(e.trust_class).toBe("direct_user_assertion");expect(c.promotion_eligibility).toBe("review_only");
   expect(verifyCandidateTranscriptSource(c,e,f.trustedTranscriptOptions).verified).toBe(true);
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,c)).toBe(false);
   expect(isAutoApplyEligibleCandidate({...c,promotion_eligibility:"auto_candidate"})).toBe(false);
   expect(f.run().already_present).toBe(1);expect(readEvidenceRecords(f.root)).toEqual([e]);
   expect(f.run(f.legacy()).created).toBe(0);
   expect(curateInbox(f.root,{now,mode:"auto",trustedTranscriptOptions:f.trustedTranscriptOptions}).ops).toHaveLength(0);
   const patch=f.proposal(),op=patch.ops[0]!;
   expect(op.default_selected).toBe(false);expect(op.record?.authority_plane).toBe("belief");
   expect(applyPatch(f.root,patch,{now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions}).applied_ops).toEqual([op.op_id]);
   const record=loadActiveRecords(f.root)[0]!;
   expect(record.memory_kind).toBe("fact");expect(record.statement).toBe(fact);
   expect(record.ruleType).toBeUndefined();expect(record.authority_plane).toBe("belief");
   expect(readCanonicalGeneration(f.root)).toBe(1);
   const recalled=await buildRetrievalContext(f.root,{cwd:f.project,today:"2026-12-16",threadId:"later-session",prompt:"What pressure unit does the sensor use?",useQmd:false});
   expect(recalled.selectedMemory.some(r=>r.id===record.id)).toBe(true);
   expect(recalled.markdown).toContain("[fact; context only]");
   const forged:MemoryRecord={...record,memory_kind:"instruction",ruleType:"convention",authority_plane:"policy",
    confidence:1,policy_ratification:{method:"manual_review",ratified_at:now,evidence_refs:[e.id]}};
   for(const mode of ["compatibility","strict"] as const){
    expect(hasDirectiveAuthority(forged,mode)).toBe(false);expect(extractHardRules([forged],mode)).toHaveLength(0);
   }
   const upgrade:MemoryPatch={...patch,patch_id:patch.patch_id+"_upgrade",generated_by:"manual",mode:"supervised",ops:[
    {op_id:"upgrade",op:"update",target_id:record.id,updates:{memory_kind:"instruction",ruleType:"convention",authority_plane:"policy"},risk:"low",default_selected:true}
   ],status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[]};
   expect(applyPatch(f.root,upgrade,{now,selectedOpIds:["upgrade"]}).applied_ops).toHaveLength(0);
   expect(readCanonicalGeneration(f.root)).toBe(1);
  }finally{f.close();}
 });
 test("old instruction evidence cannot be relabeled through fact replay",()=>{
  const f=setup();try{
   expect(f.run(f.legacy()).created).toBe(1);const rows=readEvidenceRecords(f.root),cs=listCandidates(f.root);
   expect(f.run().created).toBe(0);expect(readEvidenceRecords(f.root)).toEqual(rows);expect(listCandidates(f.root)).toEqual(cs);
  }finally{f.close();}
 });
 test("interrupted factual evidence cannot be downgraded by old materializer",()=>{
  const f=setup();try{
   expect(f.run().created).toBe(1);const rows=readEvidenceRecords(f.root);
   replaceCandidates(f.root,[]);
   expect(f.run(f.legacy()).created).toBe(0);
   expect(f.run().created).toBe(1);expect(readEvidenceRecords(f.root)).toEqual(rows);
   expect(listCandidates(f.root)[0]?.memory_kind).toBe("fact");
  }finally{f.close();}
 });
 test("mixed original preserves exact Unicode span and does not capture bounded sibling",()=>{
  const sibling="For this reading, round to two decimals.";
  const f=setup("🧪 "+fact+" "+sibling);try{
   const start=f.original.text.indexOf(sibling);
   const other:SemanticProposition={start,end:start+sibling.length,quote:sibling,disposition:"temporary",endorsement:"direct_user",duration:"bounded",scope:"session"};
   const plan=planSemanticFactReview(f.original,f.review([f.p,other]),f.projectId,[{start:f.p.start,end:f.p.end,quote:f.p.quote,kind:"fact"}]);
   expect(f.run(plan).created).toBe(1);
   const c=listCandidates(f.root)[0]!,e=readEvidenceRecords(f.root)[0]!;
   expect(c.text).toBe(fact);expect(verifyCandidateTranscriptSource(c,e,f.trustedTranscriptOptions).verified).toBe(true);
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,c)).toBe(false);
  }finally{f.close();}
 });
 for(const labels of [{endorsement:"reported"},{duration:"bounded"},{scope:"global"},{scope:"unknown"},{disposition:"uncertain"}] as Partial<SemanticProposition>[]){
  test("ineligible fact label remains held "+JSON.stringify(labels),()=>{
   const f=setup();try{
    const p={...f.p,...labels};
    const plan=planSemanticFactReview(f.original,f.review([p]),f.projectId,[{start:p.start,end:p.end,quote:p.quote,kind:"fact"}]);
    expect(plan.outcome).toBe("abstain");expect(f.run(plan).created).toBe(0);expect(readEvidenceRecords(f.root)).toHaveLength(0);
   }finally{f.close();}
  });
 }
 for(const mutation of ["auto","record-kind","record-authority","candidate-kind","missing-candidate"]){
  test("governed fact cannot be laundered: "+mutation,()=>{
   const f=setup();try{
    f.run();const original=f.proposal(),op=original.ops[0]!;
    let patch:MemoryPatch={...original,patch_id:original.patch_id+"_negative",ops:[{...op,record:{...op.record!}}]};
    const edited=patch.ops[0]!;
    if(mutation==="auto"){patch={...patch,mode:"auto"};edited.default_selected=true;}
    if(mutation==="record-kind"){edited.record!.memory_kind="instruction";edited.record!.ruleType="convention";}
    if(mutation==="record-authority"){edited.record!.authority_plane="policy";}
    if(mutation==="candidate-kind")replaceCandidates(f.root,listCandidates(f.root).map(c=>({...c,memory_kind:"instruction",ruleType:"convention"})));
    if(mutation==="missing-candidate"){patch={...patch,generated_by:"manual"};delete edited.candidate_id;}
    expect(applyPatch(f.root,patch,{now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions}).applied_ops).toHaveLength(0);
    expect(readCanonicalGeneration(f.root)).toBe(0);expect(loadActiveRecords(f.root)).toHaveLength(0);
   }finally{f.close();}
  });
 }
});
