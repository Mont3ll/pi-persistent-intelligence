import { GovernanceAdmissionChangedError } from "./governance-transaction";
import { GovernanceWriterBusyError, StaleCanonicalGenerationError } from "./governance-writer-lock";
import { hybridInstructionScreen } from "./semantic-hybrid-screen";
import { scanSecrets } from "./secret-scanner";
import { createHash } from "node:crypto";
import { loadConfig } from "./config";
import { curateInbox } from "./curator";
import { readEvidenceRecords } from "./evidence";
import { readCanonicalGeneration } from "./governance-generation";
import { listCandidates } from "./inbox";
import { applyPatch } from "./patch";
import { materializeSemanticCaptureCandidates } from "./semantic-capture-materialize";
import { proposeSemanticCapturePlan, isGlobalSemanticReviewCandidate } from "./semantic-capture-plan";
import { semanticCandidateId } from "./semantic-source-binding";
import { issueSemanticAutoPermit } from "./semantic-auto-permit";
import { semanticAutoCurrentStateAllowsNewAdd } from "./semantic-auto-current-state";
import { assessCanonicalContext, type CanonicalContextAdapter } from "./semantic-canonical-context";
import { resolveQueuedSemanticTurn, verifyCandidateTranscriptSource, type TranscriptProofOptions } from "./transcript-proof";
import type { OriginalTurn, SemanticAdapter } from "./semantic-assessment";
import type { MemoryPatch } from "./types";

export interface SemanticAutoPromotionOptions {
  root: string;
  original: OriginalTurn;
  projectId: string;
  now: string;
  adapter: SemanticAdapter;
  /** Explicit trusted experimental adapter; never resolved from ambient
   * host/provider configuration. Existing installed host behavior is unchanged. */
  canonicalContextAdapter?: CanonicalContextAdapter;
  trustedTranscriptOptions?: TranscriptProofOptions;
}

export interface SemanticAutoPromotionResult {
  status: "disabled" | "held" | "candidate_created" | "applied";
  reason: string;
  candidates_created: number;
  applied_ops: number;
  /** The result of a real governed transaction, when attempted. */
  receipt?: MemoryPatch;
}

/**
 * Release-gated semantic auto path. No persisted trust bit, model-authored
 * patch, source-aware v1 fallback, or legacy evidence-floor shortcut can
 * authorize an operation. The exact live request must be source-proven,
 * assessed twice, and bound to one low-risk curator-generated L2 add.
 *
 * A second assessment provides a fresh source-bound check, not independent
 * semantic truth; an actual adjudicated model benchmark remains mandatory
 * before this opt-in can be enabled in user sessions.
 */
export async function promoteSemanticTurnAutomatically(
  options: SemanticAutoPromotionOptions,
): Promise<SemanticAutoPromotionResult> {
  return runPromotion(options);
}

export interface HybridPromotionOptions extends SemanticAutoPromotionOptions {
  typedPrimary: SemanticAdapter;
  typedConfirmation: SemanticAdapter;
  canonicalContextAdapter: CanonicalContextAdapter;
  stillApproved: () => boolean;
}

/** Explicit trusted experimental caller only. No host activation or queue retry. */
export async function promoteHybridProjectInstruction(input: HybridPromotionOptions): Promise<SemanticAutoPromotionResult> {
  const options = Object.freeze({ ...input, original: Object.freeze({ ...input.original }) });
  const reject = (reason: string): SemanticAutoPromotionResult =>
    ({ status: "held", reason, candidates_created: 0, applied_ops: 0 });
  if (!options.typedPrimary || !options.typedConfirmation || options.typedPrimary === options.typedConfirmation
    || typeof options.typedPrimary.assess !== "function" || typeof options.typedConfirmation.assess !== "function"
    || typeof options.canonicalContextAdapter?.assess !== "function"
    || typeof options.stillApproved !== "function") return reject("hybrid_adapter_invalid");
  if (!options.stillApproved() || scanSecrets(options.original.text).findings.length)
    return reject("hybrid_admission_denied");
  const source = { sessionId: options.original.sessionId, turnId: options.original.turnId,
    projectId: options.projectId, sourceHash: createHash("sha256").update(options.original.text).digest("hex") };
  const initialGeneration = readCanonicalGeneration(options.root);
  const initialPolicy = JSON.stringify(loadConfig(options.root));
  const approved = () => readCanonicalGeneration(options.root) === initialGeneration
    && JSON.stringify(loadConfig(options.root)) === initialPolicy && options.stillApproved() === true
    && resolveQueuedSemanticTurn(source, options.trustedTranscriptOptions)?.text === options.original.text
    && !readEvidenceRecords(options.root).some(e => e.source_session_id === source.sessionId
      && e.source_turn_id === source.turnId && (e.redaction_status === "deleted" || e.redaction_status === "redacted"));
  if (!approved()) return reject("hybrid_source_unverified");
  const guarded = { ...options, stillApproved: approved };
  return runPromotion(guarded, guarded);
}

