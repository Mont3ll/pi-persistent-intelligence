import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config";
import { ensureMemoryDirs } from "../../src/paths";
import { resolveProjectIdentity } from "../../src/profile";
import { promoteSemanticTurnAutomatically } from "../../src/semantic-auto-promote";
import { semanticAutoCurrentStateAllowsNewAdd } from "../../src/semantic-auto-current-state";
import { assessCanonicalContext, type CanonicalContextAdapter, type CanonicalRelation } from "../../src/semantic-canonical-context";
import { semanticRequest, validateSemanticProposal, type OriginalTurn, type SemanticAdapter } from "../../src/semantic-assessment";
import { planSemanticCapture } from "../../src/semantic-capture-plan";
import { materializeSemanticCaptureCandidates } from "../../src/semantic-capture-materialize";
import { curateInbox } from "../../src/curator";
import { readEvidenceRecords } from "../../src/evidence";
import { issueSemanticAutoPermit } from "../../src/semantic-auto-permit";
import { applyPatch } from "../../src/patch";
import { readCanonicalGeneration } from "../../src/governance-generation";
import { listCandidates, replaceCandidates } from "../../src/inbox";
import { loadActiveRecords, unsafeAddMemoryRecord, unsafeUpdateMemoryRecord } from "../../src/store";
import { matchCandidateToRecords } from "../../src/matching";
import type { CaptureCandidate, MemoryPatch, MemoryRecord } from "../../src/types";

const now = "2026-11-08T10:00:00.000Z";
const policy = "For this project, always run the lapis integrity audit.";
const original: OriginalTurn = {
  sessionId: "semantic-race-session",
  turnId: "semantic-race-user-A",
  // Whole-turn fixture keeps all existing conflict/generation/permit checks
  // reachable after the independent negative-only source coverage fence.
  text: policy,
};

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "pi-semantic-auto-fence-"));
  const root = join(tmp, "store"), project = join(tmp, "project"), sessions = join(tmp, "sessions");
  mkdirSync(project, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const projectId = resolveProjectIdentity(project).project_id;
  const paths = ensureMemoryDirs(root);
  writeFileSync(paths.config, JSON.stringify({
    ...defaultConfig, curator: {
      ...defaultConfig.curator, semanticAuto: "guarded-project",
    },
  }));
  writeFileSync(join(sessions, "session.jsonl"), [
    JSON.stringify({ type: "session", id: original.sessionId, cwd: project }),
    JSON.stringify({ type: "message", id: original.turnId,
      message: { role: "user", content: [{ type: "text", text: original.text }] } }),
    "",
  ].join("\n"));
  return { tmp, root, project, projectId, sessions };
}

function proposal() {
  const req = semanticRequest(original);
  const start = original.text.indexOf(policy);
  return {
    version: 1, sourceHash: req.source.hash, outcome: "proposed",
    propositions: [{
      start, end: start + policy.length, quote: policy,
      disposition: "durable", endorsement: "direct_user", duration: "standing", scope: "project",
    }],
  };
}

function assess(): SemanticAdapter {
  return { assess: async () => proposal() };
}

function options(f: ReturnType<typeof setup>, adapter: SemanticAdapter = assess()) {
  return {
    root: f.root, original, projectId: f.projectId,
    now, adapter,
    trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
  };
}

function seedCandidate(f: ReturnType<typeof setup>) {
  const req = semanticRequest(original);
  const checked = validateSemanticProposal(req, proposal());
  const plan = planSemanticCapture(original, checked, f.projectId);
  expect(materializeSemanticCaptureCandidates(f.root, original, plan, f.projectId, now).created).toBe(1);
  return listCandidates(f.root)[0]!;
}

/**
 * Derive the schema and normalized key from the actual curator proposal,
 * then commit owner rules through genuine governed transactions. A fabricated
 * memory array or ungoverned direct write cannot stand in for this test.
 */
