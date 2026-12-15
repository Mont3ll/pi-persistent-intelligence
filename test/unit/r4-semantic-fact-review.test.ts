import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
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
import { loadActiveRecords, loadAllRecords, slugifyProject, unsafeUpdateMemoryRecord, unsafeAddMemoryRecord, redactMemoryRecordForPrivacyPurge, PATCH_APPLY_CONTEXT } from "../../src/store";
import { isTombstonedRecord, readDeletionTombstones, appendDeletionTombstone, createDeletionTombstone } from "../../src/tombstones";
import { renderMemoryMarkdown, renderMemoryToDisk } from "../../src/render";
import { promoteSemanticTurnAutomatically } from "../../src/semantic-auto-promote";
import { curateInbox } from "../../src/curator";
import { applyPatch } from "../../src/patch";
import { recoverGovernanceTransactions } from "../../src/governance-recovery";
import { appendJsonl } from "../../src/jsonl";
import { verifyCandidateTranscriptSource } from "../../src/transcript-proof";
import { semanticAutoCurrentStateAllowsNewAdd } from "../../src/semantic-auto-current-state";
import { extractHardRules } from "../../src/rules";
import { hasDirectiveAuthority, hasValidPolicyRatification } from "../../src/policy-authority";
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
    expect(hasValidPolicyRatification(forged)).toBe(false);
    expect(renderMemoryMarkdown([forged])).toContain("Fact (context only; not directive policy)");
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

