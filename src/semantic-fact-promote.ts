import { GovernanceAdmissionChangedError } from "./governance-transaction";
import { realpathSync } from "node:fs";
import { factStoreIdentity } from "./semantic-fact-store";
import { transactionWorkspacePath } from "./governance-transaction";
import { randomUUID, createHash } from "node:crypto";
import { loadConfig } from "./config";
import { readEvidenceRecords } from "./evidence";
import { listCandidates } from "./inbox";
import { loadActiveRecords } from "./store";
import { readCanonicalGeneration } from "./governance-generation";
import { GovernanceWriterBusyError, StaleCanonicalGenerationError } from "./governance-writer-lock";
import { scanSecrets } from "./secret-scanner";
import { resolveQueuedSemanticTurn, type TranscriptProofOptions } from "./transcript-proof";
import { semanticCandidateCoversWholeTurn, semanticFactCandidateShapeMatches, semanticProposalSourceBindingMatches } from "./semantic-source-binding";
import { hasSemanticOverlapHold } from "./semantic-conflict-screen";
import { proposeTypedSemanticReview, type SemanticAdapter } from "./semantic-assessment";
import { assessCanonicalContext, type CanonicalContextAdapter } from "./semantic-canonical-context";
import type { SemanticAutoPermit } from "./semantic-auto-permit";
import type { PatchOp, MemoryPatch } from "./types";

export interface ProjectFactOptions {
  root: string; candidateId: string; projectId: string; now: string;
  primary: SemanticAdapter; confirmation: SemanticAdapter; canonical: CanonicalContextAdapter;
  approveProjectFact: () => boolean;
  trustedTranscriptOptions?: TranscriptProofOptions;
}

function snapshot(root: string, id: string) {
  const cfg = loadConfig(root);
  const matches = listCandidates(root).filter(c => c.id === id);
  const c = matches[0];
  if (matches.length !== 1 || !c || c.status !== "new" || c.worth_decision !== "candidate"
    || c.capture_source?.version !== 2 || !semanticCandidateCoversWholeTurn(c)
    || c.poisoning_risk === "high" || c.evidence_refs.length !== 1
    || cfg.curator.autoCurate !== "all-eligible" || cfg.curator.semanticAuto !== "off"
    || cfg.curator.minEvidenceCount !== 1 || !((c.confidence ?? 0) >= cfg.curator.minConfidence)) return;
  const source = c.capture_source;
  const all = readEvidenceRecords(root);
  const fenceId = "ev_sem_review_turn_" + createHash("sha256").update(JSON.stringify([
    "mixed-review-turn-v1", source.session_id, source.turn_id, source.original_message_sha256,
    c.scope_targets?.[0]?.project,
  ])).digest("hex").slice(0, 24);
  const fences = all.filter(row => row.id === fenceId);
  const fence = fences[0];
  if (fences.length !== 1 || !fence || fence.redaction_status !== "none"
    || fence.source_session_id !== source.session_id || fence.source_turn_id !== source.turn_id
    || fence.source_message_sha256 !== source.original_message_sha256
    || fence.scope_ref !== c.scope_targets?.[0]?.project || fence.scope_level !== "project"
    || fence.source_summary !== "[semantic typed-turn review hold]"
    || fence.notes !== "capture_evidence_semantic_review_turn_v1"
    || fence.trust_class !== "agent_inference" || fence.polarity !== "qualifies"
    || fence.related_memory_ids.length !== 0) return;
  const rows = all.filter(e => e.id === c.evidence_refs[0]);
  const e = rows[0];
  if (rows.length !== 1 || !e || !semanticFactCandidateShapeMatches(c, e)
    || e.redaction_status === "deleted" || e.redaction_status === "redacted"
    || all.some(other => other.id !== fenceId && other.id !== e.id && other.source_session_id === source.session_id
      && other.source_turn_id === source.turn_id)
    || scanSecrets(c.text).findings.length) return;
  const records = loadActiveRecords(root);
  if (hasSemanticOverlapHold(c, records) || records.some(r => r.normalized_key === c.normalized_key
    || r.statement === c.text || r.id === c.id.replace(/^cap_/, "mem_"))) return;
  return { c, e, source, cfg, identity: JSON.stringify([c, e, fence, cfg, records]) };
}

// Private process-local capability. Only this coordinator can populate the map.
const leases = new WeakMap<SemanticAutoPermit, { root: string; store: string; workspace: string; patch: string; identity: string; op: string; generation: number; expires: number }>();
// Reject foreign presentation before recovery or any transaction-side effects.
export function factDestinationMismatch(root: string, patch: MemoryPatch, permit?: SemanticAutoPermit) {
  const lease = permit && leases.get(permit);
  return !!lease && (factStoreIdentity(root) !== lease.store || JSON.stringify(patch) !== lease.patch);
}

export function consumeProjectFactPermit(root: string, op: PatchOp, permit?: SemanticAutoPermit, generation?: number) {
  if (!permit || !op.candidate_id) return false;
  const bound = leases.get(permit);
  if (!bound) return false;
  if (factStoreIdentity(bound.root) !== bound.store) return false;
  try {
    if (realpathSync(root) !== bound.workspace) return false;
  } catch { return false; }
  leases.delete(permit);
  if (bound.generation !== generation || Date.now() >= bound.expires || JSON.stringify(op) !== bound.op) return false;
  const live = snapshot(root, op.candidate_id);
  return !!live && live.identity === bound.identity && semanticProposalSourceBindingMatches(live.c, live.e, op);
}

