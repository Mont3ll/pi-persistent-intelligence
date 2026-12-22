import { loadActiveRecords } from "./store";
import { readEvidenceRecords } from "./evidence";
import { isSemanticReviewEvidenceId, semanticTurnHasReviewEvidence, semanticCandidateCoversWholeTurn, semanticTurnHasPartialEvidence } from "./semantic-source-binding";
import { matchCandidateToRecords } from "./matching";
import { verifyCandidate } from "./verifier";
import { getCandidateMemoryKey } from "./memory-key";
import { hasSemanticOverlapHold } from "./semantic-conflict-screen";
import { SEMANTIC_PROJECT_CAPTURE_CLASSIFICATION } from "./semantic-capture-plan";
import type { CaptureCandidate } from "./types";

/**
 * Semantic source authenticity is necessary but not sufficient for automatic
 * memory promotion. The current canonical store is a separate authority:
 * existing same-key/ambiguous/conflicting/update/supersession relationships
 * must go to review rather than being rewritten as a new low-risk add.
 *
 * Recalculate against live canonical records; never trust a persisted
 * candidate.match_kind, curator rationale text or an old proposal snapshot.
 */
export function semanticAutoCurrentStateAllowsNewAdd(
  root: string,
  candidate: CaptureCandidate,
): boolean {
  if (candidate.status !== "new" || candidate.worth_decision !== "candidate"
    || candidate.id.startsWith("cap_sem_global_")
    || candidate.capture_source?.version !== 2
    || candidate.capture_source.global_origin_project_id !== undefined
    || candidate.promotion_eligibility !== "review_only"
    || candidate.poisoning_risk === "high"
    || candidate.scope_targets?.length !== 1
    || candidate.scope_targets[0]?.type !== "project"
    || !candidate.scope_targets[0].project) return false;

  const source = candidate.capture_source;
  if (!semanticCandidateCoversWholeTurn(candidate)) return false;
  const evidence = readEvidenceRecords(root);
  // Repeated inside the governed workspace. A first-match lookup cannot
  // establish authority when more than one row claims the same identity.
  const ref = candidate.evidence_refs[0];
  if (candidate.evidence_refs.length !== 1 || !ref
    || evidence.filter(row => row.id === ref).length !== 1) return false;
  if (candidate.evidence_refs.some(isSemanticReviewEvidenceId)
    || candidate.evidence_ids?.some(isSemanticReviewEvidenceId)
    || semanticTurnHasReviewEvidence(evidence, source.session_id, source.turn_id, source.original_message_sha256)
    || semanticTurnHasPartialEvidence(evidence, source.session_id, source.turn_id, source.original_message_sha256)) return false;

  // Source-v2 in this lane always materializes the same classification.
  // Tags, rule type and profile participate in canonical identity; simply
  // clearing the stored key still leaves matching dependent on editable
  // metadata. Hold edited candidates for supervised review, rather than
  // silently rewriting them or granting a different canonical identity.
  const policy = SEMANTIC_PROJECT_CAPTURE_CLASSIFICATION;
  if (!Array.isArray(candidate.tags)
    || candidate.tags.length !== policy.tags.length
    || !policy.tags.every((tag, index) => candidate.tags[index] === tag)
    || candidate.ruleType !== policy.ruleType
    || candidate.capture_intent !== policy.captureIntent
    || candidate.memory_kind !== policy.memoryKind
    // This v2 materializer has no explicit resource/profile routing.
    || candidate.profile_id !== undefined
    || candidate.resource_id !== undefined) return false;

  const active = loadActiveRecords(root);
  // Negative-only shortlist independent of persisted keys, tags and rule
  // types. An overlapping active project/global rule requires review.
  if (hasSemanticOverlapHold(candidate, active)) return false;
  // Stored match metadata and an attacker-supplied normalized_key are not
  // authorization. Re-derive the key and matching state from the authenticated
  // proposition and the currently active canonical records.
  const forMatch: CaptureCandidate = {
    ...candidate,
    normalized_key: undefined,
    match_kind: undefined,
    matched_memory_ids: undefined,
    match_reasons: undefined,
  };
  // A custom persisted key can also affect the curator's emitted record.
  // Permit only absence or agreement with the policy-derived key.
  if (candidate.normalized_key !== undefined
    && candidate.normalized_key !== getCandidateMemoryKey(forMatch)) return false;
  const match = matchCandidateToRecords(forMatch, active);
  // Even strengthens_existing / updates_existing are review paths:
  // similarity is not independent permission to add a second rule.
  if (match.match_kind !== "new"
    || match.matched_memory_ids.length !== 0) return false;

  const checked = verifyCandidate(root, { ...forMatch, ...match });
  return checked.supported
    && checked.verification_status === "verified"
    && checked.requires_human_review === false
    && checked.failure_reasons.length === 0
    && checked.scope_supported
    && checked.durability_supported;
}
