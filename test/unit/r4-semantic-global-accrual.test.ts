import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config";
import { ensureMemoryDirs } from "../../src/paths";
import { resolveProjectIdentity } from "../../src/profile";
import { type OriginalTurn, type SemanticProposition } from "../../src/semantic-assessment";
import { promoteSemanticTurnAutomatically } from "../../src/semantic-auto-promote";
import { listCandidates, replaceCandidates } from "../../src/inbox";
import { readEvidenceRecords } from "../../src/evidence";
import { readCanonicalGeneration } from "../../src/governance-generation";
import { loadActiveRecords } from "../../src/store";
import { curateInbox } from "../../src/curator";
import { applyPatch } from "../../src/patch";
import { verifyCandidateTranscriptSource } from "../../src/transcript-proof";
import { buildRetrievalContext } from "../../src/retriever";

const now = "2026-12-13T12:00:00.000Z";
const globalRule = "I prefer descriptive commit messages across all my projects.";
const projectRule = "For this project, always run the lapis integrity audit.";
const temp = "For today, skip the optional visual check.";
const original: OriginalTurn = { sessionId: "global-review-session", turnId: "global-review-turn",
  text: "🧪 An unrelated operational report. ".repeat(15) + [globalRule, projectRule, temp].join(" ") };
function p(quote: string, scope: SemanticProposition["scope"], extra: Partial<SemanticProposition> = {}): SemanticProposition {
  const start = original.text.indexOf(quote);
  return { start, end: start + quote.length, quote, scope,
    disposition: "durable", endorsement: "direct_user", duration: "standing", ...extra };
}
const g = p(globalRule, "global"), q = p(projectRule, "project");
function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), "pi-global-review-"));
  const root = join(tmp, "store"), project = join(tmp, "project"), other = join(tmp, "other"), sessions = join(tmp, "sessions");
  mkdirSync(project); mkdirSync(other); mkdirSync(sessions);
  const projectId = resolveProjectIdentity(project).project_id;
  const paths = ensureMemoryDirs(root);
  writeFileSync(paths.config, JSON.stringify({ ...defaultConfig, curator: { ...defaultConfig.curator, semanticAuto: "guarded-project" } }));
  const sessionFile = join(sessions, "session.jsonl");
  const transcript = (cwd: string) => writeFileSync(sessionFile, [
    JSON.stringify({ type: "session", id: original.sessionId, cwd }),
    JSON.stringify({ type: "message", id: original.turnId, message: { role: "user", content: [{ type: "text", text: original.text }] } }), "",
  ].join("\n"));
  transcript(project);
  const trustedTranscriptOptions = { trustedSessionDirs: [sessions] };
  let calls = 0;
  const run = (propositions: SemanticProposition[], next = propositions) => {
    let invocation = 0;
    return promoteSemanticTurnAutomatically({ root, original, projectId, now, trustedTranscriptOptions,
      adapter: { assess: async req => { calls++; return { version: 1, sourceHash: req.source.hash, outcome: "proposed", propositions: invocation++ === 0 ? propositions : next }; } } });
  };
  const curate = () => curateInbox(root, { mode: "supervised", now, trustedTranscriptOptions });
  return { root, project, other, projectId, trustedTranscriptOptions, transcript, run, curate, calls: () => calls,
    close: () => rmSync(tmp, { recursive: true, force: true }) };
}
describe("R4 global review accrual and scope integrity", () => {
  test("standalone global preference accrues once and is explicitly selectable with cross-project recall", async () => {
    const f = fixture();
    try {
      expect(await f.run([g])).toMatchObject({ candidates_created: 1, applied_ops: 0 });
      expect(f.calls()).toBe(1);
      const c = listCandidates(f.root)[0]!, ev = readEvidenceRecords(f.root)[0]!;
      expect(c.id).toMatch(/^cap_sem_global_/);
      expect(c.scope_targets?.[0]).toMatchObject({ type: "global" });
      expect(c.scope_targets?.[0]?.project).toBeUndefined();
      expect(c.capture_source?.version === 2 && c.capture_source.global_origin_project_id).toBe(f.projectId);
      expect(ev).toMatchObject({ scope_level: "global", durability_signal: "user_global", polarity: "supports" });
      expect(ev.scope_ref).toBeUndefined();
      expect(verifyCandidateTranscriptSource(c, ev, f.trustedTranscriptOptions).verified).toBe(true);
      expect(await f.run([g])).toMatchObject({ candidates_created: 0, applied_ops: 0 });
      expect(readEvidenceRecords(f.root)).toHaveLength(1);
      const patch = f.curate();
      const op = patch.ops[0]!;
      expect(op.record?.scope).toEqual({ type: "global" });
      expect(op.default_selected).toBe(false);
      const receipt = applyPatch(f.root, patch, { now, selectedOpIds: [op.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(receipt.applied_ops).toEqual([op.op_id]);
      expect(readCanonicalGeneration(f.root)).toBe(1);
      expect(loadActiveRecords(f.root)[0]?.scope.type).toBe("global");
      const recall = await buildRetrievalContext(f.root, { cwd: f.other, today: "2026-12-14", threadId: "other-session",
        prompt: "How should I write my commit messages?", useQmd: false });
      expect(recall.markdown).toContain(globalRule);
    } finally { f.close(); }
  });
  test("mixed global and project scopes persist separately, without temporary accrual or automatic writes", async () => {
    const f = fixture();
    try {
      const r = await f.run([g, q, p(temp, "session", { disposition: "temporary", duration: "bounded" })]);
      expect(r).toMatchObject({ candidates_created: 2, applied_ops: 0 });
      expect(listCandidates(f.root).map(c => c.scope_targets?.[0]?.type)).toEqual(["global", "project"]);
      expect(readEvidenceRecords(f.root)).toHaveLength(2);
      expect(readCanonicalGeneration(f.root)).toBe(0);
      expect((await f.run([q])).applied_ops).toBe(0);
    } finally { f.close(); }
  });
  test("global-to-project reinterpretation cannot create a second exact-span candidate", async () => {
    const f = fixture();
    try {
      await f.run([g]);
      expect(await f.run([{ ...g, scope: "project" }])).toMatchObject({ candidates_created: 0, applied_ops: 0 });
      expect(listCandidates(f.root)).toHaveLength(1);
      expect(readEvidenceRecords(f.root)).toHaveLength(1);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("project-to-global reassessment leaves original identity and durable automatic hold", async () => {
    const f = fixture();
    try {
      expect((await f.run([q])).reason).toBe("semantic_partial_turn_requires_review");
      await f.run([{ ...q, scope: "global" }]);
      expect(listCandidates(f.root)).toHaveLength(1);
      expect(readEvidenceRecords(f.root).filter(e => e.polarity === "supports")).toHaveLength(1);
      expect(readEvidenceRecords(f.root).some(e => e.id.startsWith("ev_sem_review_turn_"))).toBe(true);
      expect((await f.run([q])).applied_ops).toBe(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("global source proof checks the independently resolved origin project", async () => {
    const f = fixture();
    try {
      await f.run([g]);
      const patch = f.curate(), op = patch.ops[0]!;
      f.transcript(f.other);
      const c = listCandidates(f.root)[0]!, ev = readEvidenceRecords(f.root)[0]!;
      expect(verifyCandidateTranscriptSource(c, ev, f.trustedTranscriptOptions).verified).toBe(false);
      expect(applyPatch(f.root, patch, { now, selectedOpIds: [op.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions }).applied_ops).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("edited scope and forged auto selection cannot authorize global evidence", async () => {
    const f = fixture();
    try {
      await f.run([g]);
      const patch = f.curate(), op = patch.ops[0]!;
      const forged = { ...patch, patch_id: patch.patch_id + "_auto", mode: "auto" as const, ops: [{ ...op, default_selected: true }] };
      expect(applyPatch(f.root, forged, { now, selectedOpIds: [op.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions }).applied_ops).toHaveLength(0);
      const edited = { ...patch, patch_id: patch.patch_id + "_scope",
        ops: [{ ...op, record: { ...op.record!, scope: { type: "project" as const, project: f.projectId } } }] };
      expect(applyPatch(f.root, edited, { now, selectedOpIds: [op.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions }).applied_ops).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("orphan global evidence recovers once and global scope metadata cannot be downgraded", async () => {
    const f = fixture();
    try {
      await f.run([g]);
      const ev = readEvidenceRecords(f.root)[0]!;
      replaceCandidates(f.root, []);
      expect((await f.run([g])).candidates_created).toBe(1);
      expect(readEvidenceRecords(f.root)).toEqual([ev]);
      const c = listCandidates(f.root)[0]!;
      expect(verifyCandidateTranscriptSource({ ...c, scope_targets: [{ type: "project", project: f.projectId, confidence: 1, basis: [] }] }, ev, f.trustedTranscriptOptions).verified).toBe(false);
    } finally { f.close(); }
  });
  test("bounded, reported and uncertain global propositions do not accrue", async () => {
    const f = fixture();
    try {
      for (const props of [[{ ...g, duration: "bounded" as const }], [{ ...g, endorsement: "reported" as const }], [{ ...g, disposition: "uncertain" as const }]]) {
        expect((await f.run(props)).candidates_created).toBe(0);
      }
      expect(listCandidates(f.root)).toHaveLength(0);
      expect(readEvidenceRecords(f.root)).toHaveLength(0);
    } finally { f.close(); }
  });
});
