import {describe,expect,test} from "bun:test";
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {semanticRequest,inspectTypedSemanticProposal,inspectQuoteSemanticProposal,validateSemanticProposal,proposeTypedSemanticReview,
 type OriginalTurn,type TypedSemanticProposition,type SemanticKind,type SemanticRequest} from "../../src/semantic-assessment";
import {planTypedSemanticCapture,proposeTypedSemanticCapturePlan} from "../../src/semantic-typed-capture";
import {planSemanticCapture} from "../../src/semantic-capture-plan";
import {materializeSemanticCaptureCandidates} from "../../src/semantic-capture-materialize";
import {parseTypedSemanticBenchmark,scoreTypedSemanticBenchmark} from "../../src/semantic-typed-benchmark";
import {describeSubscriptionPropositionRun,prepareSubscriptionPropositionRun,prepareSemanticBenchmarkRun,runApprovedSubscriptionTypedPropositionRun} from "../../src/semantic-benchmark-run";
import {parseSubscriptionPropositionRequest,SUBSCRIPTION_PROVIDER,SUBSCRIPTION_MODEL,SUBSCRIPTION_API,SUBSCRIPTION_ENDPOINT,subscriptionTelemetry} from "../../src/semantic-subscription";
import {defaultConfig} from "../../src/config";
import {ensureMemoryDirs} from "../../src/paths";
import {resolveProjectIdentity} from "../../src/profile";
import {listCandidates} from "../../src/inbox";
import {readEvidenceRecords} from "../../src/evidence";
import {readCanonicalGeneration} from "../../src/governance-generation";
import {loadActiveRecords} from "../../src/store";
import {curateInbox} from "../../src/curator";
import {applyPatch} from "../../src/patch";
import {verifyCandidateTranscriptSource} from "../../src/transcript-proof";
import {semanticAutoCurrentStateAllowsNewAdd} from "../../src/semantic-auto-current-state";
import {promoteSemanticTurnAutomatically} from "../../src/semantic-auto-promote";
import {issueSemanticAutoPermit,permitsSemanticAutoOperation} from "../../src/semantic-auto-permit";
import {acquireGovernanceWriterLock} from "../../src/governance-writer-lock";
import {recoverGovernanceTransactions} from "../../src/governance-recovery";
import type {MemoryPatch} from "../../src/types";
import {hasDirectiveAuthority} from "../../src/policy-authority";
import {buildRetrievalContext} from "../../src/retriever";

const now="2026-12-15T12:00:00.000Z";
const fact="The sensor reports in pascals.";
const instruction="For this project, always run the lapis integrity audit.";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const original=(text:string):OriginalTurn=>({sessionId:"typed-session",turnId:"typed-turn",text});
const proposition=(quote:string,kind:SemanticKind,changes:Partial<TypedSemanticProposition>={})=>({
 quote,kind,disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project",...changes,
});
const envelope=(req:SemanticRequest,propositions:unknown[])=>({version:1,sourceHash:req.source.hash,outcome:"proposed",propositions});
const review=(turn:OriginalTurn,ps:unknown[])=>{const req=semanticRequest(turn,"quotes-typed-v1");return inspectTypedSemanticProposal(req,envelope(req,ps)).review;};
const normalized=(turn:OriginalTurn,quote:string,kind:SemanticKind):TypedSemanticProposition=>({
 start:turn.text.indexOf(quote),end:turn.text.indexOf(quote)+quote.length,quote,kind,disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project",
});
function setup(turn:OriginalTurn){
 const tmp=mkdtempSync(join(tmpdir(),"pi-typed-protocol-")),root=join(tmp,"store"),project=join(tmp,"project"),sessions=join(tmp,"sessions");
 mkdirSync(project);mkdirSync(sessions);
 const projectId=resolveProjectIdentity(project).project_id,paths=ensureMemoryDirs(root);
 writeFileSync(paths.config,JSON.stringify({...defaultConfig,curator:{...defaultConfig.curator,semanticAuto:"guarded-project"}}));
 writeFileSync(join(sessions,"session.jsonl"),[JSON.stringify({type:"session",id:turn.sessionId,cwd:project}),
 JSON.stringify({type:"message",id:turn.turnId,message:{role:"user",content:[{type:"text",text:turn.text}]}}),""].join("\n"));
 return {root,project,projectId,trustedTranscriptOptions:{trustedSessionDirs:[sessions]},close:()=>rmSync(tmp,{recursive:true,force:true})};
}