describe("R4 factual privacy and lifecycle correction",()=>{
 const syntheticCredential = ["sk","test","FixtureOnly"+"0123456789".repeat(3)].join("_");
 test("full-turn credential hold before semantic dispatch and either materializer",async()=>{
  const f=setup(fact+" The password is "+syntheticCredential+".");try{
   let calls=0;
   const result=await promoteSemanticTurnAutomatically({root:f.root,original:f.original,projectId:f.projectId,now,
    trustedTranscriptOptions:f.trustedTranscriptOptions,adapter:{assess:async req=>{
     calls++;return {version:1,sourceHash:req.source.hash,outcome:"proposed",propositions:[f.p]};
    }}});
   expect(calls).toBe(0);expect(result.applied_ops).toBe(0);
   expect(f.run().rejected).toBe(1);expect(f.run(f.legacy()).rejected).toBe(1);
   const p:SemanticProposition={...f.p,start:0,end:f.original.text.length,quote:f.original.text};
   const plan=planSemanticFactReview(f.original,f.review([p]),f.projectId,[{start:p.start,end:p.end,quote:p.quote,kind:"fact"}]);
   expect(plan.entries).toHaveLength(1);expect(f.run(plan).rejected).toBe(1);
   expect(listCandidates(f.root)).toHaveLength(0);expect(readEvidenceRecords(f.root)).toHaveLength(0);
   expect(loadActiveRecords(f.root)).toHaveLength(0);expect(readCanonicalGeneration(f.root)).toBe(0);
  }finally{f.close();}
 });
 test("credential-policy prose still accrues and can be proven",()=>{
  const f=setup(fact+" Store passwords in the approved secret manager.");try{
   expect(f.run().created).toBe(1);
   expect(verifyCandidateTranscriptSource(listCandidates(f.root)[0]!,readEvidenceRecords(f.root)[0]!,f.trustedTranscriptOptions).verified).toBe(true);
  }finally{f.close();}
 });
 for(const deletion_mode of ["audit_preserving","privacy_purge"] as const){
  test("real deletion preserves tombstone and prevents typed/untyped replay: "+deletion_mode,async()=>{
   const f=setup();try{
    f.run();const patch=f.proposal(),op=patch.ops[0]!;
    const opts={now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions};
    expect(applyPatch(f.root,patch,opts).applied_ops).toEqual([op.op_id]);
    const record=loadActiveRecords(f.root)[0]!,paths=ensureMemoryDirs(f.root);
    const projection=join(paths.rendered.projects,slugifyProject(f.projectId)+".md");
    expect(readFileSync(projection,"utf8")).toContain(fact);
    const deletion:MemoryPatch={...patch,patch_id:patch.patch_id+"_"+deletion_mode,generated_by:"manual",mode:"supervised",
     ops:[{op_id:"remove",op:"delete",target_id:record.id,deletion_mode,deletion_reason:"user_requested",risk:"high",default_selected:false}],
     status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[]};
    expect(applyPatch(f.root,deletion,{now,selectedOpIds:["remove"]}).applied_ops).toEqual(["remove"]);
    expect(isTombstonedRecord(f.root,record.id)).toBe(true);
    expect(readCanonicalGeneration(f.root)).toBe(2);
    expect(f.run().created).toBe(0);expect(f.run(f.legacy()).created).toBe(0);
    expect(loadActiveRecords(f.root)).toHaveLength(0);
    if(deletion_mode==="privacy_purge"){
     expect(readEvidenceRecords(f.root)[0]?.redaction_status).toBe("deleted");
     expect(JSON.stringify(listCandidates(f.root))).not.toContain(fact);
     expect(JSON.stringify(readEvidenceRecords(f.root))).not.toContain(fact);
     expect(JSON.stringify(applyPatch(f.root,patch,opts))).not.toContain(fact);
     expect(existsSync(projection)).toBe(false);
    }else if(existsSync(projection))expect(readFileSync(projection,"utf8")).not.toContain(fact);
    expect(readFileSync(paths.rendered.memory,"utf8")).not.toContain(fact);
    const recall=await buildRetrievalContext(f.root,{cwd:f.project,prompt:"What pressure unit does the sensor report?",today:"2026-12-16",useQmd:false});
    expect(recall.markdown).not.toContain(fact);expect(readCanonicalGeneration(f.root)).toBe(2);
   }finally{f.close();}
  });
 }
 test("fact-targeted supersession and directive exceptions remain held",()=>{
  const f=setup();try{
   f.run();const patch=f.proposal(),op=patch.ops[0]!;
   applyPatch(f.root,patch,{now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions});
   const record=loadActiveRecords(f.root)[0]!;
   const replacement:MemoryRecord={...record,id:"mem_replacement",tags:["convention"],evidence:[],memory_kind:"instruction",ruleType:"convention",authority_plane:"policy"};
   const changes:MemoryPatch={...patch,patch_id:patch.patch_id+"_lifecycle",generated_by:"manual",mode:"supervised",
    ops:[{op_id:"replace",op:"supersede",target_id:record.id,to_record:replacement,risk:"high",default_selected:false},
     {op_id:"exception",op:"add_exception",target_id:record.id,updates:{known_exceptions:["Synthetic exception"]},risk:"high",default_selected:false}],
    status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[]};
   expect(applyPatch(f.root,changes,{now,selectedOpIds:["replace","exception"]}).applied_ops).toHaveLength(0);
   expect(loadActiveRecords(f.root)).toEqual([record]);expect(readCanonicalGeneration(f.root)).toBe(1);
  }finally{f.close();}
 });
});