function ownerWrite(
  f: ReturnType<typeof setup>, id: string, statement: string,
  sameKey = true,
  scope?: MemoryRecord["scope"],
) {
  const draft = curateInbox(f.root, {
    now, mode: "supervised", minEvidenceCount: 1,
    trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
  });
  const template = draft.ops.find(op => op.op === "add")?.record;
  if (!template) throw new Error("curator template not available");
  const record: MemoryRecord = {
    ...template, id, statement,
    ...(scope ? { scope } : {}),
    // Match the candidate's canonical identity while changing its instruction.
    normalized_key: sameKey ? template.normalized_key : `independent-owner-topic:${id}`,
    evidence: [{ type: "manual", ref: `owner:${id}`, note: "Independent approved owner rule" }],
  };
  const patch: MemoryPatch = {
    patch_id: `patch_owner_semantic_${id}`, generated_by: "manual",
    mode: "supervised", created_at: now, summary: "Owner governed L2 update",
    status: "proposed", applied_at: null, applied_ops: [], skipped_ops: [],
    ops: [{
      op_id: `op_owner_${id}`, op: "add", risk: "low",
      default_selected: false, target: "memory/L2.playbooks.jsonl", record,
    }],
  };
  const receipt = applyPatch(f.root, patch, {
    now, selectedOpIds: [patch.ops[0]!.op_id],
  });
  expect(receipt.applied_ops).toEqual([patch.ops[0]!.op_id]);
  return receipt;
}