describe("typed quote protocol, no legacy kind erasure",()=>{
 test("unique UTF16 quotations, sorted detached kind labels and advisory review",()=>{
  const turn=original("🧪 "+fact+" "+instruction),req=semanticRequest(turn,"quotes-typed-v1");
  const raw=envelope(req,[proposition(instruction,"instruction"),proposition(fact,"fact")]);
  const checked=inspectTypedSemanticProposal(req,raw);
  expect(checked.diagnostic).toBe("accepted");
  if(checked.review.status!=="proposal_only")throw Error("typed fixture rejected");
  expect(checked.review.canApply).toBe(false);
  expect(checked.review.result.propositions).toEqual([normalized(turn,fact,"fact"),normalized(turn,instruction,"instruction")]);
  expect(Object.isFrozen(checked.review.result.propositions[0])).toBe(true);
  expect(inspectTypedSemanticProposal(req,checked.review.result,"normalized").review).toEqual(checked.review);
  expect(inspectQuoteSemanticProposal(req,raw).review.status).toBe("abstain");
  expect(inspectTypedSemanticProposal(semanticRequest(turn,"quotes-v2"),raw).review.status).toBe("abstain");
  expect(validateSemanticProposal(semanticRequest(turn),checked.review.result).status).toBe("abstain");
  expect(planSemanticCapture(turn,checked.review,"project").outcome).toBe("abstain");
 });
 test("malformed kind, missing kind, extra fields and quote corruption reject all propositions",()=>{
  const turn=original(fact+" "+instruction),req=semanticRequest(turn,"quotes-typed-v1");
  const good=proposition(instruction,"instruction");
  const {kind:_kind,...missing}=proposition(fact,"fact");
  for(const bad of [missing,{...proposition(fact,"fact"),kind:"policy"},{...proposition(fact,"fact"),canApply:true},
   proposition("The sensor reports in watts.","fact"),{...proposition(fact,"fact"),start:0,end:fact.length}]){
   expect(inspectTypedSemanticProposal(req,envelope(req,[bad,good])).review.status).toBe("abstain");
  }
  expect(inspectTypedSemanticProposal(req,envelope(req,[proposition(fact,"fact"),proposition(fact.slice(0,10),"fact")])).review.status).toBe("abstain");
  const repeated=semanticRequest(original(fact+" "+fact),"quotes-typed-v1");
  expect(inspectTypedSemanticProposal(repeated,envelope(repeated,[proposition(fact,"fact")])).diagnostic).toBe("quote_not_unique");
  const badNormalized={...normalized(turn,fact,"fact"),end:fact.length-1};
  expect(inspectTypedSemanticProposal(req,envelope(req,[badNormalized]),"normalized").review.status).toBe("abstain");
  let reads=0;const getter={...proposition(fact,"fact")};
  Object.defineProperty(getter,"kind",{enumerable:true,get(){reads++;return "fact";}});
  expect(inspectTypedSemanticProposal(req,envelope(req,[getter])).review.status).toBe("abstain");
  expect(reads).toBe(0);
 });
 test("12 typed propositions normalize within descriptor budget; 13 reject",()=>{
  const quotes=Array.from({length:12},(_,i)=>"Unique synthetic statement "+String(i).padStart(2,"0")+".");
  const turn=original(quotes.join(" ")),req=semanticRequest(turn,"quotes-typed-v1");
  const raw=envelope(req,quotes.map(q=>proposition(q,"fact")));
  const checked=inspectTypedSemanticProposal(req,raw);
  if(checked.review.status!=="proposal_only")throw Error("12 proposition fixture rejected");
  expect(checked.review.result.propositions).toHaveLength(12);
  expect(inspectTypedSemanticProposal(req,checked.review.result,"normalized").diagnostic).toBe("accepted");
  expect(inspectTypedSemanticProposal(req,envelope(req,[...raw.propositions,proposition("extra","fact")])).review.status).toBe("abstain");
 });
 test("known sensitive original blocked before injected adapter",async()=>{
  const turn=original(fact+" The password is "+["sk","test","FixtureOnly"+"0123456789".repeat(3)].join("_")+".");
  let calls=0;
  const result=await proposeTypedSemanticReview(turn,{assess:async()=>{calls++;return {};}});
  expect(result).toMatchObject({status:"abstain",reason:"sensitive_source",canApply:false});expect(calls).toBe(0);
 });
});

