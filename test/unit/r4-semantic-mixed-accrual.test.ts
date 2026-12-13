import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config";
import { ensureMemoryDirs } from "../../src/paths";
import { resolveProjectIdentity } from "../../src/profile";
import { semanticRequest, type OriginalTurn, type SemanticProposition } from "../../src/semantic-assessment";
import { promoteSemanticTurnAutomatically } from "../../src/semantic-auto-promote";
import { listCandidates, replaceCandidates } from "../../src/inbox";
import { readEvidenceRecords } from "../../src/evidence";
import { writeJsonl } from "../../src/jsonl";
import { readCanonicalGeneration } from "../../src/governance-generation";
import { loadActiveRecords } from "../../src/store";
import { curateInbox } from "../../src/curator";
import { applyPatch } from "../../src/patch";
import { verifyCandidateTranscriptSource } from "../../src/transcript-proof";
import { semanticAutoCurrentStateAllowsNewAdd } from "../../src/semantic-auto-current-state";

const now = "2026-12-13T12:00:00.000Z";
const a = "For this project, always run the lapis integrity audit.";
const b = "For this project, always keep schema migrations reversible.";
const temporary = "For today, skip the optional visual check.";
const global = "Across all projects, always use descriptive commit messages.";
const quoted = "For this project, always use the old formatter.";
const original: OriginalTurn = { sessionId: "mixed-session", turnId: "mixed-turn",
  text: "🧪 An unrelated operational report. ".repeat(15) + [a,b,temporary,global,quoted].join(" ") };
const proposition = (quote: string, overrides: Partial<SemanticProposition> = {}): SemanticProposition => ({
  start: original.text.indexOf(quote), end: original.text.indexOf(quote) + quote.length, quote,
  disposition: "durable", endorsement: "direct_user", duration: "standing", scope: "project", ...overrides,
});
const ps = [proposition(a), proposition(b), proposition(temporary, { disposition: "temporary", duration: "bounded", scope: "session" }),
  proposition(global, { scope: "global" }), proposition(quoted, { endorsement: "quoted" })];
function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "pi-mixed-review-"));
  const root = join(tmp, "store"), project = join(tmp, "project"), sessions = join(tmp, "sessions");
  mkdirSync(project); mkdirSync(sessions);
  const projectId = resolveProjectIdentity(project).project_id;
  const paths = ensureMemoryDirs(root);
  writeFileSync(paths.config, JSON.stringify({ ...defaultConfig, curator: { ...defaultConfig.curator, semanticAuto: "guarded-project" } }));
  const sessionFile = join(sessions, "session.jsonl");
  writeFileSync(sessionFile, [
    JSON.stringify({ type: "session", id: original.sessionId, cwd: project }),
    JSON.stringify({ type: "message", id: original.turnId, message: { role: "user", content: [{ type: "text", text: original.text }] } }),
    "",
  ].join("\n"));
  const trustedTranscriptOptions = { trustedSessionDirs: [sessions] };
  let calls = 0;
  const run = (propositions = ps.filter(p => p.scope !== "global")) => promoteSemanticTurnAutomatically({
    root, original, projectId, now, trustedTranscriptOptions,
    adapter: { assess: async req => { calls++; return { version: 1, sourceHash: req.source.hash, outcome: "proposed", propositions }; } },
  });
  return { tmp, root, projectId, paths, sessionFile, trustedTranscriptOptions, run, calls: () => calls,
    close: () => rmSync(tmp, { recursive: true, force: true }) };
}