async function runPromotion(options: SemanticAutoPromotionOptions, hybrid?: HybridPromotionOptions): Promise<SemanticAutoPromotionResult> {
  const { root, original, projectId, now, adapter } = options;
  const held = (reason: string, candidates_created = 0): SemanticAutoPromotionResult =>
    ({ status: candidates_created ? "candidate_created" : "held",
      reason, candidates_created, applied_ops: 0 });
  const cfg = loadConfig(root);
  if (cfg.curator.semanticAuto !== "guarded-project" || cfg.curator.autoCurate === "off")
    return { status: "disabled", reason: "semantic_auto_off", candidates_created: 0, applied_ops: 0 };
  if (!original.sessionId || original.sessionId === "current-session" || !original.turnId
    || !projectId || !original.text || original.text.length > 32_000)
    return held("invalid_original_turn");

  if (hybrid) {
    const generation = readCanonicalGeneration(root);
    const fresh = () => hybrid.stillApproved() && readCanonicalGeneration(root) === generation
      && JSON.stringify(loadConfig(root)) === JSON.stringify(cfg);
    const veto = await hybridInstructionScreen(original, hybrid.typedPrimary, hybrid.typedConfirmation, fresh);
    if (veto) return held(veto);
    if (!fresh()) return held("hybrid_state_changed");
  }
  const first = await proposeSemanticCapturePlan(original, projectId, adapter);
  if (hybrid && !hybrid.stillApproved()) return held("hybrid_admission_changed");
  const firstEntry = first.entries[0];
  if (first.outcome !== "proposed") return held("semantic_abstained");
  // Accrue supervised project propositions before the unchanged single-entry
  // auto gate. Mixed assessments never issue a permit or canonical operation.
  const materialized = materializeSemanticCaptureCandidates(root, original, first, projectId, now);
  if (first.entries.length !== 1 || firstEntry?.route !== "durable_candidate"
    || firstEntry.projectId !== projectId) return held("semantic_review_required", materialized.created);
  if (materialized.rejected || materialized.created + materialized.already_present !== 1)
    return held("semantic_candidate_not_materialized");
  const created = materialized.created;
  // Accrual remains available for exact subspans, but a model's singleton
  // result is not proof that the original turn contained no other context.
  // No additional inference or permit is needed for a deterministic hold.
  if (firstEntry.start !== 0 || firstEntry.end !== original.text.length
    || firstEntry.quote !== original.text)
    return held("semantic_partial_turn_requires_review", created);
  const fullHash = createHash("sha256").update(original.text).digest("hex");
  const candidateId = semanticCandidateId(original.sessionId, original.turnId,
    fullHash, firstEntry.start, firstEntry.end, projectId);
  const candidate = listCandidates(root).find(c => c.id === candidateId && c.status === "new");
  if (!candidate || candidate.evidence_refs.length !== 1) return held("candidate_not_pending", created);
  const evidence = readEvidenceRecords(root).find(e => e.id === candidate.evidence_refs[0]);
  if (!evidence || !verifyCandidateTranscriptSource(
    candidate, evidence, options.trustedTranscriptOptions).verified)
    return held("original_transcript_unverified", created);

  // A curator proposal is bound to the current canonical generation.
  // A model call below may yield to an independent owner transaction.
  // Never sample a newer generation as if this older proposal were fresh.
  const proposalGeneration = readCanonicalGeneration(root);
  if (!semanticAutoCurrentStateAllowsNewAdd(root, candidate))
    return held("canonical_match_or_verification_requires_review", created);

  // Curation is deliberately supervised here: generic auto curation is
  // never allowed to select semantic candidates. This runner selects only
  // its own specifically proven low-risk proposal, then changes to auto
  // mode under an ephemeral permit checked again at governed apply.
  const proposal = curateInbox(root, {
    mode: "supervised", now, governanceMode: cfg.governance.mode,
    minEvidenceCount: 1, trustedTranscriptOptions: options.trustedTranscriptOptions,
  });
  const matches = proposal.ops.filter(op => op.candidate_id === candidateId);
  if (matches.length !== 1) return held("not_single_candidate_proposal", created);
  const selected = matches[0]!;
  if (selected.op !== "add" || selected.risk !== "low"
    || selected.default_selected !== false || selected.record?.layer !== "L2"
    || selected.record.statement !== firstEntry.quote
    || selected.record.scope.type !== "project" || selected.record.scope.project !== projectId
    // Recheck the match/verification decision separately from curator risk:
    // curator can produce risk=low with a manual merge/review rationale.
    || !semanticAutoCurrentStateAllowsNewAdd(root, candidate)
    || readCanonicalGeneration(root) !== proposalGeneration)
    return held("curator_requires_review", created);

  const current = () => {
    if (!hybrid) return true;
    const live = loadConfig(root);
    if (!hybrid.stillApproved() || JSON.stringify(live) !== JSON.stringify(cfg)
      || readCanonicalGeneration(root) !== proposalGeneration) return false;
    const pending = listCandidates(root).filter(c => c.id === candidateId);
    const records = readEvidenceRecords(root).filter(e => e.id === evidence.id);
    return pending.length === 1 && records.length === 1
      && JSON.stringify(pending[0]) === JSON.stringify(candidate)
      && JSON.stringify(records[0]) === JSON.stringify(evidence)
      && verifyCandidateTranscriptSource(candidate, evidence, options.trustedTranscriptOptions).verified
      && semanticAutoCurrentStateAllowsNewAdd(root, candidate);
  };
  if (hybrid && !current()) return held("hybrid_state_changed", created);
  // Freshly recheck semantic attribution before making a governed attempt.
  // No model-provided operation or persisted eligibility field is trusted.
  const second = await proposeSemanticCapturePlan(original, projectId, adapter);
  if (hybrid && !current()) return held("hybrid_state_changed", created);
  if (second.outcome !== "proposed" || second.entries.length !== 1
    || JSON.stringify(first.entries) !== JSON.stringify(second.entries)) {
    // A fresh mixed assessment cannot authorize the old proposal. Retain
    // eligible review spans and its turn fence instead of dropping them.
    const extra = second.outcome === "proposed" && (second.entries.length > 1
      || second.entries.some(entry => isGlobalSemanticReviewCandidate(second, entry)))
      ? materializeSemanticCaptureCandidates(root, original, second, projectId, now).created : 0;
    return held("fresh_semantic_review_disagreed", created + extra);
  }
  if (readCanonicalGeneration(root) !== proposalGeneration)
    return held("canonical_generation_changed_after_proposal", created);
  if (!semanticAutoCurrentStateAllowsNewAdd(root, candidate))
    return held("canonical_match_or_verification_requires_review", created);
  // Optional negative-only experiment. Do not invoke an assessor to
  // override a deterministic hold. Existing installed callers omit it.
  if (options.canonicalContextAdapter) {
    const context = await assessCanonicalContext(root, candidate, proposalGeneration, options.canonicalContextAdapter);
    if (context.status === "held") return held("canonical_context_" + context.reason, created);
    if (readCanonicalGeneration(root) !== proposalGeneration)
      return held("canonical_generation_changed_after_context", created);
    if (!semanticAutoCurrentStateAllowsNewAdd(root, candidate))
      return held("canonical_match_or_verification_requires_review", created);
  }
  if (hybrid && !current()) return held("hybrid_state_changed", created);
  const autoOp = { ...selected, default_selected: true };
  const autoPatch: MemoryPatch = {
    ...proposal,
    patch_id: proposal.patch_id + "_r4_semantic_auto_" +
      createHash("sha256").update(candidateId).digest("hex").slice(0, 8),
    mode: "auto",
    ops: [autoOp],
    summary: "Single source-grounded R4 semantic project L2 candidate",
  };
  const permit = issueSemanticAutoPermit({
    original, first, second, candidate, evidence, projectId,
    proposalGeneration, patch: autoPatch, op: autoOp,
  });
  if (!permit) return held("semantic_authorization_not_issued", created);

  // At application, the scoped permit, exact proposal snapshot, fresh
  // trusted source, live policy, identity, trust and evidence are checked in
  // the transaction workspace. The expected generation prevents racing an
  // intervening canonical mutation.
  let receipt: MemoryPatch;
  try {
    receipt = applyPatch(root, autoPatch, {
      now, selectedOpIds: [autoOp.op_id],
      expectedGeneration: proposalGeneration,
      trustedTranscriptOptions: options.trustedTranscriptOptions,
      ...(hybrid ? { beforeIntent: current } : {}),
      semanticAutoPermit: permit,
    });
  } catch (error) {
    if (hybrid && error instanceof GovernanceAdmissionChangedError) return held("hybrid_admission_changed", created);
    if (hybrid && error instanceof GovernanceWriterBusyError)
      return held("hybrid_writer_busy", created);
    if (hybrid && error instanceof StaleCanonicalGenerationError)
      return held("hybrid_generation_stale", created);
    throw error;
  }
  return {
    status: receipt.applied_ops.includes(autoOp.op_id) ? "applied"
      : created ? "candidate_created" : "held",
    reason: receipt.applied_ops.includes(autoOp.op_id) ? "governed_l2_applied"
      : "governed_apply_held",
    candidates_created: created,
    applied_ops: receipt.applied_ops.length,
    receipt,
  };
}