test("audit deletion then privacy escalation actually redacts typed fact and historical receipt", async()=>{
 const f=setup();try{
  f.run();const proposal=f.proposal(),op=proposal.ops[0]!;
  const opts={now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions};
  expect(applyPatch(f.root,proposal,opts).applied_ops).toEqual([op.op_id]);
  const record=loadActiveRecords(f.root)[0]!;
  const deletion=(mode:"audit_preserving"|"privacy_purge"):MemoryPatch=>({
   ...proposal,patch_id:proposal.patch_id+"_"+mode,generated_by:"manual",mode:"supervised",
   ops:[{op_id:"remove",op:"delete",target_id:record.id,deletion_mode:mode,deletion_reason:"privacy_sensitive",risk:"high",default_selected:false}],
   status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[],
  });
  const audit=deletion("audit_preserving"),purge=deletion("privacy_purge");
  expect(applyPatch(f.root,audit,{now,selectedOpIds:["remove"]}).applied_ops).toEqual(["remove"]);
  expect(loadAllRecords(f.root)[0]?.statement).toBe(fact);
  expect(readEvidenceRecords(f.root)[0]?.redaction_status).toBe("none");
  const originalTomb=readDeletionTombstones(f.root)[0]!;
  expect(originalTomb.deletion_mode).toBe("audit_preserving");
  expect(readCanonicalGeneration(f.root)).toBe(2);
  expect(unsafeUpdateMemoryRecord(f.root,record.id,row=>({...row,status:"active"}))).toBe(false);
  const receipt=applyPatch(f.root,purge,{now:"2026-12-15T13:00:00.000Z",selectedOpIds:["remove"]});
  expect(receipt.applied_ops).toEqual(["remove"]);
  expect(readCanonicalGeneration(f.root)).toBe(3);
  expect(loadAllRecords(f.root)[0]).toMatchObject({status:"deleted",statement:"[deleted]",tags:[]});
  expect(readEvidenceRecords(f.root)[0]).toMatchObject({source_summary:"[deleted]",redaction_status:"deleted"});
  expect(JSON.stringify(listCandidates(f.root))).not.toContain(fact);
  const tombs=readDeletionTombstones(f.root);
  expect(tombs).toHaveLength(1);
  expect(tombs[0]).toMatchObject({id:originalTomb.id,deletion_mode:"privacy_purge",privacy_purged_at:"2026-12-15T13:00:00.000Z"});
  expect(loadAllRecords(f.root)[0]?.evidence[0]?.ref).toBe(originalTomb.id);
  expect(JSON.stringify(applyPatch(f.root,proposal,opts))).not.toContain(fact);
  expect(f.run().created).toBe(0);expect(f.run(f.legacy()).created).toBe(0);
  expect(loadActiveRecords(f.root)).toHaveLength(0);
  expect(readCanonicalGeneration(f.root)).toBe(3);
  const recall=await buildRetrievalContext(f.root,{cwd:f.project,prompt:"What pressure unit does the sensor report?",today:"2026-12-16",useQmd:false});
  expect(recall.markdown).not.toContain(fact);
 }finally{f.close();}
});