describe("R4 mixed project proposition accrual without automatic authority", () => {
  test("mixed project fixture retains two late propositions, excludes temporary/quoted, and replay is idempotent", async () => {
    const f = setup();
    try {
      const result = await f.run();
      expect(result).toMatchObject({ status: "candidate_created", candidates_created: 2, applied_ops: 0 });
      expect(f.calls()).toBe(1);
      const candidates = listCandidates(f.root), evidence = readEvidenceRecords(f.root);
      expect(candidates.map(c => c.text)).toEqual([a,b]);
      expect(evidence).toHaveLength(2);
      for (const c of candidates) {
        expect(c.promotion_eligibility).toBe("review_only");
        expect(c.evidence_refs[0]).toMatch(/^ev_sem_review_/);
        expect(c.capture_source?.original_message_sha256).toBe(semanticRequest(original).source.hash);
        const e = evidence.find(e => e.id === c.evidence_refs[0])!;
        expect(verifyCandidateTranscriptSource(c, e, f.trustedTranscriptOptions).verified).toBe(true);
      }
      expect(await f.run()).toMatchObject({ candidates_created: 0, applied_ops: 0 });
      expect(listCandidates(f.root)).toEqual(candidates);
      expect(readEvidenceRecords(f.root)).toEqual(evidence);
      expect(loadActiveRecords(f.root)).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("later singleton assessment of same span or unseen sibling cannot auto-promote", async () => {
    const f = setup();
    try {
      await f.run([ps[0]!, ps[2]!]);
      expect((await f.run([ps[0]!])).applied_ops).toBe(0);
      expect((await f.run([ps[1]!])).applied_ops).toBe(0);
      expect(listCandidates(f.root).map(c => c.text)).toEqual([a,b]);
      expect(readEvidenceRecords(f.root).every(e => e.id.startsWith("ev_sem_review_"))).toBe(true);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("a mixed second assessment fences a previously pending singleton without duplicating its text", async () => {
    const f = setup();
    try {
      let calls = 0;
      const result = await promoteSemanticTurnAutomatically({
        root: f.root, original, projectId: f.projectId, now,
        trustedTranscriptOptions: f.trustedTranscriptOptions,
        adapter: { assess: async req => ({
          version: 1, sourceHash: req.source.hash, outcome: "proposed",
          propositions: ++calls === 1 ? [ps[0]!] : [ps[0]!, ps[2]!],
        }) },
      });
      expect(calls).toBe(2);
      expect(result.applied_ops).toBe(0);
      expect(listCandidates(f.root)).toHaveLength(1);
      const rows = readEvidenceRecords(f.root);
      const marker = rows.find(e => e.id.startsWith("ev_sem_review_turn_"))!;
      expect(marker.polarity).toBe("qualifies");
      expect(marker.related_memory_ids).toEqual([]);
      expect(marker.source_summary).not.toContain(a);
      expect((await f.run([ps[0]!])).applied_ops).toBe(0);
      expect(readEvidenceRecords(f.root)).toEqual(rows);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("interrupted singleton evidence is recovered without duplicate supporting rows", async () => {
    const f = setup();
    try {
      let calls = 0;
      await promoteSemanticTurnAutomatically({
        root: f.root, original, projectId: f.projectId, now,
        trustedTranscriptOptions: f.trustedTranscriptOptions,
        adapter: { assess: async req => ({
          version: 1, sourceHash: req.source.hash, outcome: "proposed",
          propositions: ++calls === 1 ? [ps[0]!] : [{ ...ps[0]!, endorsement: "quoted" }],
        }) },
      });
      const ev = readEvidenceRecords(f.root)[0]!;
      // Simulate a capture interrupted after the evidence write in a disposable store.
      replaceCandidates(f.root, []);
      const result = await f.run([ps[0]!, ps[2]!]);
      expect(result).toMatchObject({ candidates_created: 1, applied_ops: 0 });
      const candidate = listCandidates(f.root)[0]!;
      const rows = readEvidenceRecords(f.root);
      expect(candidate.evidence_refs).toEqual([ev.id]);
      expect(rows.filter(e => e.polarity === "supports")).toEqual([ev]);
      expect(rows.filter(e => e.polarity === "qualifies")).toHaveLength(1);
      expect((await f.run([ps[0]!])).applied_ops).toBe(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("edited mixed-review evidence cannot be rebound to an unchanged supervised proposal", async () => {
    const f = setup();
    try {
      await f.run();
      const patch = curateInbox(f.root, { mode: "supervised", now, trustedTranscriptOptions: f.trustedTranscriptOptions });
      const op = patch.ops.find(op => op.record?.statement === a)!;
      const candidate = listCandidates(f.root).find(c => c.text === a)!;
      writeJsonl(f.paths.memory.evidence, readEvidenceRecords(f.root).map(e =>
        e.id === candidate.evidence_refs[0] ? { ...e, notes: "capture_evidence_semantic_v1" } : e));
      const receipt = applyPatch(f.root, patch, { now, selectedOpIds: [op.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(receipt.applied_ops).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
      expect((await f.run([ps[0]!])).applied_ops).toBe(0);
    } finally { f.close(); }
  });
  test("review evidence excludes generic auto curation and forged auto patch", async () => {
    const f = setup();
    try {
      await f.run();
      replaceCandidates(f.root, listCandidates(f.root).map(c => ({ ...c, recurrence_count: 10 })));
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root, listCandidates(f.root)[0]!)).toBe(false);
      const p = curateInbox(f.root, { mode: "auto", now, minEvidenceCount: 1, trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(p.ops).toHaveLength(0);
      const supervised = curateInbox(f.root, { mode: "supervised", now, trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(supervised.ops).toHaveLength(2);
      const forged = { ...supervised, patch_id: supervised.patch_id + "_forged", mode: "auto" as const,
        ops: supervised.ops.map(op => ({ ...op, default_selected: true })) };
      const receipt = applyPatch(f.root, forged, { now, selectedOpIds: forged.ops.map(op => op.op_id),
        trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(receipt.applied_ops).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("explicit supervised selection of a verified mixed proposition produces a governed write", async () => {
    const f = setup();
    try {
      await f.run();
      const patch = curateInbox(f.root, { mode: "supervised", now, trustedTranscriptOptions: f.trustedTranscriptOptions });
      const selected = patch.ops.find(op => op.record?.statement === a)!;
      expect(selected).toBeDefined();
      expect(selected.default_selected).toBe(false);
      const receipt = applyPatch(f.root, patch, { now, selectedOpIds: [selected.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(receipt.applied_ops).toEqual([selected.op_id]);
      expect(loadActiveRecords(f.root).map(r => r.statement)).toEqual([a]);
      expect(readCanonicalGeneration(f.root)).toBe(1);
      expect(listCandidates(f.root).find(c => c.text === b)?.status).toBe("new");
    } finally { f.close(); }
  });
  test("source mutation after supervised proposal prevents application", async () => {
    const f = setup();
    try {
      await f.run();
      const patch = curateInbox(f.root, { mode: "supervised", now, trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(patch.ops).toHaveLength(2);
      writeFileSync(f.sessionFile, "");
      const receipt = applyPatch(f.root, patch, { now, selectedOpIds: [patch.ops[0]!.op_id], trustedTranscriptOptions: f.trustedTranscriptOptions });
      expect(receipt.applied_ops).toHaveLength(0);
      expect(readCanonicalGeneration(f.root)).toBe(0);
    } finally { f.close(); }
  });
  test("deleted source evidence prevents new sibling capture and resurrection", async () => {
    const f = setup();
    try {
      await f.run([ps[0]!, ps[2]!]);
      writeJsonl(f.paths.memory.evidence, readEvidenceRecords(f.root).map(e => ({ ...e, redaction_status: "deleted" as const, source_summary: "[deleted]" })));
      const result = await f.run();
      expect(result.candidates_created).toBe(0);
      expect(result.applied_ops).toBe(0);
      expect(listCandidates(f.root)).toHaveLength(1);
      expect(readEvidenceRecords(f.root)).toHaveLength(1);
    } finally { f.close(); }
  });
});
