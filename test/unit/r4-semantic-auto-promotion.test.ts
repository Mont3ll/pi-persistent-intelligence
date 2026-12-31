import { acquireGovernanceWriterLock, readGovernanceWriterLock } from "../../src/governance-writer-lock";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config";
import { ensureMemoryDirs } from "../../src/paths";
import { promoteHybridProjectInstruction, promoteSemanticTurnAutomatically } from "../../src/semantic-auto-promote";
import { listCandidates, replaceCandidates } from "../../src/inbox";
import { readEvidenceRecords } from "../../src/evidence";
import { loadActiveRecords } from "../../src/store";
import { readCanonicalGeneration } from "../../src/governance-generation";
import { buildRetrievalContext } from "../../src/retriever";
import { resolveProjectIdentity } from "../../src/profile";
import { curateInbox } from "../../src/curator";
import { applyPatch } from "../../src/patch";
import { semanticRequest, validateSemanticProposal } from "../../src/semantic-assessment";
import { planSemanticCapture } from "../../src/semantic-capture-plan";
import { issueSemanticAutoPermit, permitsSemanticAutoOperation } from "../../src/semantic-auto-permit";
import { semanticAutoCurrentStateAllowsNewAdd } from "../../src/semantic-auto-current-state";
import { semanticCandidateCoversWholeTurn, semanticTurnHasPartialEvidence, semanticTurnHasReviewEvidence, semanticEvidenceId } from "../../src/semantic-source-binding";
import { materializeSemanticCaptureCandidates } from "../../src/semantic-capture-materialize";
import { scoreMemoryWorth } from "../../src/memory-worth";
import { verifyCandidateTranscriptSource } from "../../src/transcript-proof";
import type { CaptureCandidate, MemoryPatch } from "../../src/types";
import type { SemanticAdapter, OriginalTurn, SemanticRequest } from "../../src/semantic-assessment";

const now = "2026-11-08T10:00:00.000Z";
const instruction = "For this project, always run the lapis release integrity check.";
const original: OriginalTurn = {
  sessionId: "session-semantic-auto", turnId: "entry-semantic-auto-A",
  text: instruction,
};