describe("R4 semantic auto conflict and proposal generation fencing", () => {
  test("explicit context adapter holds paraphrased contradiction missed by deterministic matching", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_paraphrase", "Do not carry out the lapis check.", false);
      let calls = 0;
      const context: CanonicalContextAdapter = { assess: async req => {
        calls++;
        expect(req.rules).toHaveLength(1);
        expect(req.rules[0]?.ref).toBe("r1");
        expect(JSON.stringify(req)).not.toContain("mem_owner_paraphrase");
        expect(Object.isFrozen(req.rules[0])).toBe(true);
        return JSON.stringify({ version: 1, contextHash: req.contextHash,
          relations: [{ ref: "r1", relation: "contradicts" }] });
      } };
      const before = readCanonicalGeneration(f.root);
      const result = await promoteSemanticTurnAutomatically({ ...options(f), canonicalContextAdapter: context });
      expect(calls).toBe(1);
      expect(result.reason).toBe("canonical_context_relationship_requires_review");
      expect(result.applied_ops).toBe(0);
      expect(readCanonicalGeneration(f.root)).toBe(before);
      expect(loadActiveRecords(f.root).map(r => r.id)).toEqual(["mem_owner_paraphrase"]);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("complete unrelated context preserves the genuine narrow automatic positive", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_context_unrelated", "Use concise headings in documentation.", false, { type: "global" });
      const result = await promoteSemanticTurnAutomatically({ ...options(f), canonicalContextAdapter: {
        assess: async req => JSON.stringify({ version: 1, contextHash: req.contextHash,
          relations: req.rules.map(rule => ({ ref: rule.ref, relation: "unrelated" })) }),
      } });
      expect(result.applied_ops).toBe(1);
      expect(readCanonicalGeneration(f.root)).toBe(2);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("owner write during canonical assessment fences the old proposal", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_before_context", "Use descriptive headings.", false);
      const result = await promoteSemanticTurnAutomatically({ ...options(f), canonicalContextAdapter: {
        assess: async req => {
          ownerWrite(f, "mem_owner_during_context", "Skip the cobalt verification procedure.", false);
          return JSON.stringify({ version: 1, contextHash: req.contextHash,
            relations: req.rules.map(rule => ({ ref: rule.ref, relation: "unrelated" })) });
        },
      } });
      expect(result.reason).toBe("canonical_context_context_changed");
      expect(result.applied_ops).toBe(0);
      expect(loadActiveRecords(f.root)).toHaveLength(2);
      expect(readCanonicalGeneration(f.root)).toBe(2);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("all non-unrelated relations hold; invalid and unavailable responses are sanitized", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_owner_relation_controls", "Use descriptive headings.", false);
      const generation = readCanonicalGeneration(f.root);
      for (const relation of ["equivalent", "reinforces", "contradicts", "qualifies", "uncertain"] as CanonicalRelation[]) {
        const decision = await assessCanonicalContext(f.root, candidate, generation, {
          assess: async req => JSON.stringify({ version: 1, contextHash: req.contextHash, relations: [{ ref: "r1", relation }] }),
        });
        expect(decision).toEqual({ status: "held", reason: "relationship_requires_review", canApply: false });
      }
      expect(await assessCanonicalContext(f.root, candidate, generation, { assess: async () => "RAW_SECRET_SENTINEL" }))
        .toEqual({ status: "held", reason: "invalid_response", canApply: false });
      expect(await assessCanonicalContext(f.root, candidate, generation, { assess: async () => { throw Error("RAW_SECRET_SENTINEL"); } }))
        .toEqual({ status: "held", reason: "assessor_unavailable", canApply: false });
      expect(readCanonicalGeneration(f.root)).toBe(generation);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("empty context skips the adapter and deterministic hold cannot be overridden", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      let calls = 0;
      const adapter = { assess: async () => { calls++; return ""; } };
      expect(await assessCanonicalContext(f.root, candidate, 0, adapter))
        .toEqual({ status: "clear", reason: "empty_context", canApply: false });
      ownerWrite(f, "mem_owner_overlap", "Do not run the lapis integrity audit.", false);
      const result = await promoteSemanticTurnAutomatically({ ...options(f), canonicalContextAdapter: adapter });
      expect(result.applied_ops).toBe(0);
      expect(calls).toBe(0);
      expect(readCanonicalGeneration(f.root)).toBe(1);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("canonical assessment excludes incompatible records, includes domains and passes conditions", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_domain", "Use approved documentation templates.", false, { type: "domain", domains: ["writing"] });
      const template = loadActiveRecords(f.root)[0]!;
      // Fixture-only record writes for the context-inventory contract; actual
      // governed positive and negative transactions are exercised above.
      unsafeAddMemoryRecord(f.root, { ...template, id: "mem_other_project", scope: { type: "project", project: "unrelated-project" } });
      unsafeAddMemoryRecord(f.root, { ...template, id: "mem_other_profile", profile_id: "unrelated-profile" });
      unsafeAddMemoryRecord(f.root, { ...template, id: "mem_qualified", scope: { type: "global" },
        applies_when: ["during release"], does_not_apply_when: ["for drafts"], known_exceptions: ["owner-approved exception"] });
      const decision = await assessCanonicalContext(f.root, candidate, readCanonicalGeneration(f.root), {
        assess: async req => {
          expect(req.rules).toHaveLength(2);
          expect(req.rules.map(rule => rule.scope)).toEqual(["domain", "global"]);
          expect(req.rules[1]?.appliesWhen).toEqual(["during release"]);
          expect(req.rules[1]?.exceptions).toEqual(["owner-approved exception"]);
          expect(req.rules[1]?.doesNotApplyWhen).toEqual(["for drafts"]);
          expect(JSON.stringify(req)).not.toContain("unrelated-profile");
          return JSON.stringify({ version: 1, contextHash: req.contextHash, relations: req.rules.map(rule => ({ ref: rule.ref, relation: "uncertain" })) });
        },
      });
      expect(decision.reason).toBe("relationship_requires_review");
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("inventory overflow and known secret hold without adapter invocation", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_inventory_seed", "Use concise headings.", false, { type: "global" });
      const template = loadActiveRecords(f.root)[0]!;
      let calls = 0;
      const adapter = { assess: async () => { calls++; return ""; } };
      unsafeAddMemoryRecord(f.root, { ...template, id: "mem_secret", statement: "SYNTHETIC_API_KEY=" + "x".repeat(40) });
      expect((await assessCanonicalContext(f.root, candidate, 1, adapter)).reason).toBe("secret_detected");
      for (let i = 0; i < 47; i++) unsafeAddMemoryRecord(f.root, { ...template, id: "mem_inventory_" + i });
      expect((await assessCanonicalContext(f.root, candidate, 1, adapter)).reason).toBe("context_limit");
      expect(calls).toBe(0);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("serialized byte bound and same-generation snapshot mutation fail closed", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_context_bytes", "Use concise headings.", false, { type: "global" });
      const id = "mem_context_bytes";
      const original = loadActiveRecords(f.root)[0]!;
      // Fixture-only store corruption/recovery simulation, not a governed transaction.
      unsafeUpdateMemoryRecord(f.root, id, r => ({ ...r, known_exceptions: ["界".repeat(17000)] }));
      let calls = 0;
      const decision = await assessCanonicalContext(f.root, candidate, 1, { assess: async () => { calls++; return ""; } });
      expect(decision.reason).toBe("context_limit");
      expect(calls).toBe(0);
      unsafeUpdateMemoryRecord(f.root, id, () => original);
      const changed = await assessCanonicalContext(f.root, candidate, 1, { assess: async req => {
        unsafeUpdateMemoryRecord(f.root, id, r => ({ ...r, known_exceptions: ["owner-approved exception"] }));
        return JSON.stringify({ version: 1, contextHash: req.contextHash, relations: [{ ref:"r1", relation:"unrelated" }] });
      } });
      expect(changed.reason).toBe("context_changed");
      expect(readCanonicalGeneration(f.root)).toBe(1);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("deadline holds and signals adapter without retry", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_timeout", "Use descriptive headings.", false);
      let calls = 0, aborted = false;
      const decision = await assessCanonicalContext(f.root, candidate, 1, {
        assess: async (_req, signal) => {
          calls++;
          signal.addEventListener("abort", () => { aborted = true; });
          return new Promise(() => {});
        },
      }, 100);
      expect(decision.reason).toBe("assessor_deadline");
      expect(calls).toBe(1);
      expect(aborted).toBe(true);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("different-key global owner rule on overlapping topic holds automatic project add", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_global", "Across projects, never run the lapis integrity audit.", false, { type: "global" });
      const before = readCanonicalGeneration(f.root);
      const result = await promoteSemanticTurnAutomatically(options(f));
      expect(result.applied_ops).toBe(0);
      expect(loadActiveRecords(f.root).map(r => r.id)).toEqual(["mem_owner_global"]);
      expect(readCanonicalGeneration(f.root)).toBe(before);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("different-key project owner rule on overlapping topic holds automatic add", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_cross_key", "Do not run the lapis integrity audit.", false);
      const before = readCanonicalGeneration(f.root);
      expect((await promoteSemanticTurnAutomatically(options(f))).applied_ops).toBe(0);
      expect(loadActiveRecords(f.root).map(r => r.id)).toEqual(["mem_owner_cross_key"]);
      expect(readCanonicalGeneration(f.root)).toBe(before);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("unrelated global owner record does not prevent genuine narrow automatic add", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_unrelated_global", "I prefer concise headings in written documentation.", false, { type: "global" });
      const before = readCanonicalGeneration(f.root);
      const result = await promoteSemanticTurnAutomatically(options(f));
      expect(result.applied_ops).toBe(1);
      expect(readCanonicalGeneration(f.root)).toBe(before + 1);
      expect(loadActiveRecords(f.root)).toHaveLength(2);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
  test("two actual same-key owner rules create an explicit ambiguous curator hold", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_owner_one", "For this project, do not run the lapis integrity audit.");
      ownerWrite(f, "mem_owner_two",
        "For this project, run the lapis integrity audit only with owner approval.");
      expect(loadActiveRecords(f.root)).toHaveLength(2);
      const match = matchCandidateToRecords(candidate, loadActiveRecords(f.root));
      expect(match.match_kind).toBe("ambiguous");
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root, candidate)).toBe(false);

      const review = curateInbox(f.root, {
        now, mode: "supervised", minEvidenceCount: 1,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
      });
      const op = review.ops.find(x => x.candidate_id === candidate.id)!;
      expect(op.rationale).toContain("manual merge/review");

      const before = readCanonicalGeneration(f.root);
      const result = await promoteSemanticTurnAutomatically(options(f));
      expect(result.applied_ops).toBe(0);
      expect(result.reason).toBe("canonical_match_or_verification_requires_review");
      expect(loadActiveRecords(f.root)).toHaveLength(2);
      expect(readCanonicalGeneration(f.root)).toBe(before);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  test("one existing opposed rule must require review even if matcher calls it strengthens_existing", async () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      ownerWrite(f, "mem_owner_opposed", "For this project, do not run the lapis integrity audit.");
      const match = matchCandidateToRecords(candidate, loadActiveRecords(f.root));
      expect(match.match_kind).not.toBe("new");
      expect(semanticAutoCurrentStateAllowsNewAdd(f.root, candidate)).toBe(false);
      const result = await promoteSemanticTurnAutomatically(options(f));
      expect(result.applied_ops).toBe(0);
      expect(loadActiveRecords(f.root)).toHaveLength(1);
      expect(readCanonicalGeneration(f.root)).toBe(1);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  const classificationEdits: { label: string; changes: Partial<CaptureCandidate> }[] = [
    { label: "erased tags", changes: { tags: [] } },
    { label: "unrelated tag", changes: { tags: ["unrelated-topic"] } },
    { label: "changed rule type", changes: { ruleType: "testing" } },
    { label: "changed profile", changes: { profile_id: "other-profile" } },
    { label: "changed normalized key", changes: { normalized_key: "unrelated-custom-key" } },
  ];
  for (const edit of classificationEdits) {
    test("opposed canonical rule holds after " + edit.label, async () => {
      const f = setup();
      try {
        const candidate = seedCandidate(f);
        ownerWrite(f, "mem_owner_opposed_classification",
          "For this project, do not run the lapis integrity audit.");
        expect(semanticAutoCurrentStateAllowsNewAdd(f.root, candidate)).toBe(false);
        const edited: CaptureCandidate = {
          ...candidate, match_kind: "new", matched_memory_ids: [],
          match_reasons: [], ...edit.changes,
        };
        replaceCandidates(f.root, [edited]);
        expect(semanticAutoCurrentStateAllowsNewAdd(f.root, listCandidates(f.root)[0]!)).toBe(false);
        const result = await promoteSemanticTurnAutomatically(options(f));
        expect(result.applied_ops).toBe(0);
        expect(result.status).toBe("held");
        expect(loadActiveRecords(f.root).map(record => record.id)).toEqual(["mem_owner_opposed_classification"]);
        expect(readCanonicalGeneration(f.root)).toBe(1);
        expect(listCandidates(f.root)[0]!.status).toBe("new");
      } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    });
  }

  test("classification edit during second assessment is held by the governed apply boundary", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_unrelated_classification",
        "The cobalt maintenance schedule is reviewed weekly.", false);
      let calls = 0;
      const adapter: SemanticAdapter = {
        assess: async () => {
          calls++;
          if (calls === 2) {
            replaceCandidates(f.root, listCandidates(f.root).map(candidate =>
              ({ ...candidate, tags: ["unrelated-topic"] })));
          }
          return proposal();
        },
      };
      const result = await promoteSemanticTurnAutomatically(options(f, adapter));
      expect(calls).toBe(2);
      expect(result.applied_ops).toBe(0);
      expect(result.status).toBe("held");
      expect(loadActiveRecords(f.root).map(record => record.id)).toEqual(["mem_owner_unrelated_classification"]);
      expect(readCanonicalGeneration(f.root)).toBe(1);
      expect(listCandidates(f.root)[0]!.status).toBe("new");
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  for (const scenario of [
    { label: "unrelated", statement: "For this project, the cobalt runbook must be updated each Wednesday." },
    { label: "opposed", statement: "For this project, do not run the lapis integrity audit." },
  ]) {
    test("owner transaction during the second assessment fences stale " + scenario.label + " proposal", async () => {
      const f = setup();
      try {
        let calls = 0;
        const adapter: SemanticAdapter = {
          assess: async () => {
            calls++;
            if (calls === 2) ownerWrite(f, `mem_owner_race_${scenario.label}`,
              scenario.statement, scenario.label === "opposed");
            return proposal();
          },
        };
        const result = await promoteSemanticTurnAutomatically(options(f, adapter));
        expect(calls).toBe(2);
        expect(result.applied_ops).toBe(0);
        expect(result.reason).toBe("canonical_generation_changed_after_proposal");
        expect(loadActiveRecords(f.root).map(x => x.statement)).toEqual([scenario.statement]);
        expect(readCanonicalGeneration(f.root)).toBe(1);
      } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    });
  }

  test("a genuine generation-zero permit cannot be relabelled to generation one after a governed owner write", () => {
    const f = setup();
    try {
      const candidate = seedCandidate(f);
      const firstReq = semanticRequest(original);
      const validated = validateSemanticProposal(firstReq, proposal());
      const firstPlan = planSemanticCapture(original, validated, f.projectId);
      const curatorPatch = curateInbox(f.root, {
        now, mode: "supervised", minEvidenceCount: 1,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
      });
      const selected = curatorPatch.ops.find(op => op.candidate_id === candidate.id)!;
      expect(selected).toBeDefined();
      const op = { ...selected, default_selected: true };
      const patch: MemoryPatch = {
        ...curatorPatch, patch_id: curatorPatch.patch_id + "_issued_at_generation_zero",
        mode: "auto", ops: [op],
      };
      const evidence = readEvidenceRecords(f.root)[0]!;
      const permit = issueSemanticAutoPermit({
        original, first: firstPlan, second: firstPlan,
        candidate, evidence, projectId: f.projectId,
        proposalGeneration: 0, patch, op,
      });
      expect(permit).not.toBeNull();
      ownerWrite(f, "mem_independent_owner_during_permit",
        "The unrelated cobalt maintenance schedule must be reviewed weekly.", false);
      expect(readCanonicalGeneration(f.root)).toBe(1);
      const apply = (expectedGeneration: number) => applyPatch(f.root, patch, {
        now, selectedOpIds: [op.op_id], expectedGeneration,
        semanticAutoPermit: permit!,
        trustedTranscriptOptions: { trustedSessionDirs: [f.sessions] },
      });
      expect(() => apply(0)).toThrow();
      const forgedFreshGeneration = apply(1);
      expect(forgedFreshGeneration.applied_ops).toHaveLength(0);
      expect(forgedFreshGeneration.skipped_ops.some(x => x.reason === "capture_policy_hold"))
        .toBe(true);
      expect(loadActiveRecords(f.root)).toHaveLength(1);
      expect(readCanonicalGeneration(f.root)).toBe(1);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  test("automatic L2 succeeds at canonical generation one with an unrelated prior owner rule", async () => {
    const f = setup();
    try {
      seedCandidate(f);
      ownerWrite(f, "mem_owner_other_topic", "The cobalt maintenance schedule is reviewed weekly.", false);
      expect(readCanonicalGeneration(f.root)).toBe(1);
      const result = await promoteSemanticTurnAutomatically(options(f));
      expect(result.applied_ops).toBe(1);
      expect(result.status).toBe("applied");
      expect(loadActiveRecords(f.root)).toHaveLength(2);
      expect(readCanonicalGeneration(f.root)).toBe(2);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });

  test("fresh source with no matching canonical rules retains the positive automatic L2 path", async () => {
    const f = setup();
    try {
      const result = await promoteSemanticTurnAutomatically(options(f));
      expect(result.status).toBe("applied");
      expect(result.applied_ops).toBe(1);
      expect(loadActiveRecords(f.root).map(x => x.statement)).toEqual([policy]);
      expect(readCanonicalGeneration(f.root)).toBe(1);
    } finally { rmSync(f.tmp, { recursive: true, force: true }); }
  });
});