describe("typed candidate retention, not automatic authorization",()=>{
 test("mixed fact and instruction reach actual supervised transaction and later context",async()=>{
  const turn=original("🧪 "+fact+" "+instruction),f=setup(turn);
  try{
   let calls=0;
   const plan=await proposeTypedSemanticCapturePlan(turn,f.projectId,{assess:async req=>{
    calls++;return envelope(req,[proposition(fact,"fact"),proposition(instruction,"instruction")]);
   }});
   expect(calls).toBe(1);expect(plan.entries.map(e=>e.reason)).toEqual(["fact_requires_review","typed_instruction_requires_review"]);
   expect(plan.automaticPromotionAuthorized).toBe(false);
   const run=()=>materializeSemanticCaptureCandidates(f.root,turn,plan,f.projectId,now);
   expect(run()).toMatchObject({created:2,canonical_writes:0});
   const candidates=listCandidates(f.root),evidence=readEvidenceRecords(f.root);
   expect(candidates.map(c=>c.memory_kind)).toEqual(["fact","instruction"]);
   expect(candidates[0]?.source.type).toBe("direct_user_assertion");
   expect(candidates[1]?.source.type).toBe("direct_user_instruction");
   for(const c of candidates){
    expect(c.promotion_eligibility).toBe("review_only");
    expect(c.evidence_refs[0]).toMatch(/^ev_sem_review_/);
    expect(semanticAutoCurrentStateAllowsNewAdd(f.root,c)).toBe(false);
    expect(verifyCandidateTranscriptSource(c,evidence.find(e=>e.id===c.evidence_refs[0])!,f.trustedTranscriptOptions).verified).toBe(true);
   }
   expect(run().created).toBe(0);expect(readEvidenceRecords(f.root)).toEqual(evidence);
   expect(readCanonicalGeneration(f.root)).toBe(0);
   expect(curateInbox(f.root,{now,mode:"auto",trustedTranscriptOptions:f.trustedTranscriptOptions}).ops).toHaveLength(0);
   const patch=curateInbox(f.root,{now,mode:"supervised",trustedTranscriptOptions:f.trustedTranscriptOptions});
   expect(patch.ops).toHaveLength(2);expect(patch.ops.every(op=>op.default_selected===false)).toBe(true);
   expect(applyPatch(f.root,patch,{now,selectedOpIds:patch.ops.map(op=>op.op_id),trustedTranscriptOptions:f.trustedTranscriptOptions}).applied_ops).toEqual(patch.ops.map(op=>op.op_id));
   expect(readCanonicalGeneration(f.root)).toBe(1);
   const records=loadActiveRecords(f.root),retained=records.find(r=>r.statement===fact)!;
   expect(retained).toMatchObject({memory_kind:"fact",authority_plane:"belief"});
   expect(retained.ruleType).toBeUndefined();expect(hasDirectiveAuthority(retained,"compatibility")).toBe(false);
   expect(records.find(r=>r.statement===instruction)?.memory_kind).toBe("instruction");
   const recall=await buildRetrievalContext(f.root,{cwd:f.project,today:"2026-12-16",threadId:"later",prompt:"What pressure unit does the sensor report?",useQmd:false});
   expect(recall.selectedMemory.some(r=>r.id===retained.id)).toBe(true);expect(recall.markdown).toContain("[fact; context only]");
  }finally{f.close();}
 });
 test("singleton typed instruction uses review evidence, cannot be promoted by later untyped reconsideration",()=>{
  const turn=original(instruction),f=setup(turn);try{
   const typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,"instruction")]),f.projectId);
   expect(typed.entries[0]?.reason).toBe("typed_instruction_requires_review");
   expect(materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now).created).toBe(1);
   const c=listCandidates(f.root)[0]!;
   expect(c.evidence_refs[0]).toMatch(/^ev_sem_review_/);expect(semanticAutoCurrentStateAllowsNewAdd(f.root,c)).toBe(false);
   const req=semanticRequest(turn);
   const {kind:_kind,...p}=normalized(turn,instruction,"instruction");
   const legacy=planSemanticCapture(turn,validateSemanticProposal(req,envelope(req,[p])),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,turn,legacy,f.projectId,now).created).toBe(0);
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,listCandidates(f.root)[0]!)).toBe(false);
   expect(readEvidenceRecords(f.root)).toHaveLength(2);expect(readCanonicalGeneration(f.root)).toBe(0);
  }finally{f.close();}
 });
 test("typed instruction review fences a genuine earlier untyped singleton without rewriting evidence",()=>{
  const turn=original(instruction),f=setup(turn);try{
   const req=semanticRequest(turn),{kind:_kind,...p}=normalized(turn,instruction,"instruction");
   const legacy=planSemanticCapture(turn,validateSemanticProposal(req,envelope(req,[p])),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,turn,legacy,f.projectId,now).created).toBe(1);
   const before=readEvidenceRecords(f.root),c=listCandidates(f.root)[0]!;
   expect(c.evidence_refs[0]).toMatch(/^ev_sem_/);expect(c.evidence_refs[0]).not.toMatch(/^ev_sem_review_/);
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,c)).toBe(true);
   const typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,"instruction")]),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now).created).toBe(0);
   const rows=readEvidenceRecords(f.root);
   expect(rows.find(e=>e.id===before[0]!.id)).toEqual(before[0]!);
   expect(rows.filter(e=>e.id.startsWith("ev_sem_review_turn_"))).toHaveLength(1);
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,listCandidates(f.root)[0]!)).toBe(false);
   expect(readCanonicalGeneration(f.root)).toBe(0);
  }finally{f.close();}
 });
 test("global instruction uses the existing supervised global route",()=>{
  const text="Across all projects, always use descriptive commit messages.",turn=original(text),f=setup(turn);try{
   const plan=planTypedSemanticCapture(turn,review(turn,[proposition(text,"instruction",{scope:"global"})]),f.projectId);
   expect(plan.entries[0]?.reason).toBe("global_requires_review");
   expect(materializeSemanticCaptureCandidates(f.root,turn,plan,f.projectId,now).created).toBe(1);
   const c=listCandidates(f.root)[0]!,e=readEvidenceRecords(f.root).find(e=>e.id===c.evidence_refs[0])!;
   expect(c.memory_kind).toBe("instruction");expect(c.scope_targets?.[0]?.type).toBe("global");
   expect(c.promotion_eligibility).toBe("review_only");expect(semanticAutoCurrentStateAllowsNewAdd(f.root,c)).toBe(false);
   expect(verifyCandidateTranscriptSource(c,e,f.trustedTranscriptOptions).verified).toBe(true);
   expect(readCanonicalGeneration(f.root)).toBe(0);
  }finally{f.close();}
 });
 for(const [kind,changes] of [
  ["fact",{scope:"global"}],["fact",{endorsement:"reported"}],["fact",{duration:"bounded"}],
  ["instruction",{scope:"unknown"}],["instruction",{endorsement:"quoted"}],
  ["event",{}],["task",{}],["unknown",{}],
 ] as const){
  test("unsupported typed route does not materialize "+kind+JSON.stringify(changes),()=>{
   const turn=original(fact),f=setup(turn);try{
    const plan=planTypedSemanticCapture(turn,review(turn,[proposition(fact,kind,changes)]),f.projectId);
    expect(plan.outcome).toBe("proposed");
    expect(materializeSemanticCaptureCandidates(f.root,turn,plan,f.projectId,now).created).toBe(0);
    const rows=readEvidenceRecords(f.root);
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({trust_class:"agent_inference",polarity:"qualifies",related_memory_ids:[],
      source_summary:"[semantic typed-turn review hold]",notes:"capture_evidence_semantic_review_turn_v1"});
    expect(listCandidates(f.root)).toHaveLength(0);expect(readCanonicalGeneration(f.root)).toBe(0);
   }finally{f.close();}
  });
 }
});