function fixture(enabled: boolean, source: OriginalTurn = original) {
  const tmp = mkdtempSync(join(tmpdir(), "pi-sem-auto-"));
  const root = join(tmp, "store"), project = join(tmp, "project"), sessions = join(tmp, "sessions");
  mkdirSync(project, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const projectId = resolveProjectIdentity(project).project_id;
  const storePaths = ensureMemoryDirs(root);
  writeFileSync(storePaths.config, JSON.stringify({
    ...defaultConfig, curator: { ...defaultConfig.curator,
      semanticAuto: enabled ? "guarded-project" : "off" },
  }));
  const sessionFile = join(sessions, "session.jsonl");
  writeFileSync(sessionFile, [
    JSON.stringify({ type: "session", id: source.sessionId, cwd: project }),
    JSON.stringify({ type: "message", id: source.turnId,
      message: { role: "user", content: [{ type: "text", text: source.text }] } }),
    "",
  ].join("\n"));
  return { tmp, root, project, projectId, sessions, sessionFile };
}

function assessed(endorsement = "direct_user", duration = "standing", disposition = "durable") {
  const start = original.text.indexOf(instruction);
  return {
    version: 1, sourceHash: createHash("sha256").update(original.text).digest("hex"),
    outcome: "proposed",
    propositions: [{
      start, end: start + instruction.length, quote: instruction,
      disposition, endorsement, duration, scope: "project",
    }],
  };
}

function adapterFor(
  response: (req: SemanticRequest, count: number) => unknown = () => assessed(),
): { adapter: SemanticAdapter; calls: () => number } {
  let n = 0;
  return { adapter: { assess: async (req) => response(req, ++n) }, calls: () => n };
}

describe("R4 opt-in semantic auto L2 guarded end-to-end (isolated stores)", () => {
  test("disabled means no model inference, candidates or L2 changes", async () => {
    const f = fixture(false), a = adapterFor();
    try {
      const result = await promoteSemanticTurnAutomatically({
        root: f.root, projectId: f.projectId, original, now,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, adapter: a.adapter,
      });
      expect(result.status).toBe("disabled");
      expect(a.calls()).toBe(0);
      expect(listCandidates(f.root)).toHaveLength(0);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  test("one whole-turn directly endorsed project rule automatically applies once with source proof", async () => {
    const f = fixture(true), a = adapterFor();
    try {
      const run = () => promoteSemanticTurnAutomatically({
        root: f.root, projectId: f.projectId, original, now,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, adapter: a.adapter,
      });
      const result = await run();
      expect(a.calls()).toBe(2);
      expect(result).toMatchObject({ status: "applied", candidates_created: 1, applied_ops: 1 });
      expect(result.receipt?.applied_ops).toHaveLength(1);
      expect(listCandidates(f.root)).toHaveLength(1);
      expect(listCandidates(f.root)[0]?.capture_source?.version).toBe(2);
      expect(readEvidenceRecords(f.root)).toHaveLength(1);
      expect(loadActiveRecords(f.root)).toHaveLength(1);
      expect(loadActiveRecords(f.root)[0]?.statement).toBe(instruction);
      expect(readCanonicalGeneration(f.root)).toBe(1);

      // Simulate a different session, without reusing the original message.
      const recall = await buildRetrievalContext(f.root, {
        cwd: f.project, today: "2026-11-09",
        threadId: "session-after-automatic-promotion",
        prompt: "Before the next release, what lapis integrity check should we perform?",
        useQmd: false,
      });
      expect(recall.selectedMemory.some(item => item.statement === instruction)).toBe(true);
      expect(recall.markdown).toContain(instruction);

      const repeated = await run();
      expect(repeated.applied_ops).toBe(0);
      expect(readEvidenceRecords(f.root)).toHaveLength(1);
      expect(loadActiveRecords(f.root)).toHaveLength(1);
      expect(readCanonicalGeneration(f.root)).toBe(1);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  for (const text of [
    "🧪 " + "An operational report. ".repeat(16) + instruction,
    "I am quoting this, not adopting it: " + instruction,
    instruction + " For today only, skip it.",
    " " + instruction,
    instruction + "\n",
  ]) {
    test("exact subspan accrues once but never receives automatic authority: " + JSON.stringify(text), async () => {
      const source = {...original,text};
      const f=fixture(true,source);
      try {
        const start=text.indexOf(instruction);
        const raw={...assessed(),sourceHash:semanticRequest(source).source.hash,
          propositions:[{...assessed().propositions[0]!,start,end:start+instruction.length}]};
        const a=adapterFor(()=>raw);
        const options={root:f.root,projectId:f.projectId,original:source,now,
          trustedTranscriptOptions:{trustedSessionDirs:[f.sessions]},adapter:a.adapter};
        const result=await promoteSemanticTurnAutomatically(options);
        expect(result).toMatchObject({status:"candidate_created",reason:"semantic_partial_turn_requires_review",applied_ops:0,candidates_created:1});
        expect(a.calls()).toBe(1);
        const candidate=listCandidates(f.root)[0]!;
        const evidence=readEvidenceRecords(f.root)[0]!;
        expect(candidate.promotion_eligibility).toBe("review_only");
        expect(semanticCandidateCoversWholeTurn(candidate)).toBe(false);
        expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
        if(candidate.capture_source?.version!==2)throw Error("expected_v2_source");
        expect(semanticCandidateCoversWholeTurn({...candidate,capture_source:{...candidate.capture_source,
          proposition_start:0,proposition_end:candidate.text.length,original_character_count:candidate.text.length}})).toBe(false);
        expect((await promoteSemanticTurnAutomatically(options)).applied_ops).toBe(0);
        expect(readEvidenceRecords(f.root)).toHaveLength(1);
        const req=semanticRequest(source);
        const plan=planSemanticCapture(source,validateSemanticProposal(req,raw),f.projectId);
        const supervised=curateInbox(f.root,{now,mode:"supervised",minEvidenceCount:1,
          trustedTranscriptOptions:options.trustedTranscriptOptions});
        const selected=supervised.ops[0]!;
        expect(selected).toBeDefined();
        expect(selected.default_selected).toBe(false);
        const op={...selected,default_selected:true};
        const patch:MemoryPatch={...supervised,patch_id:supervised.patch_id+"_forged_partial",mode:"auto",ops:[op]};
        expect(issueSemanticAutoPermit({original:source,first:plan,second:plan,candidate,evidence,
          projectId:f.projectId,proposalGeneration:0,patch,op})).toBeNull();
        expect(applyPatch(f.root,patch,{now,selectedOpIds:[op.op_id],expectedGeneration:0,
          trustedTranscriptOptions:options.trustedTranscriptOptions}).applied_ops).toHaveLength(0);
        expect(readCanonicalGeneration(f.root)).toBe(0);
        expect(loadActiveRecords(f.root)).toHaveLength(0);
        // Only explicitly authorized benign partial fixture demonstrates a
        // supervised write. Negative quoted/temporary cases must never write.
        if(text.startsWith("🧪")) {
          const receipt=applyPatch(f.root,supervised,{now,selectedOpIds:[selected.op_id],
            trustedTranscriptOptions:options.trustedTranscriptOptions});
          expect(receipt.applied_ops).toEqual([selected.op_id]);
          expect(readCanonicalGeneration(f.root)).toBe(1);
          expect(loadActiveRecords(f.root)[0]?.statement).toBe(instruction);
        }
      } finally {rmSync(f.tmp,{recursive:true,force:true});}
    });
  }

  test("a full-turn first assessment followed by mixed assessment retains review evidence and never writes",async()=>{
    const sibling="For this project, always keep schema migrations reversible.";
    const source={...original,text:instruction+" "+sibling};
    const f=fixture(true,source);
    try {
      const req=semanticRequest(source), raw={...assessed(),sourceHash:req.source.hash};
      const whole={...raw.propositions[0]!,end:source.text.length,quote:source.text};
      const split=[raw.propositions[0]!,{...raw.propositions[0]!,start:instruction.length+1,end:source.text.length,quote:sibling}];
      const a=adapterFor((_req,n)=>({...raw,propositions:n===1?[whole]:split}));
      const options={root:f.root,projectId:f.projectId,original:source,now,
        trustedTranscriptOptions:{trustedSessionDirs:[f.sessions]},adapter:a.adapter};
      const result=await promoteSemanticTurnAutomatically(options);
      expect(a.calls()).toBe(2);
      expect(result.reason).toBe("fresh_semantic_review_disagreed");
      expect(result.applied_ops).toBe(0);
      expect(listCandidates(f.root).map(c=>c.text)).toEqual([source.text,instruction,sibling]);
      expect(readEvidenceRecords(f.root).filter(e=>e.id.startsWith("ev_sem_review_"))).toHaveLength(2);
      expect(readCanonicalGeneration(f.root)).toBe(0);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
      const replay=adapterFor(()=>({...raw,propositions:[whole]}));
      expect((await promoteSemanticTurnAutomatically({...options,adapter:replay.adapter})).applied_ops).toBe(0);
      expect(replay.calls()).toBe(1);
    } finally {rmSync(f.tmp,{recursive:true,force:true});}
  });

  test("temporary combined turn remains screened by existing memory-worth policy",async()=>{
    const source={...original,text:instruction+" For today, skip the optional visual check."};
    const f=fixture(true,source);
    try{
      const worth=scoreMemoryWorth({observation:source.text,explicitUserRequest:true,
        durability:"project",scope:f.projectId,evidenceStrength:0.9,operationalImpact:0.8});
      expect(worth.decision).toBe("daily_only");
      expect(worth.reasons).toContain("temporary_or_ephemeral");
      const raw={...assessed(),sourceHash:semanticRequest(source).source.hash,
        propositions:[{...assessed().propositions[0]!,quote:source.text,end:source.text.length}]};
      const a=adapterFor(()=>raw);
      const result=await promoteSemanticTurnAutomatically({root:f.root,original:source,projectId:f.projectId,now,
        trustedTranscriptOptions:{trustedSessionDirs:[f.sessions]},adapter:a.adapter});
      expect(result.reason).toBe("semantic_candidate_not_materialized");
      expect(a.calls()).toBe(1);
      expect(listCandidates(f.root)).toHaveLength(0);
      expect(readEvidenceRecords(f.root)).toHaveLength(0);
      expect(result.applied_ops).toBe(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    }finally{rmSync(f.tmp,{recursive:true,force:true});}
  });

  test("prior partial evidence blocks later full-turn singleton reinterpretation",async()=>{
    // Two standing clauses avoid the unrelated temporary-content worth hold.
    const source={...original,text:instruction+" For this project, always keep schema migrations reversible."};
    const f=fixture(true,source);
    try{
      const req=semanticRequest(source);
      const raw={...assessed(),sourceHash:req.source.hash};
      const first=adapterFor(()=>raw);
      const options={root:f.root,original:source,projectId:f.projectId,now,
        trustedTranscriptOptions:{trustedSessionDirs:[f.sessions]}};
      expect((await promoteSemanticTurnAutomatically({...options,adapter:first.adapter})).reason).toBe("semantic_partial_turn_requires_review");
      const prior=listCandidates(f.root)[0]!, priorEvidence=readEvidenceRecords(f.root)[0]!;
      expect(prior.text).toBe(instruction);
      // The unchanged materializer naturally generates the pre-fence singleton
      // evidence format. No row is deleted, rewritten or fabricated.
      expect(priorEvidence.id).toBe(semanticEvidenceId(prior.id,req.source.hash,0,instruction.length));
      expect(priorEvidence.notes).toBe("capture_evidence_semantic_v1");
      expect(semanticTurnHasPartialEvidence([priorEvidence],source.sessionId,source.turnId,req.source.hash)).toBe(true);
      expect(semanticTurnHasReviewEvidence([priorEvidence],source.sessionId,source.turnId,req.source.hash)).toBe(false);
      const whole=adapterFor(()=>({...raw,propositions:[{...raw.propositions[0]!,quote:source.text,end:source.text.length}]}));
      const result=await promoteSemanticTurnAutomatically({...options,adapter:whole.adapter});
      expect(result).toMatchObject({status:"candidate_created",reason:"canonical_match_or_verification_requires_review",
        candidates_created:1,applied_ops:0});
      expect(whole.calls()).toBe(1);
      expect(readCanonicalGeneration(f.root)).toBe(0);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
      const candidate=listCandidates(f.root).find(c=>c.text===source.text)!;
      expect(candidate).toBeDefined();
      expect(semanticCandidateCoversWholeTurn(candidate)).toBe(true);
      const rows=readEvidenceRecords(f.root);
      expect(rows).toHaveLength(2);
      expect(rows.find(e=>e.id===priorEvidence.id)).toEqual(priorEvidence);
      expect(semanticTurnHasReviewEvidence(rows,source.sessionId,source.turnId,req.source.hash)).toBe(false);
      expect(verifyCandidateTranscriptSource(candidate,rows.find(e=>e.id===candidate.evidence_refs[0])!,
        options.trustedTranscriptOptions).verified).toBe(true);
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
    }finally{rmSync(f.tmp,{recursive:true,force:true});}
  });

  test("new partial evidence revokes current-state eligibility even for a previously genuine whole-turn permit",()=>{
    const source={...original,text:instruction+" For this project, always keep schema migrations reversible."};
    const f=fixture(true,source);
    try{
      const req=semanticRequest(source), hash=req.source.hash;
      const partial={...assessed(),sourceHash:hash};
      const whole={...partial,propositions:[{...partial.propositions[0]!,quote:source.text,end:source.text.length}]};
      const plan=planSemanticCapture(source,validateSemanticProposal(req,whole),f.projectId);
      const partialPlan=planSemanticCapture(source,validateSemanticProposal(req,partial),f.projectId);
      expect(materializeSemanticCaptureCandidates(f.root,source,plan,f.projectId,now).created).toBe(1);
      const candidate=listCandidates(f.root)[0]!, evidence=readEvidenceRecords(f.root)[0]!;
      expect(semanticCandidateCoversWholeTurn(candidate)).toBe(true);
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(true);
      const trustedTranscriptOptions={trustedSessionDirs:[f.sessions]};
      const supervised=curateInbox(f.root,{now,mode:"supervised",minEvidenceCount:1,trustedTranscriptOptions});
      const op={...supervised.ops.find(o=>o.candidate_id===candidate.id)!,default_selected:true};
      expect(op.record?.statement).toBe(source.text);
      const patch:MemoryPatch={...supervised,patch_id:supervised.patch_id+"_issued_before_partial",mode:"auto",ops:[op]};
      const permit=issueSemanticAutoPermit({original:source,first:plan,second:plan,candidate,evidence,
        projectId:f.projectId,proposalGeneration:0,patch,op});
      if(!permit)throw Error("expected_genuine_permit");
      expect(permitsSemanticAutoOperation(permit,op,candidate,0)).toBe(true);
      expect(materializeSemanticCaptureCandidates(f.root,source,partialPlan,f.projectId,now).created).toBe(1);
      const rows=readEvidenceRecords(f.root);
      expect(rows).toHaveLength(2);
      expect(rows.find(e=>e.id===evidence.id)).toEqual(evidence);
      expect(semanticTurnHasReviewEvidence(rows,source.sessionId,source.turnId,hash)).toBe(false);
      expect(semanticTurnHasPartialEvidence(rows,source.sessionId,source.turnId,hash)).toBe(true);
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
      expect(permitsSemanticAutoOperation(permit,op,candidate,0)).toBe(true);
      const receipt=applyPatch(f.root,patch,{now,selectedOpIds:[op.op_id],expectedGeneration:0,
        semanticAutoPermit:permit,trustedTranscriptOptions});
      expect(receipt.applied_ops).toHaveLength(0);
      expect(receipt.skipped_ops.some(x=>x.reason==="capture_policy_hold")).toBe(true);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
      expect(readEvidenceRecords(f.root)).toEqual(rows);
    }finally{rmSync(f.tmp,{recursive:true,force:true});}
  });

  type SourceV2=Extract<NonNullable<CaptureCandidate["capture_source"]>,{version:2}>;
  const mutations: {name:string;change:(source:SourceV2)=>SourceV2;text?:string}[]=[
    {name:"start offset",change:s=>({...s,proposition_start:1})},
    {name:"end offset",change:s=>({...s,proposition_end:s.proposition_end-1})},
    {name:"original length",change:s=>({...s,original_character_count:s.original_character_count+1})},
    {name:"excerpt length",change:s=>({...s,persisted_excerpt_character_count:s.persisted_excerpt_character_count-1})},
    {name:"original hash",change:s=>({...s,original_message_sha256:"0".repeat(64)})},
    {name:"text",change:s=>s,text:instruction.replace("lapis","amber")},
    {name:"turn identity",change:s=>({...s,turn_id:"different-turn"})},
    {name:"session identity",change:s=>({...s,session_id:"different-session"})},
    {name:"coherent shortened source forgery",text:instruction.slice(0,-1),change:s=>({
      ...s,proposition_end:instruction.length-1,original_character_count:instruction.length-1,
      persisted_excerpt_character_count:instruction.length-1,
      original_message_sha256:createHash("sha256").update(instruction.slice(0,-1)).digest("hex"),
    })},
  ];
  for(const mutation of mutations){
    test("genuine whole-turn permit cannot authorize changed "+mutation.name,()=>{
      const f=fixture(true);
      try{
        const req=semanticRequest(original);
        const plan=planSemanticCapture(original,validateSemanticProposal(req,assessed()),f.projectId);
        expect(materializeSemanticCaptureCandidates(f.root,original,plan,f.projectId,now).created).toBe(1);
        const candidate=listCandidates(f.root)[0]!, evidence=readEvidenceRecords(f.root)[0]!;
        if(candidate.capture_source?.version!==2)throw Error("expected_v2_source");
        const trustedTranscriptOptions={trustedSessionDirs:[f.sessions]};
        expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(true);
        const supervised=curateInbox(f.root,{now,mode:"supervised",minEvidenceCount:1,trustedTranscriptOptions});
        const op={...supervised.ops.find(o=>o.candidate_id===candidate.id)!,default_selected:true};
        expect(op.record?.statement).toBe(instruction);
        const patch:MemoryPatch={...supervised,patch_id:supervised.patch_id+"_mutation",mode:"auto",ops:[op]};
        const input={original,first:plan,second:plan,candidate,evidence,projectId:f.projectId,
          proposalGeneration:0,patch,op};
        const permit=issueSemanticAutoPermit(input);
        if(!permit)throw Error("expected_genuine_permit");
        expect(permitsSemanticAutoOperation(permit,op,candidate,0)).toBe(true);
        const changed:CaptureCandidate={...candidate,text:mutation.text??candidate.text,
          capture_source:mutation.change(candidate.capture_source)};
        expect(issueSemanticAutoPermit({...input,candidate:changed})).toBeNull();
        expect(permitsSemanticAutoOperation(permit,op,changed,0)).toBe(false);
        replaceCandidates(f.root,[changed]);
        expect(listCandidates(f.root)[0]).toEqual(changed);
        const receipt=applyPatch(f.root,patch,{now,selectedOpIds:[op.op_id],expectedGeneration:0,
          semanticAutoPermit:permit,trustedTranscriptOptions});
        expect(receipt.applied_ops).toHaveLength(0);
        expect(loadActiveRecords(f.root)).toHaveLength(0);
        expect(readCanonicalGeneration(f.root)).toBe(0);
        expect(readEvidenceRecords(f.root)).toEqual([evidence]);
      }finally{rmSync(f.tmp,{recursive:true,force:true});}
    });
  }

  for (const variant of [
    { name: "temporary", endorsement: "direct_user", duration: "bounded", disposition: "temporary" },
    { name: "quoted", endorsement: "quoted", duration: "standing", disposition: "durable" },
    { name: "reported", endorsement: "reported", duration: "standing", disposition: "durable" },
    { name: "unknown duration", endorsement: "direct_user", duration: "unknown", disposition: "durable" },
  ]) {
    test("negative semantic " + variant.name + " never writes L2", async () => {
      const f = fixture(true), a = adapterFor(() =>
        assessed(variant.endorsement, variant.duration, variant.disposition));
      try {
        const result = await promoteSemanticTurnAutomatically({
          root: f.root, projectId: f.projectId, original, now,
          trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, adapter: a.adapter,
        });
        expect(result.applied_ops).toBe(0);
        expect(readCanonicalGeneration(f.root)).toBe(0);
        expect(loadActiveRecords(f.root)).toHaveLength(0);
      } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    });
  }

  test("second assessment disagreement retains review-only candidate, never writes", async () => {
    const f = fixture(true), a = adapterFor((_req, count) =>
      count === 1 ? assessed() : assessed("quoted"));
    try {
      const result = await promoteSemanticTurnAutomatically({
        root: f.root, projectId: f.projectId, original, now,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, adapter: a.adapter,
      });
      expect(result.applied_ops).toBe(0);
      expect(result.candidates_created).toBe(1);
      expect(listCandidates(f.root)[0]?.promotion_eligibility).toBe("review_only");
      expect(loadActiveRecords(f.root)).toHaveLength(0);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  test("missing original transcript cannot auto-promote even if model claims durable", async () => {
    const f = fixture(true), a = adapterFor();
    try {
      writeFileSync(f.sessionFile, [
        JSON.stringify({ type: "session", id: original.sessionId, cwd: f.project }),
        JSON.stringify({ type: "message", id: "other-turn",
          message: { role: "user", content: [{ type: "text", text: original.text }] } }),
        "",
      ].join("\n"));
      const result = await promoteSemanticTurnAutomatically({
        root: f.root, projectId: f.projectId, original, now,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, adapter: a.adapter,
      });
      expect(result.applied_ops).toBe(0);
      expect(listCandidates(f.root)).toHaveLength(1);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  test("a forged auto-curator patch without ephemeral authorization is still held", async () => {
    const f = fixture(true);
    try {
      const a = adapterFor((_req, count) => count === 1 ? assessed() : assessed("quoted"));
      await promoteSemanticTurnAutomatically({
        root: f.root, projectId: f.projectId, original, now,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] }, adapter: a.adapter,
      });
      const proposal = curateInbox(f.root, {
        now, mode: "supervised",
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
      });
      expect(proposal.ops).toHaveLength(1);
      const auto = { ...proposal, patch_id: proposal.patch_id + "_forged",
        mode: "auto" as const, ops: proposal.ops.map(op => ({ ...op, default_selected: true })) };
      const receipt = applyPatch(f.root, auto, {
        now, selectedOpIds: [auto.ops[0]!.op_id],
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
      });
      expect(receipt.applied_ops).toHaveLength(0);
      expect(receipt.skipped_ops.some(s => s.reason === "capture_policy_hold")).toBe(true);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
});

describe("hybrid project instruction governance", () => {
  for (const scenario of ["agree", "fact", "task", "disagree", "revoked", "missing", "invalid", "disabled"]) {
    test(scenario, async () => {
      const f = fixture(scenario !== "disabled"), legacy = adapterFor();
      let approved = true;
      const typed = (kind: string) => {
        const { start, end, ...p } = assessed().propositions[0]!;
        return { ...assessed(), propositions: [{ ...p, kind }] };
      };
      const primary = adapterFor(() => scenario === "invalid" ? {} :
        typed(scenario === "fact" || scenario === "task" ? scenario : "instruction"));
      const confirmation = adapterFor(() => {
        if (scenario === "revoked") approved = false;
        return typed(scenario === "disagree" ? "fact" : "instruction");
      });
      try {
        if (scenario === "missing") rmSync(f.sessionFile);
        const result = await promoteHybridProjectInstruction({
          root: f.root, projectId: f.projectId, now, original, adapter: legacy.adapter,
          trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
          stillApproved: () => approved, typedPrimary: primary.adapter, typedConfirmation: confirmation.adapter,
          canonicalContextAdapter: { assess: async () => { throw new Error("expected empty context"); } },
        });
        const success = scenario === "agree";
        const skipped = scenario === "disabled" || scenario === "missing";
        expect(primary.calls()).toBe(skipped ? 0 : 1);
        expect(confirmation.calls()).toBe(["agree", "revoked", "disagree"].includes(scenario) ? 1 : 0);
        expect(legacy.calls()).toBe(success ? 2 : 0);
        if (!success) expect(listCandidates(f.root)).toHaveLength(0);
        expect(result.applied_ops).toBe(success ? 1 : 0);
        expect(loadActiveRecords(f.root)).toHaveLength(success ? 1 : 0);
        expect(readCanonicalGeneration(f.root)).toBe(success ? 1 : 0);
        if (scenario === "revoked") expect(result.reason).toBe("hybrid_state_changed");
      } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    });
  }
});

test("hybrid apply reports writer contention and preserves the other writer's lock", async () => {
  const f = fixture(true);
  const lock = acquireGovernanceWriterLock(f.root, { transactionId: "competing_writer", now });
  const typed = () => adapterFor(() => {
    const { start, end, ...p } = assessed().propositions[0]!;
    return { ...assessed(), propositions: [{ ...p, kind: "instruction" }] };
  }).adapter;
  const legacy = adapterFor();
  try {
    const result = await promoteHybridProjectInstruction({
      root: f.root, projectId: f.projectId, now, original, adapter: legacy.adapter,
      trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
      stillApproved: () => true, typedPrimary: typed(), typedConfirmation: typed(),
      canonicalContextAdapter: { assess: async () => { throw new Error("expected empty context"); } },
    });
    expect(result).toMatchObject({ status: "candidate_created", reason: "hybrid_writer_busy",
      candidates_created: 1, applied_ops: 0 });
    expect(result.receipt).toBeUndefined();
    expect(legacy.calls()).toBe(2);
    expect(readGovernanceWriterLock(f.root)?.transaction_id).toBe("competing_writer");
    expect(loadActiveRecords(f.root)).toHaveLength(0);
    expect(readCanonicalGeneration(f.root)).toBe(0);
    expect(listCandidates(f.root)).toHaveLength(1);
  } finally {
    lock.release();
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

for (const order of ["valid-first", "conflict-first", "identical"]) {
  test("automatic apply rejects duplicate source evidence after permit issuance: " + order, () => {
      const f=fixture(true);
      try{
        const req=semanticRequest(original);
        const plan=planSemanticCapture(original,validateSemanticProposal(req,assessed()),f.projectId);
        expect(materializeSemanticCaptureCandidates(f.root,original,plan,f.projectId,now).created).toBe(1);
        const candidate=listCandidates(f.root)[0]!, evidence=readEvidenceRecords(f.root)[0]!;
        if(candidate.capture_source?.version!==2)throw Error("expected_v2_source");
        const trustedTranscriptOptions={trustedSessionDirs:[f.sessions]};
        expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(true);
        const supervised=curateInbox(f.root,{now,mode:"supervised",minEvidenceCount:1,trustedTranscriptOptions});
        const op={...supervised.ops.find(o=>o.candidate_id===candidate.id)!,default_selected:true};
        expect(op.record?.statement).toBe(instruction);
        const patch:MemoryPatch={...supervised,patch_id:supervised.patch_id+"_mutation",mode:"auto",ops:[op]};
        const input={original,first:plan,second:plan,candidate,evidence,projectId:f.projectId,
          proposalGeneration:0,patch,op};
        const permit=issueSemanticAutoPermit(input);
        if(!permit)throw Error("expected_genuine_permit");
        expect(permitsSemanticAutoOperation(permit,op,candidate,0)).toBe(true);
        const duplicate = order === "identical" ? evidence : { ...evidence, source_turn_id: "foreign-turn" };
        const rows = order === "conflict-first" ? [duplicate, evidence] : [evidence, duplicate];
        writeFileSync(ensureMemoryDirs(f.root).memory.evidence, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
        expect(readEvidenceRecords(f.root)).toHaveLength(2);
        expect(semanticAutoCurrentStateAllowsNewAdd(f.root, candidate)).toBe(false);
        const receipt = applyPatch(f.root, patch, { now, selectedOpIds: [op.op_id],
          expectedGeneration: 0, semanticAutoPermit: permit, trustedTranscriptOptions });
        expect(receipt.applied_ops).toHaveLength(0);
        expect(loadActiveRecords(f.root)).toHaveLength(0);
        expect(readCanonicalGeneration(f.root)).toBe(0);
        expect(readEvidenceRecords(f.root)).toEqual(rows);
      } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
}