export async function promoteHybridProjectFact(input: ProjectFactOptions) {
  const { root: requestedRoot, candidateId, projectId, now, primary, confirmation, canonical, approveProjectFact } = input;
  const held = (reason: string) => ({ status: "held" as const, reason, applied_ops: 0, receipt: undefined });
  if (!projectId || !candidateId || primary === confirmation || typeof primary?.assess !== "function"
    || typeof confirmation?.assess !== "function" || typeof canonical?.assess !== "function"
    || typeof approveProjectFact !== "function") return held("fact_admission_denied");
  const store = factStoreIdentity(requestedRoot);
  if (!store) return held("fact_store_unavailable");
  if (approveProjectFact() !== true) return held("fact_admission_denied");
  if (factStoreIdentity(requestedRoot) !== store) return held("fact_store_changed");
  const root = realpathSync(requestedRoot);
  if (factStoreIdentity(root) !== store) return held("fact_store_changed");
  const proof: TranscriptProofOptions = input.trustedTranscriptOptions?.trustedSessionDirs
    ? { trustedSessionDirs: [...input.trustedTranscriptOptions.trustedSessionDirs] } : {};
  const generation = readCanonicalGeneration(root);
  const first = snapshot(root, candidateId);
  if (!first || first.c.scope_targets?.[0]?.project !== projectId) return held("fact_ineligible");
  const { c, e, source, cfg } = first;
  const current = () => {
    if (approveProjectFact() !== true || factStoreIdentity(root) !== store || generation !== readCanonicalGeneration(root)
      || snapshot(root, candidateId)?.identity !== first.identity) return;
    const turn = resolveQueuedSemanticTurn({ sessionId: source.session_id, turnId: source.turn_id,
      sourceHash: source.original_message_sha256, projectId }, proof);
    return turn?.text === c.text ? turn : undefined;
  };
  const { curateInbox } = await import("./curator");
  const { applyPatch, transactionIdForAttempt } = await import("./patch");
  if (!current()) return held("fact_source_changed");
  const proposal = curateInbox(root, { mode: "supervised", now, governanceMode: cfg.governance.mode,
    minEvidenceCount: 1, trustedTranscriptOptions: proof });
  const matching = proposal.ops.filter(o => o.candidate_id === candidateId);
  const selected = matching[0];
  if (matching.length !== 1 || !selected || selected.op !== "add" || selected.risk !== "low"
    || selected.default_selected !== false || selected.record?.authority_plane !== "belief"
    || selected.record.memory_kind !== "fact" || selected.record.statement !== c.text
    || !semanticProposalSourceBindingMatches(c, e, selected)) return held("fact_proposal_held");
  for (const adapter of [primary, confirmation]) {
    const turn = current();
    if (!turn) return held("fact_state_changed");
    const review = await proposeTypedSemanticReview(turn, adapter);
    if (review.status !== "proposal_only") return held("fact_invalid_review");
    const items = review.result.propositions, item = items[0];
    if (items.length !== 1 || !item || item.kind !== "fact" || item.quote !== c.text
      || item.start !== 0 || item.end !== c.text.length || item.scope !== "project"
      || item.duration !== "standing" || item.disposition !== "durable"
      || item.endorsement !== "direct_user") return held("fact_review_disagreed");
  }
  if (!current()) return held("fact_state_changed");
  const context = await assessCanonicalContext(root, c, generation, canonical);
  if (context.status !== "clear") return held("fact_context_" + context.reason);
  if (!current()) return held("fact_state_changed");
  const op = { ...selected, default_selected: true };
  const patch: MemoryPatch = { ...proposal, ops: [op], mode: "auto",
    patch_id: "patch_fact_" + randomUUID(), summary: "Project fact for context only" };
  const permit = Object.freeze({}) as SemanticAutoPermit;
  const workspace = transactionWorkspacePath(root, transactionIdForAttempt(root, patch, [op.op_id]));
  leases.set(permit, { root, store, workspace, patch: JSON.stringify(patch), identity: first.identity, op: JSON.stringify(op), generation, expires: Date.now() + 60000 });
  try {
    const receipt = applyPatch(root, patch, { now, selectedOpIds: [op.op_id], expectedGeneration: generation,
      beforeIntent: () => !!current(), trustedTranscriptOptions: proof, semanticAutoPermit: permit });
    const applied = receipt.applied_ops.includes(op.op_id);
    return { status: applied ? "applied" : "held", reason: applied ? "fact_applied" : "fact_apply_held",
      applied_ops: receipt.applied_ops.length, receipt };
  } catch (error) {
    if (error instanceof GovernanceAdmissionChangedError) return held("fact_admission_changed");
    if (error instanceof GovernanceWriterBusyError) return held("fact_writer_busy");
    if (error instanceof StaleCanonicalGenerationError) return held("fact_generation_stale");
    throw error;
  } finally { leases.delete(permit); }
}