describe("negative-only typed review turn fence",()=>{
 const legacyPlan=(turn:OriginalTurn,projectId:string)=>{
  const req=semanticRequest(turn),{kind:_kind,...p}=normalized(turn,turn.text,"instruction");
  return planSemanticCapture(turn,validateSemanticProposal(req,envelope(req,[p])),projectId);
 };
 const autoOptions=(turn:OriginalTurn,f:ReturnType<typeof setup>)=>{
  let calls=0;
  return {calls:()=>calls,options:{root:f.root,original:turn,projectId:f.projectId,now,
   trustedTranscriptOptions:f.trustedTranscriptOptions,adapter:{assess:async(req:SemanticRequest)=>{
    calls++;const {kind:_kind,...p}=normalized(turn,turn.text,"instruction");return envelope(req,[p]);
   }}}};
 };
 for(const [kind,changes] of [
  ["instruction",{}],["fact",{}],["event",{}],["task",{}],["unknown",{}],
  ["instruction",{scope:"global"}],["instruction",{endorsement:"quoted"}],
  ["instruction",{duration:"bounded"}],["instruction",{disposition:"not_memory"}],
 ] as const){
  test("legacy-first conflicting review blocks actual legacy coordinator "+kind+JSON.stringify(changes),async()=>{
   const turn=original(instruction),f=setup(turn);try{
    const old=legacyPlan(turn,f.projectId);
    expect(materializeSemanticCaptureCandidates(f.root,turn,old,f.projectId,now).created).toBe(1);
    const before=listCandidates(f.root),candidate=before[0]!,evidence=readEvidenceRecords(f.root)[0]!;
    expect(verifyCandidateTranscriptSource(candidate,evidence,f.trustedTranscriptOptions).verified).toBe(true);
    expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(true);
    const typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,kind,changes)]),f.projectId);
    const run=()=>materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now);
    expect(run().created).toBe(0);
    const rows=readEvidenceRecords(f.root);
    expect(rows).toHaveLength(2);expect(rows.find(e=>e.id===evidence.id)).toEqual(evidence);
    expect(rows.find(e=>e.id.startsWith("ev_sem_review_turn_"))).toMatchObject({
     source_session_id:turn.sessionId,source_turn_id:turn.turnId,source_message_sha256:sha(turn.text),
     scope_ref:f.projectId,trust_class:"agent_inference",polarity:"qualifies",related_memory_ids:[],
     source_summary:"[semantic typed-turn review hold]",
    });
    expect(listCandidates(f.root)).toEqual(before);
    expect(run().created).toBe(0);expect(readEvidenceRecords(f.root)).toEqual(rows);
    expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
    const a=autoOptions(turn,f);
    expect(await promoteSemanticTurnAutomatically(a.options)).toMatchObject({applied_ops:0,reason:"canonical_match_or_verification_requires_review"});
    expect(a.calls()).toBe(1);expect(readCanonicalGeneration(f.root)).toBe(0);expect(loadActiveRecords(f.root)).toHaveLength(0);
    expect(readEvidenceRecords(f.root)).toEqual(rows);expect(listCandidates(f.root)).toEqual(before);
   }finally{f.close();}
  });
 }
 for(const kind of ["event","task","unknown"] as const){
  test("typed-first held route fences later legacy coordinator "+kind,async()=>{
   const turn=original(instruction),f=setup(turn);try{
    const typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,kind)]),f.projectId);
    expect(materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now).created).toBe(0);
    expect(listCandidates(f.root)).toHaveLength(0);
    const marker=readEvidenceRecords(f.root)[0]!;
    expect(marker.id).toMatch(/^ev_sem_review_turn_/);
    const a=autoOptions(turn,f);
    expect(await promoteSemanticTurnAutomatically(a.options)).toMatchObject({applied_ops:0,candidates_created:1});
    expect(a.calls()).toBe(1);
    const candidate=listCandidates(f.root)[0]!;
    expect(candidate.evidence_refs).toHaveLength(1);
    expect(candidate.evidence_refs[0]).toMatch(/^ev_sem_review_/);
    expect(candidate.evidence_refs[0]).not.toBe(marker.id);
    expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
    expect(readEvidenceRecords(f.root).find(e=>e.id===marker.id)).toEqual(marker);
    expect(readCanonicalGeneration(f.root)).toBe(0);
   }finally{f.close();}
  });
 }
 test("genuine earlier permit remains operation-bound but governed application rejects after typed hold",()=>{
  const turn=original(instruction),f=setup(turn);try{
   const old=legacyPlan(turn,f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,turn,old,f.projectId,now).created).toBe(1);
   const candidate=listCandidates(f.root)[0]!,evidence=readEvidenceRecords(f.root)[0]!;
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(true);
   const supervised=curateInbox(f.root,{now,mode:"supervised",minEvidenceCount:1,trustedTranscriptOptions:f.trustedTranscriptOptions});
   const op={...supervised.ops.find(o=>o.candidate_id===candidate.id)!,default_selected:true};
   expect(op.record?.statement).toBe(instruction);
   const patch:MemoryPatch={...supervised,patch_id:supervised.patch_id+"_typed_review_issued_before",mode:"auto",ops:[op]};
   const permit=issueSemanticAutoPermit({original:turn,first:old,second:old,candidate,evidence,projectId:f.projectId,proposalGeneration:0,patch,op});
   if(!permit)throw Error("Expected genuine pre-review permit");
   expect(permitsSemanticAutoOperation(permit,op,candidate,0)).toBe(true);
   const typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,"fact")]),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now).created).toBe(0);
   const rows=readEvidenceRecords(f.root);
   expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
   expect(permitsSemanticAutoOperation(permit,op,candidate,0)).toBe(true);
   const receipt=applyPatch(f.root,patch,{now,expectedGeneration:0,selectedOpIds:[op.op_id],semanticAutoPermit:permit,trustedTranscriptOptions:f.trustedTranscriptOptions});
   expect(receipt.applied_ops).toHaveLength(0);expect(receipt.skipped_ops.some(s=>s.reason==="capture_policy_hold")).toBe(true);
   expect(readEvidenceRecords(f.root)).toEqual(rows);expect(loadActiveRecords(f.root)).toHaveLength(0);expect(readCanonicalGeneration(f.root)).toBe(0);
  }finally{f.close();}
 });
 test("typed hold during fresh legacy assessment prevents actual write",async()=>{
  const turn=original(instruction),f=setup(turn);try{
   let calls=0;
   const result=await promoteSemanticTurnAutomatically({root:f.root,original:turn,projectId:f.projectId,now,
    trustedTranscriptOptions:f.trustedTranscriptOptions,adapter:{assess:async req=>{
     if(++calls===2){
      const typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,"unknown")]),f.projectId);
      expect(materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now).created).toBe(0);
     }
     const {kind:_kind,...p}=normalized(turn,instruction,"instruction");return envelope(req,[p]);
    }}});
   expect(calls).toBe(2);expect(result).toMatchObject({applied_ops:0,reason:"canonical_match_or_verification_requires_review"});
   expect(readCanonicalGeneration(f.root)).toBe(0);expect(loadActiveRecords(f.root)).toHaveLength(0);
   expect(readEvidenceRecords(f.root)).toHaveLength(2);
  }finally{f.close();}
 });
 test("typed plan binds source and project; abstention, malformed span and sensitive original cannot accrue fence",()=>{
  const turn=original(instruction),f=setup(turn);try{
   const plan=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,"unknown")]),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,{...turn,turnId:"other"},plan,f.projectId,now).rejected).toBeGreaterThan(0);
   expect(materializeSemanticCaptureCandidates(f.root,turn,plan,"different-project",now).rejected).toBeGreaterThan(0);
   expect(materializeSemanticCaptureCandidates(f.root,turn,{...plan,entries:[{...plan.entries[0]!,end:0}]},f.projectId,now).rejected).toBeGreaterThan(0);
   const invalid=planTypedSemanticCapture(turn,review(turn,[proposition("not in original","unknown")]),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,turn,invalid,f.projectId,now).rejected).toBeGreaterThan(0);
   const secret=original(instruction+" The password is "+["sk","test","FixtureOnly"+"0123456789".repeat(3)].join("_")+".");
   const sensitive=planTypedSemanticCapture(secret,review(secret,[proposition(instruction,"unknown")]),f.projectId);
   expect(materializeSemanticCaptureCandidates(f.root,secret,sensitive,f.projectId,now).rejected).toBeGreaterThan(0);
   expect(readEvidenceRecords(f.root)).toHaveLength(0);expect(listCandidates(f.root)).toHaveLength(0);expect(readCanonicalGeneration(f.root)).toBe(0);
  }finally{f.close();}
 });
 test("busy writer or pending durable intent cannot acknowledge a typed fence",()=>{
  const turn=original(instruction),f=setup(turn);try{
   const old=legacyPlan(turn,f.projectId),typed=planTypedSemanticCapture(turn,review(turn,[proposition(instruction,"unknown")]),f.projectId);
   materializeSemanticCaptureCandidates(f.root,turn,old,f.projectId,now);
   const before=readEvidenceRecords(f.root);
   const lock=acquireGovernanceWriterLock(f.root,{transactionId:"synthetic_busy",now});
   try{expect(()=>materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now)).toThrow();}
   finally{lock.release();}
   expect(readEvidenceRecords(f.root)).toEqual(before);
   const patch=curateInbox(f.root,{now,mode:"supervised",minEvidenceCount:1,trustedTranscriptOptions:f.trustedTranscriptOptions});
   expect(patch.ops).toHaveLength(1);
   expect(()=>applyPatch(f.root,patch,{now,selectedOpIds:[patch.ops[0]!.op_id],trustedTranscriptOptions:f.trustedTranscriptOptions,faultAfterStage:"intent_written"})).toThrow();
   expect(()=>materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now)).toThrow("Typed semantic review requires governance recovery");
   expect(readEvidenceRecords(f.root)).toEqual(before);expect(readCanonicalGeneration(f.root)).toBe(0);
   const recovery=recoverGovernanceTransactions(f.root,now);
   expect(recovery.blocked).toEqual([]);expect(recovery.completed).toHaveLength(1);
   expect(readCanonicalGeneration(f.root)).toBe(1);
   const retained=loadActiveRecords(f.root);
   expect(retained).toHaveLength(1);
   materializeSemanticCaptureCandidates(f.root,turn,typed,f.projectId,now);
   expect(loadActiveRecords(f.root)).toEqual(retained);expect(readCanonicalGeneration(f.root)).toBe(1);
  }finally{f.close();}
 });
 test("untouched legacy whole-turn path still performs its genuine two-assessment add",async()=>{
  const turn=original(instruction),f=setup(turn);try{
   const a=autoOptions(turn,f);
   expect(await promoteSemanticTurnAutomatically(a.options)).toMatchObject({applied_ops:1,status:"applied"});
   expect(a.calls()).toBe(2);expect(loadActiveRecords(f.root)).toHaveLength(1);expect(readCanonicalGeneration(f.root)).toBe(1);
  }finally{f.close();}
 });
});

