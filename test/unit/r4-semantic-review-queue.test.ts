import {expect,test} from "bun:test";
import {readdirSync,lstatSync,mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {defaultConfig} from "../../src/config";
import {ensureMemoryDirs} from "../../src/paths";
import {resolveProjectIdentity} from "../../src/profile";
import {exchangeStatus,enqueueTypedReview,drainTypedReview,typedReviewStatus,discardPendingTypedReview,acknowledgeInterruptedTypedReview} from "../../src/semantic-review-queue";
import {listCandidates} from "../../src/inbox";
import {readEvidenceRecords} from "../../src/evidence";
import {loadActiveRecords} from "../../src/store";
import {readCanonicalGeneration} from "../../src/governance-generation";
import {curateInbox} from "../../src/curator";
import {semanticRequest,type SemanticRequest,type OriginalTurn,type SemanticAdapter} from "../../src/semantic-assessment";
const now=()=> "2026-12-17T04:00:00.000Z";
const fact="The lapis sensor reports measurements in pascals.";
const instruction="For this project, always run the lapis integrity audit.";
const task="For this pass, sort the blue files.";
const proposal=(req:SemanticRequest)=>({version:1,sourceHash:req.source.hash,outcome:"proposed",propositions:[
 ...(req.source.text.includes(fact)?[{quote:fact,kind:"fact",disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"}]:[]),
 ...(req.source.text.includes(instruction)?[{quote:instruction,kind:"instruction",disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"}]:[]),
 ...(req.source.text.includes(task)?[{quote:task,kind:"task",disposition:"temporary",endorsement:"direct_user",duration:"bounded",scope:"session"}]:[])
]});
function fixture(budget=3){
 const tmp=mkdtempSync(join(tmpdir(),"pi-typed-queue-")),root=join(tmp,"store"),cwd=join(tmp,"project"),sessions=join(tmp,"sessions");
 mkdirSync(cwd);mkdirSync(sessions);
 const paths=ensureMemoryDirs(root),projectId=resolveProjectIdentity(cwd).project_id;
 const config=(mode:"off"|"queued-typed"="queued-typed",max=budget,auto:"off"|"guarded-project"="off")=>writeFileSync(paths.config,JSON.stringify({...defaultConfig,capture:{...defaultConfig.capture,semanticReview:mode,semanticReviewMaxAttempts:max},curator:{...defaultConfig.curator,semanticAuto:auto}}));
 config();
 let calls=0,approved=true;
 const opts=(adapter?:SemanticAdapter)=>({root,projectId,now,stillApproved:()=>approved,trustedTranscriptOptions:{trustedSessionDirs:[sessions]},adapter:adapter??{async assess(req:SemanticRequest){calls++;return proposal(req);}}});
 const turn=(turnId:string,text:string):OriginalTurn=>({sessionId:"queue-session",turnId,text});
 const transcript=(turns:OriginalTurn[])=>writeFileSync(join(sessions,"session.jsonl"),[JSON.stringify({type:"session",id:"queue-session",cwd}),...turns.map(t=>JSON.stringify({type:"message",id:t.turnId,message:{role:"user",content:[{type:"text",text:t.text}]}})),""].join("\n"));
 const enqueue=(t:OriginalTurn)=>enqueueTypedReview(root,t,projectId,now());
 return {root,paths,cwd,projectId,sessions,config,opts,turn,transcript,enqueue,calls:()=>calls,revoke:()=>{approved=false;},close:()=>rmSync(tmp,{recursive:true,force:true})};
}
test("pending exact source survives reopen; typed mixed review accrues only review candidates",async()=>{
 const f=fixture();try{
  const t=f.turn("a",fact+" "+instruction+" "+task);
  const generation=readCanonicalGeneration(f.root);
  expect(f.enqueue(t)).toBe("queued");expect(f.enqueue(t)).toBe("existing");expect(f.enqueue({...t,text:fact})).toBe("held");
  expect(await drainTypedReview(f.opts())).toBe("awaiting_source");expect(f.calls()).toBe(0);expect(typedReviewStatus(f.root).reserved).toBe(0);
  const db=join(f.paths.runtime.dir,"semantic-review-v1","queue.sqlite");
  expect(readFileSync(db).includes(Buffer.from(fact))).toBe(false);
  f.transcript([t]);expect(await drainTypedReview(f.opts())).toBe("complete");
  const candidates=listCandidates(f.root);
  expect(candidates.map(c=>c.text).sort()).toEqual([fact,instruction].sort());
  expect(candidates.every(c=>c.promotion_eligibility==="review_only")).toBe(true);
  expect(candidates.find(c=>c.text===fact)?.memory_kind).toBe("fact");
  expect(candidates.find(c=>c.text===instruction)?.memory_kind).toBe("instruction");
  expect(readEvidenceRecords(f.root).some(e=>e.notes==="capture_evidence_semantic_review_turn_v1")).toBe(true);
  expect(curateInbox(f.root,{mode:"auto",now:now(),minEvidenceCount:1}).ops.filter(op=>op.default_selected)).toHaveLength(0);
  expect(loadActiveRecords(f.root)).toHaveLength(0);expect(readCanonicalGeneration(f.root)).toBe(generation);
  expect(await drainTypedReview(f.opts())).toBe("idle");expect(f.enqueue(t)).toBe("existing");expect(f.calls()).toBe(1);
  expect(typedReviewStatus(f.root).reserved).toBe(1);expect(listCandidates(f.root)).toEqual(candidates);
 }finally{f.close();}
});
test("off, conflicting auto mode, missing approval and budget zero do not dispatch",async()=>{
 const f=fixture();try{
  const t=f.turn("a",fact);f.transcript([t]);f.config("off");
  expect(f.enqueue(t)).toBe("held");expect(existsSync(join(f.paths.runtime.dir,"semantic-review-v1"))).toBe(false);
  f.config("queued-typed",0);expect(f.enqueue(t)).toBe("queued");expect(await drainTypedReview(f.opts())).toBe("disabled");
  f.config("queued-typed",3,"guarded-project");expect(await drainTypedReview(f.opts())).toBe("disabled");
  f.config();f.revoke();expect(await drainTypedReview(f.opts())).toBe("disabled");expect(f.calls()).toBe(0);expect(typedReviewStatus(f.root).reserved).toBe(0);
 }finally{f.close();}
});
test("source mutation, duplicate turn identity and cross-project do not reach assessor",async()=>{
 const f=fixture();try{
  const t=f.turn("a",fact);f.enqueue(t);f.transcript([{...t,text:instruction}]);expect(await drainTypedReview(f.opts())).toBe("awaiting_source");
  f.transcript([t,t]);expect(await drainTypedReview(f.opts())).toBe("awaiting_source");
  f.transcript([t]);expect(await drainTypedReview({...f.opts(),projectId:"other-project"})).toBe("idle");
  expect(f.calls()).toBe(0);expect(typedReviewStatus(f.root).reserved).toBe(0);
 }finally{f.close();}
});
test("concurrent drains reserve at most one; cumulative budget survives reopen",async()=>{
 const f=fixture(1);try{
  const a=f.turn("a",fact),b=f.turn("b",instruction);f.transcript([a,b]);f.enqueue(a);f.enqueue(b);
  let release:()=>void=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});let calls=0;
  const opts=f.opts({async assess(req){calls++;await gate;return proposal(req);}});
  const first=drainTypedReview(opts);
  try{
   expect(typedReviewStatus(f.root).reserved).toBe(1);
   const started=(typedReviewStatus(f.root).jobs as Array<{id:string;state:string}>).find(j=>j.state==="started")!;
   expect(acknowledgeInterruptedTypedReview(f.root,started.id)).toBe(false);expect(await drainTypedReview(opts)).toBe("busy_or_budget");
  }finally{release();}
  expect(await first).toBe("complete");expect(await drainTypedReview(opts)).toBe("busy_or_budget");expect(calls).toBe(1);
  expect(typedReviewStatus(f.root).reserved).toBe(1);
 }finally{f.close();}
});
test("assessor failure consumes reservation; no resend or fallback",async()=>{
 const f=fixture();try{
  const t=f.turn("a",instruction);f.transcript([t]);f.enqueue(t);let calls=0;
  const opts=f.opts({async assess(){calls++;throw Error("fixture-only synthetic error");}});
  expect(await drainTypedReview(opts)).toBe("failed");expect(await drainTypedReview(opts)).toBe("idle");expect(calls).toBe(1);
  expect(typedReviewStatus(f.root).reserved).toBe(1);expect(JSON.stringify(typedReviewStatus(f.root))).not.toContain("fixture-only synthetic error");
  expect(listCandidates(f.root)).toHaveLength(0);
 }finally{f.close();}
});
test("recheck source and owner admission after model returns",async()=>{
 for(const mode of ["changed","revoked","budget"] as const){
  const f=fixture();try{
   const t=f.turn("a",fact);f.transcript([t]);f.enqueue(t);
   const opts=f.opts({async assess(req){
    if(mode==="changed")f.transcript([{...t,text:instruction}]);
    if(mode==="revoked")f.revoke();
    if(mode==="budget")f.config("queued-typed",0);
    return proposal(req);
   }});
   expect(await drainTypedReview(opts)).toBe("held");expect(listCandidates(f.root)).toHaveLength(0);expect(typedReviewStatus(f.root).reserved).toBe(1);
  }finally{f.close();}
 }
});
test("pending owner discard never sends source; invalid assessment is terminal",async()=>{
 const f=fixture();try{
  const a=f.turn("a",fact),b=f.turn("b",instruction);f.transcript([a,b]);f.enqueue(a);
  const id=(typedReviewStatus(f.root).jobs[0] as {id:string}).id;
  expect(discardPendingTypedReview(f.root,id)).toBe(true);expect(f.enqueue(a)).toBe("existing");f.enqueue(b);
  expect(await drainTypedReview(f.opts({async assess(){return {bad:true};}}))).toBe("held");expect(await drainTypedReview(f.opts())).toBe("idle");
  expect(typedReviewStatus(f.root).reserved).toBe(1);expect(listCandidates(f.root)).toHaveLength(0);
 }finally{f.close();}
});
test("synthetic context and non-secret fixture matching credential-assignment scanner are not queued",()=>{
 const f=fixture();try{
  expect(f.enqueue(f.turn("a","<skill name=\"fixture\">Synthetic guidance.</skill>"))).toBe("held");
  expect(f.enqueue(f.turn("b","password: 'fixture only'"))).toBe("held");
  expect(typedReviewStatus(f.root).reserved).toBe(0);expect(typedReviewStatus(f.root).jobs).toHaveLength(0);
 }finally{f.close();}
});

function oversizedTurn(f:ReturnType<typeof fixture>,id:string){
 const t=f.turn(id,"測定値。".repeat(3500));
 expect(t.text.length).toBeLessThan(32000);
 expect(Buffer.byteLength(JSON.stringify(semanticRequest(t,"quotes-typed-v1")))).toBeGreaterThan(36000);
 return t;
}
test("oversized request alone reports held, never awaiting source or dispatch",async()=>{
 const f=fixture();try{
  const a=oversizedTurn(f,"oversized");f.transcript([a]);
  const generation=readCanonicalGeneration(f.root);
  expect(f.enqueue(a)).toBe("queued");
  expect(await drainTypedReview(f.opts())).toBe("held");
  expect(typedReviewStatus(f.root).jobs).toEqual([expect.objectContaining({state:"held",reason:"request_too_large",attempts:0})]);
  expect(f.calls()).toBe(0);expect(typedReviewStatus(f.root).reserved).toBe(0);
  expect(listCandidates(f.root)).toHaveLength(0);expect(readCanonicalGeneration(f.root)).toBe(generation);
  expect(await drainTypedReview(f.opts())).toBe("idle");
 }finally{f.close();}
});
test("bounded batch distinguishes mixed terminal holds and genuinely unavailable sources",async()=>{
 const f=fixture();try{
  const a=oversizedTurn(f,"oversized"),b=f.turn("missing",fact);
  f.transcript([a]);expect(f.enqueue(a)).toBe("queued");expect(f.enqueue(b)).toBe("queued");
  expect(await drainTypedReview(f.opts())).toBe("held_and_awaiting_source");
  const status=typedReviewStatus(f.root);
  expect(status.jobs).toEqual([
   expect.objectContaining({state:"pending",reason:"awaiting_source",attempts:0}),
   expect.objectContaining({state:"held",reason:"request_too_large",attempts:0})
  ]);
  expect(status.reserved).toBe(0);expect(f.calls()).toBe(0);
  expect(await drainTypedReview(f.opts())).toBe("awaiting_source");
  f.transcript([a,b]);expect(await drainTypedReview(f.opts())).toBe("complete");
  expect(f.calls()).toBe(1);expect(typedReviewStatus(f.root).reserved).toBe(1);
  expect(listCandidates(f.root).map(c=>c.text)).toEqual([fact]);
  expect(await drainTypedReview(f.opts())).toBe("idle");
 }finally{f.close();}
});
test("multiple oversized jobs in the same bounded scan report held",async()=>{
 const f=fixture();try{
  const a=oversizedTurn(f,"a"),b=oversizedTurn(f,"b");
  f.transcript([a,b]);expect(f.enqueue(a)).toBe("queued");expect(f.enqueue(b)).toBe("queued");
  expect(await drainTypedReview(f.opts())).toBe("held");
  const status=typedReviewStatus(f.root);
  expect(status.jobs).toHaveLength(2);
  expect(status.jobs.every(j=>(j as {state:string;reason:string}).state==="held"&&(j as {reason:string}).reason==="request_too_large")).toBe(true);
  expect(status.reserved).toBe(0);expect(f.calls()).toBe(0);
  expect(await drainTypedReview(f.opts())).toBe("idle");
 }finally{f.close();}
});

import { promoteHybridProjectFact } from "../../src/semantic-fact-promote";
for (const scenario of ["agree", "instruction", "revoked", "wrong-project", "default-policy"]) {
  test("project fact promotion: " + scenario, async () => {
    const f = fixture();
    try {
      const source = f.turn("fact-only", fact);
      f.transcript([source]);
      expect(f.enqueue(source)).toBe("queued");
      expect(await drainTypedReview(f.opts())).toBe("complete");
      const candidateId = listCandidates(f.root)[0]!.id;
      if (scenario !== "default-policy") {
        const config = JSON.parse(readFileSync(f.paths.config, "utf8"));
        config.curator.autoCurate = "all-eligible";
        config.curator.minEvidenceCount = 1;
        writeFileSync(f.paths.config, JSON.stringify(config));
      }
      let allowed = true, calls = 0;
      const run = () => promoteHybridProjectFact({
        root: f.root, candidateId, now: now(), projectId: scenario === "wrong-project" ? "other" : f.projectId,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, approveProjectFact: () => allowed,
        primary: { async assess(req) { calls++; return proposal(req); } },
        confirmation: { async assess(req) {
          calls++;
          if (scenario === "revoked") allowed = false;
          const response = proposal(req);
          if (scenario === "instruction") response.propositions[0]!.kind = "instruction";
          return response;
        } },
        canonical: { async assess() { throw Error("expected empty context"); } },
      });
      const result = await run();
      const ok = scenario === "agree";
      expect(calls).toBe(["wrong-project", "default-policy"].includes(scenario) ? 0 : 2);
      expect(result.applied_ops).toBe(ok ? 1 : 0);
      if (ok) {
        expect(loadActiveRecords(f.root)[0]).toMatchObject({ statement: fact, memory_kind: "fact", authority_plane: "belief" });
        expect((await run()).applied_ops).toBe(0);
        expect(calls).toBe(2);
      }
      expect(loadActiveRecords(f.root)).toHaveLength(ok ? 1 : 0);
      expect(readCanonicalGeneration(f.root)).toBe(ok ? 1 : 0);
    } finally { f.close(); }
  });
}

import { stageSyntheticFactReview, enqueueSyntheticHostTurn, runSyntheticPromotionCheckpoint, enqueuePromotion, drainPromotion, promotionStatus, type PromotionWorker } from "../../src/semantic-review-queue";
for (const scenario of ["fact","budget","instruction","revoked","busy","late_fact","late_instruction","late_error","host_fact","host_instruction","host_reopen"]) {
  test("durable promotion worker: "+scenario,async()=>{
    const f=fixture();
    try {
      const rule=scenario==="host_instruction"||scenario==="instruction"||scenario==="late_instruction";
      const late=scenario.startsWith("late_");
      let stagedId="";
      const turn=f.turn("promotion",rule?instruction:fact);
      f.transcript([turn]);
      if(rule) f.config("off",3,"guarded-project");
      else {
        if(scenario!=="host_fact" && scenario!=="host_reopen")expect(f.enqueue(turn)).toBe("queued");
        if(scenario!=="host_fact" && scenario!=="host_reopen")expect(await drainTypedReview(f.opts())).toBe("complete");
        const config=JSON.parse(readFileSync(f.paths.config,"utf8"));
        config.curator.autoCurate="all-eligible";
        config.curator.minEvidenceCount=1;
        writeFileSync(f.paths.config,JSON.stringify(config));
      }
      let calls=0,approved=true;
      let release!:()=>void;
      const barrier=new Promise<void>(resolve=>{release=resolve;});
      const typed=():SemanticAdapter=>({async assess(req){
        calls++;
        if(scenario==="busy") await barrier;
        if(scenario==="revoked") approved=false;
        return proposal(req);
      }});
      const worker:PromotionWorker={
        root:f.root,projectId:f.projectId,lane:rule?"instruction":"fact",
        experimentalSyntheticOnly:true,maxAssessments:scenario==="budget"?1:5,
        trustedTranscriptOptions:{trustedSessionDirs:[f.sessions]},approved:()=>{
          const dir=f.paths.governance.transactions;
          if(late && existsSync(dir)){
            const id=readdirSync(dir).find(id=>existsSync(join(dir,id,"workspace","patches","receipts",id+".json")));
            if(id){
              stagedId=id;
              if(scenario==="late_error") throw Error("approval unavailable");
              return false;
            }
          }
          return approved;
        },
        primary:typed(),confirmation:typed(),canonical:{async assess(){throw Error("empty context expected");}},
        guarded:{async assess(req){
          calls++;
          const {kind,...item}=proposal(req).propositions[0]!;
          return {...proposal(req),propositions:[{...item,start:0,end:instruction.length}]};
        }},
      };
      if(scenario.startsWith("host_")){
        const host={worker,review:f.opts().adapter};
        expect(enqueueSyntheticHostTurn(host,turn,now())).toBe("queued");
        expect(enqueueSyntheticHostTurn(host,turn,now())).toBe("existing");
        if(scenario==="host_reopen"){
          expect(await stageSyntheticFactReview(host,now)).toEqual({review:"complete",admission:"queued"});
          expect(typedReviewStatus(f.root).reserved).toBe(1);
          expect(promotionStatus(f.root).jobs).toHaveLength(1);
          expect(promotionStatus(f.root).reserved).toBe(0);
          expect(calls).toBe(0);
          expect(loadActiveRecords(f.root)).toHaveLength(0);
        }
        const reopened={worker:{...worker},review:f.opts().adapter};
        expect(await runSyntheticPromotionCheckpoint(reopened,now)).toContain("promotion=applied");
        expect(await runSyntheticPromotionCheckpoint(host,now)).toContain("promotion=idle");
        expect(loadActiveRecords(f.root)).toHaveLength(1);
        expect(promotionStatus(f.root).reserved).toBe(rule?4:2);
        expect(typedReviewStatus(f.root).reserved).toBe(rule?0:1);
        return;
      }
      const input=rule?turn:listCandidates(f.root)[0]!.id;
      expect(enqueuePromotion({...worker,maxAssessments:0},input)).toBe("disabled");
      expect(enqueuePromotion(worker,input)).toBe("queued");
      expect(enqueuePromotion(worker,input)).toBe("existing");
      expect(await drainPromotion({...worker,maxAssessments:9})).toBe("budget_mismatch");
      const queueDir=join(f.paths.runtime.dir,"semantic-review-v1");
      const queueIdentity=()=>[queueDir,join(queueDir,"queue.sqlite")].map(path=>{
        const s=lstatSync(path);
        return {dev:s.dev,ino:s.ino,mode:s.mode&0o777};
      });
      const before=queueIdentity();
      expect(before.map(s=>s.mode)).toEqual([0o700,0o600]);
      const running=drainPromotion(worker);
      if(scenario==="busy") {
        try { expect(await drainPromotion(worker)).toBe("busy"); } finally { release(); }
      }
      const ok=!late&&scenario!=="revoked"&&scenario!=="budget";
      expect(await running).toBe(ok?"applied":"held");
      expect(queueIdentity()).toEqual(before);
      expect(calls).toBe(rule?4:(ok||late)?2:1);
      if(late){
        expect(stagedId).not.toBe("");
        expect(existsSync(join(f.paths.governance.transactions,stagedId))).toBe(false);
        expect(existsSync(join(f.root,"patches","receipts",stagedId+".json"))).toBe(false);
        expect(readCanonicalGeneration(f.root)).toBe(0);
      }
      const status=promotionStatus(f.root);
      expect(status.reserved).toBe(calls);
      expect(status.jobs).toHaveLength(1);
      expect(JSON.stringify(status)).not.toContain(turn.text);
      expect(loadActiveRecords(f.root)).toHaveLength(ok?1:0);
      expect(typedReviewStatus(f.root).reserved).toBe(rule?0:1);
      approved=true;
      expect(await drainPromotion(worker)).toBe("idle");
      expect(promotionStatus(f.root).reserved).toBe(calls);
    } finally { f.close(); }
  });
}

import {transportHost} from "../../src/semantic-promotion-transport";
test("exchange status separates offline review results from unobserved reservations",async()=>{
  const f=fixture();
  const settings={PI_R4_PI_PROVIDER:"fixture",PI_R4_PI_MODEL:"fixture",PI_R4_TYPED_DESTINATION:"offline",PI_R4_TYPED_RETENTION:"none"};
  const prior=Object.keys(settings).map(k=>[k,process.env[k]] as const);
  try{
    Object.assign(process.env,settings);
    expect(exchangeStatus(f.root).reviewReserved).toBe(0);
    const host=transportHost({worker:{root:f.root,projectId:f.projectId,lane:"fact",maxAssessments:3,
      experimentalSyntheticOnly:true,approved:()=>true},
      target:{provider:"fixture",model:"fixture",destination:"offline",retention:"none"},
      timeoutMs:1000,approveCanonicalContext:()=>false,
      exchange:async(_,json)=>JSON.stringify(proposal(JSON.parse(json)))});
    const turns=[f.turn("exchange",fact),f.turn("legacy",instruction)];
    f.transcript(turns);
    f.enqueue(turns[0]!);
    expect(await drainTypedReview(f.opts(host.review!))).toBe("complete");
    f.enqueue(turns[1]!);
    await drainTypedReview(f.opts());
    const status=exchangeStatus(f.root);
    expect(status.reviewReserved).toBe(2);
    expect(status.unobserved).toBe(1);
    expect(status.byStage).toEqual([{stage:"review",outcome:"returned",count:1}]);
    expect(exchangeStatus(f.root)).toEqual(status);
  }finally{
    for(const [k,v] of prior)if(v===undefined)delete process.env[k];else process.env[k]=v;
    f.close();
  }
});

import { redactEvidenceForMemory } from "../../src/evidence";
import { holdRedactedSources, discardPendingPromotion } from "../../src/semantic-review-queue";

test("configured target cannot adopt a review-only job or leak a bound job to manual drain",async()=>{
 const f=fixture();
 try {
  const a=f.turn("legacy",fact), b=f.turn("bound",fact);
  f.transcript([a,b]);
  expect(f.enqueue(a)).toBe("queued");
  const bind=(turn:OriginalTurn,target:string)=>enqueueTypedReview(f.root,turn,f.projectId,now(),target);
  expect(bind(a,"a".repeat(64))).toBe("held");
  expect(bind(b,"a".repeat(64))).toBe("queued");
  expect(bind(b,"b".repeat(64))).toBe("held");
  expect(f.enqueue(b)).toBe("held");
  await drainTypedReview(f.opts());
  expect(await drainTypedReview(f.opts())).toBe("idle");
  expect(f.calls()).toBe(1);
 } finally { f.close(); }
});

test("privacy purge holds pending work without spending an assessment",()=>{
 const f=fixture();
 try {
  const t=f.turn("purge",fact);
  expect(f.enqueue(t)).toBe("queued");
  writeFileSync(f.paths.memory.evidence,JSON.stringify({
    id:"ev_purge",source_session_id:t.sessionId,source_turn_id:t.turnId,
    related_memory_ids:["mem_purge"],redaction_status:"none",source_summary:"fixture"
  })+"\n");
  redactEvidenceForMemory(f.root,"mem_purge");
  const status=typedReviewStatus(f.root);
  expect(status.reserved).toBe(0);
  expect(status.jobs).toMatchObject([{state:"held",reason:"source_redacted"}]);
  expect(holdRedactedSources(f.root)).toBe(0);
  expect(discardPendingPromotion(f.root,"unknown")).toBe(false);
 } finally { f.close(); }
});
