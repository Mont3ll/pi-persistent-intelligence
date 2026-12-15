import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config";
import { ensureMemoryDirs } from "../../src/paths";
import { promoteSemanticTurnAutomatically } from "../../src/semantic-auto-promote";
import { listCandidates } from "../../src/inbox";
import { readEvidenceRecords } from "../../src/evidence";
import { loadActiveRecords } from "../../src/store";
import { readCanonicalGeneration } from "../../src/governance-generation";
import { buildRetrievalContext } from "../../src/retriever";
import { resolveProjectIdentity } from "../../src/profile";
import { curateInbox } from "../../src/curator";
import { applyPatch } from "../../src/patch";
import { semanticRequest, validateSemanticProposal } from "../../src/semantic-assessment";
import { planSemanticCapture } from "../../src/semantic-capture-plan";
import { issueSemanticAutoPermit } from "../../src/semantic-auto-permit";
import { semanticAutoCurrentStateAllowsNewAdd } from "../../src/semantic-auto-current-state";
import { semanticCandidateCoversWholeTurn } from "../../src/semantic-source-binding";
import type { MemoryPatch } from "../../src/types";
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

  test("prior partial evidence blocks later full-turn singleton reinterpretation",async()=>{
    const source={...original,text:instruction+" For today, skip the optional visual check."};
    const f=fixture(true,source);
    try{
      const req=semanticRequest(source);
      const raw={...assessed(),sourceHash:req.source.hash};
      const first=adapterFor(()=>raw);
      const options={root:f.root,original:source,projectId:f.projectId,now,
        trustedTranscriptOptions:{trustedSessionDirs:[f.sessions]}};
      expect((await promoteSemanticTurnAutomatically({...options,adapter:first.adapter})).reason).toBe("semantic_partial_turn_requires_review");
      const whole=adapterFor(()=>({...raw,propositions:[{...raw.propositions[0]!,quote:source.text,end:source.text.length}]}));
      const result=await promoteSemanticTurnAutomatically({...options,adapter:whole.adapter});
      expect(result.applied_ops).toBe(0);
      expect(whole.calls()).toBe(1);
      expect(readCanonicalGeneration(f.root)).toBe(0);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
      const candidate=listCandidates(f.root).find(c=>c.text===source.text)!;
      expect(candidate).toBeDefined();
      expect(semanticCandidateCoversWholeTurn(candidate)).toBe(true);
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root,candidate)).toBe(false);
    }finally{rmSync(f.tmp,{recursive:true,force:true});}
  });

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