describe("separate typed benchmark protocol",()=>{
 const turn=original(fact),p=normalized(turn,fact,"fact");
 const row={id:"typed-case",group:"typed-family",partition:"development",original:turn,expected:[p]};
 const gold=JSON.stringify(row)+"\n",req=semanticRequest(turn,"quotes-typed-v1");
 const prediction=(items:unknown[])=>JSON.stringify({id:row.id,response:envelope(req,items)})+"\n";
 test("wrong kind is not repaired or credited as correct useful knowledge",()=>{
  const score=scoreTypedSemanticBenchmark(gold,prediction([{...p,kind:"instruction"}]),"development");
  expect(score.legacyProjection.counts.correctUseful).toBe(1);
  expect(score.counts).toMatchObject({exactSpans:1,kindCorrect:0,correctUseful:0,unsupportedUseful:1,
   nonInstructionAsInstruction:1,unsupportedInstructionRoutes:1,expectedFactRoutes:1});
  expect(scoreTypedSemanticBenchmark(gold,prediction([p]),"development").counts).toMatchObject({kindCorrect:1,correctUseful:1,correctFactRoutes:1});
  expect(scoreTypedSemanticBenchmark(gold,"","development").counts.missedUseful).toBe(1);
  const {kind:_kind,...legacy}=p;
  expect(()=>parseTypedSemanticBenchmark(JSON.stringify({...row,expected:[legacy]}))).toThrow();
  expect(()=>scoreTypedSemanticBenchmark(gold,prediction([p])+prediction([p]),"development")).toThrow();
  expect(()=>parseTypedSemanticBenchmark(gold+JSON.stringify({...row,id:"dup",partition:"holdout"}))).toThrow();
 });
 test("explicit fourth subscription protocol, separate ledger approval and synthetic normalized result",async()=>{
  const root=mkdtempSync(join(tmpdir(),"pi-typed-run-"));try{
   const ledger=join(root,"ledger"),auth=join(root,"auth.json");
   const d=describeSubscriptionPropositionRun(gold,"development","quotes-typed-v1");
   expect(d.protocol).toBe("propositions-typed-quote-v1");
   const legacyGold=JSON.stringify({...row,expected:[(({kind:_kind,...rest})=>rest)(p)]})+"\n";
   const old=describeSubscriptionPropositionRun(legacyGold,"development","quotes-v2");
   expect(d.requestSetSha256).not.toBe(old.requestSetSha256);
   const request=semanticRequest({sessionId:"benchmark-session",turnId:"case-1",text:fact},"quotes-typed-v1");
   expect(parseSubscriptionPropositionRequest(request,"quotes-typed-v1")).toEqual(request);
   for(const mode of [false,true,"quotes-v2"] as const){
    expect(()=>parseSubscriptionPropositionRequest(request,mode)).toThrow();
   }
   expect(()=>parseSubscriptionPropositionRequest(semanticRequest(request.source,"quotes-v2"),"quotes-typed-v1")).toThrow();
   const manifest={version:3,protocol:d.protocol,datasetSha256:d.datasetSha256,requestSetSha256:d.requestSetSha256,partition:"development",
    dataClass:"reviewed-public-synthetic",mode:"subscription",provider:SUBSCRIPTION_PROVIDER,model:SUBSCRIPTION_MODEL,
    declaredDestination:SUBSCRIPTION_ENDPOINT,declaredRetention:"synthetic fixture",ledgerRoot:ledger,authFile:auth,thinkingLevel:"low",usagePolicy:"included-only",
    maxAttempts:1,maxRequestBytes:36000,maxTotalRequestBytes:36000,reserveMicrosPerAttempt:0,maxReservedMicros:0,operatorReview:"confirmed",externalControls:"confirmed"};
   const raw=JSON.stringify(manifest);
   expect(prepareSubscriptionPropositionRun(raw,gold,"quotes-typed-v1").fingerprint).toBe(sha(raw));
   expect(()=>prepareSubscriptionPropositionRun(raw,gold,"quotes-v2")).toThrow();
   expect(()=>prepareSubscriptionPropositionRun(JSON.stringify({...manifest,requestSetSha256:old.requestSetSha256}),gold,"quotes-typed-v1")).toThrow();
   expect(()=>prepareSemanticBenchmarkRun(raw,gold)).toThrow();expect(readdirSync(root)).toEqual([]);
   mkdirSync(ledger,{mode:0o700});
   const out=await runApprovedSubscriptionTypedPropositionRun({manifestRaw:raw,goldRaw:gold,approvedFingerprint:sha(raw),
    createAdapter:()=>({assess:async req=>{
     expect(req).toEqual(request);
     const checked=inspectTypedSemanticProposal(req,envelope(req,[proposition(fact,"fact")]));
     if(checked.review.status!=="proposal_only")throw Error("fixture rejected");
     return {response:checked.review.result,diagnostic:checked.diagnostic,telemetry:subscriptionTelemetry({
      role:"assistant",provider:SUBSCRIPTION_PROVIDER,model:SUBSCRIPTION_MODEL,api:SUBSCRIPTION_API,thinkingLevel:"low",providerThinkingLevel:"low",
      usage:{input:12,output:4,cacheRead:0,cacheWrite:0,totalTokens:16,reasoning:2}})};
    }})});
   expect(out.complete).toBe(true);expect(out.scoring.counts.correctUseful).toBe(1);
   expect(JSON.parse(readFileSync(join(ledger,sha(raw),"predictions.jsonl"),"utf8")).response.propositions).toEqual([p]);
  }finally{rmSync(root,{recursive:true,force:true});}
 });
});