describe("target-scoped privacy projections and audit-deleted typed recovery",()=>{
 for(const stage of ["staged","intent_written","canonical_published","generation_published","projections_derived","complete"] as const){
  test("typed audit-to-purge projection recovery at "+stage,async()=>{
   const f=setup();try{
    f.run();const proposal=f.proposal(),op=proposal.ops[0]!;
    const opts={now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions};
    expect(applyPatch(f.root,proposal,opts).applied_ops).toEqual([op.op_id]);
    const record=loadActiveRecords(f.root)[0]!,paths=ensureMemoryDirs(f.root);
    const unrelated:MemoryRecord={...record,id:"mem_unrelated_projection",scope:{type:"project",project:"unrelated-active"},
      statement:"The unrelated library uses a different unit.",evidence:[],tags:[],memory_kind:"fact"};
    unsafeAddMemoryRecord(f.root,unrelated);renderMemoryToDisk(f.root);
    const target=join(paths.rendered.projects,slugifyProject(f.projectId)+".md");
    const active=join(paths.rendered.projects,"unrelated-active.md");
    const orphan=join(paths.rendered.projects,"unrelated-orphan.md");
    const relatedOrphan=join(paths.rendered.projects,"related-old-view.md");
    const userFile=join(paths.rendered.projects,"user-notes.md");
    const unrelatedBytes=renderMemoryMarkdown([{...unrelated,id:"mem_other_historical",scope:{type:"project",project:"unrelated-orphan"}}],0);
    writeFileSync(orphan,unrelatedBytes);writeFileSync(userFile,"User-owned fixture.");
    // Preserve a stale generated view containing the actual target as well.
    writeFileSync(relatedOrphan,readFileSync(target,"utf8"));
    const deletion=(mode:"audit_preserving"|"privacy_purge"):MemoryPatch=>({
     ...proposal,patch_id:proposal.patch_id+"_"+mode,generated_by:"manual",mode:"supervised",
     ops:[{op_id:"remove",op:"delete",target_id:record.id,deletion_mode:mode,deletion_reason:"privacy_sensitive",risk:"high",default_selected:false}],
     status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[],
    });
    expect(applyPatch(f.root,deletion("audit_preserving"),{now,selectedOpIds:["remove"]}).applied_ops).toEqual(["remove"]);
    const before=readDeletionTombstones(f.root)[0]!;
    expect(readCanonicalGeneration(f.root)).toBe(2);
    expect(loadAllRecords(f.root).find(r=>r.id===record.id)?.statement).toBe(fact);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(orphan,"utf8")).toBe(unrelatedBytes);
    expect(existsSync(relatedOrphan)).toBe(true);
    const later="2026-12-15T13:00:00.000Z",purge=deletion("privacy_purge");
    expect(()=>applyPatch(f.root,purge,{now:later,selectedOpIds:["remove"],faultAfterStage:stage})).toThrow();
    if(stage==="staged"){
     expect(readCanonicalGeneration(f.root)).toBe(2);
     expect(readDeletionTombstones(f.root)).toEqual([before]);
     expect(loadAllRecords(f.root).find(r=>r.id===record.id)?.statement).toBe(fact);
     expect(readEvidenceRecords(f.root)[0]?.redaction_status).toBe("none");
     expect(existsSync(target)).toBe(true);expect(existsSync(relatedOrphan)).toBe(true);
     expect(applyPatch(f.root,purge,{now:later,selectedOpIds:["remove"]}).applied_ops).toEqual(["remove"]);
    }else{
     const recovery=recoverGovernanceTransactions(f.root,later);
     expect(recovery.blocked).toEqual([]);
     expect(recovery.completed).toHaveLength(stage==="complete"?0:1);
    }
    expect(readCanonicalGeneration(f.root)).toBe(3);
    expect(loadAllRecords(f.root).find(r=>r.id===record.id)).toMatchObject({status:"deleted",statement:"[deleted]"});
    expect(readEvidenceRecords(f.root)[0]).toMatchObject({redaction_status:"deleted",source_summary:"[deleted]"});
    expect(readDeletionTombstones(f.root)).toEqual([expect.objectContaining({
      id:before.id,deleted_at:before.deleted_at,deletion_mode:"privacy_purge",privacy_purged_at:later,
    })]);
    expect(existsSync(target)).toBe(false);expect(existsSync(relatedOrphan)).toBe(false);
    expect(readFileSync(orphan,"utf8")).toBe(unrelatedBytes);
    expect(readFileSync(userFile,"utf8")).toBe("User-owned fixture.");
    expect(readFileSync(active,"utf8")).toContain(unrelated.statement);
    expect(loadActiveRecords(f.root).map(r=>r.id)).toEqual([unrelated.id]);
    expect(JSON.stringify(applyPatch(f.root,proposal,opts))).not.toContain(fact);
    expect(f.run().created).toBe(0);expect(f.run(f.legacy()).created).toBe(0);
    const again=recoverGovernanceTransactions(f.root,later);
    expect(again.blocked).toEqual([]);expect(again.completed).toEqual([]);
    expect(readCanonicalGeneration(f.root)).toBe(3);
    expect(readFileSync(orphan,"utf8")).toBe(unrelatedBytes);
    const recall=await buildRetrievalContext(f.root,{cwd:f.project,prompt:"What pressure unit does the sensor report?",today:"2026-12-16",useQmd:false});
    expect(recall.markdown).not.toContain(fact);
   }finally{f.close();}
  });
 }
 test("dedicated canonical redaction refuses missing context, absent or nonprivacy tombstone and missing target",()=>{
  const f=setup();try{
   f.run();const p=f.proposal(),op=p.ops[0]!;
   expect(applyPatch(f.root,p,{now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions}).applied_ops).toEqual([op.op_id]);
   const record=loadActiveRecords(f.root)[0]!;
   expect(()=>redactMemoryRecordForPrivacyPurge(f.root,record.id)).toThrow();
   expect(redactMemoryRecordForPrivacyPurge(f.root,record.id,PATCH_APPLY_CONTEXT)).toBe(false);
   expect(redactMemoryRecordForPrivacyPurge(f.root,"mem_missing",PATCH_APPLY_CONTEXT)).toBe(false);
   // Synthetic missing-row negative, not a fabricated historical compatibility test.
   appendDeletionTombstone(f.root,createDeletionTombstone({deleted_record_id:"mem_missing",deletion_mode:"privacy_purge",deletion_reason:"privacy_sensitive",now}));
   expect(redactMemoryRecordForPrivacyPurge(f.root,"mem_missing",PATCH_APPLY_CONTEXT)).toBe(false);
   expect(loadAllRecords(f.root)).toEqual([record]);
   const audit:MemoryPatch={...p,patch_id:p.patch_id+"_audit",generated_by:"manual",mode:"supervised",
    ops:[{op_id:"remove",op:"delete",target_id:record.id,deletion_mode:"audit_preserving",risk:"high",default_selected:false}],
    status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[]};
   expect(applyPatch(f.root,audit,{now,selectedOpIds:["remove"]}).applied_ops).toEqual(["remove"]);
   expect(redactMemoryRecordForPrivacyPurge(f.root,record.id,PATCH_APPLY_CONTEXT)).toBe(false);
   expect(loadAllRecords(f.root)[0]?.statement).toBe(fact);expect(readCanonicalGeneration(f.root)).toBe(2);
  }finally{f.close();}
 });
 for(const duplicate of ["canonical","tombstone"] as const){
  test("ambiguous "+duplicate+" identity fails closed before durable purge",()=>{
   const f=setup();try{
    f.run();const p=f.proposal(),op=p.ops[0]!;
    applyPatch(f.root,p,{now,selectedOpIds:[op.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions});
    const record=loadActiveRecords(f.root)[0]!;
    const audit:MemoryPatch={...p,patch_id:p.patch_id+"_audit",generated_by:"manual",mode:"supervised",
     ops:[{op_id:"remove",op:"delete",target_id:record.id,deletion_mode:"audit_preserving",risk:"high",default_selected:false}],
     status:"proposed",applied_at:null,applied_ops:[],skipped_ops:[]};
    expect(applyPatch(f.root,audit,{now,selectedOpIds:["remove"]}).applied_ops).toEqual(["remove"]);
    const paths=ensureMemoryDirs(f.root);
    if(duplicate==="canonical")appendJsonl(paths.memory.L2,loadAllRecords(f.root)[0]!);
    else appendJsonl(paths.memory.tombstones,readDeletionTombstones(f.root)[0]!);
    const before=loadAllRecords(f.root),tombs=readDeletionTombstones(f.root),evidence=readEvidenceRecords(f.root);
    const purge:MemoryPatch={...audit,patch_id:p.patch_id+"_purge",ops:[{...audit.ops[0]!,deletion_mode:"privacy_purge"}]};
    expect(()=>applyPatch(f.root,purge,{now,selectedOpIds:["remove"]})).toThrow();
    expect(loadAllRecords(f.root)).toEqual(before);expect(readDeletionTombstones(f.root)).toEqual(tombs);
    expect(readEvidenceRecords(f.root)).toEqual(evidence);expect(readCanonicalGeneration(f.root)).toBe(2);
   }finally{f.close();}
  });
 }
});
