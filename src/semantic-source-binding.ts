import { createHash } from "node:crypto";
import type { CaptureCandidate, EvidenceRecord, PatchOp } from "./types";

/**
 * Source-v2 candidate and evidence IDs are content-addressed to the ORIGINAL
 * semantic proposition. These formulas are shared by capture and governed
 * application: changing mutable turn metadata cannot rebind an old ID to a
 * different same-text user turn.
 */
export function semanticCandidateId(
  sessionId: string,
  turnId: string,
  fullMessageHash: string,
  start: number,
  end: number,
  projectId: string,
): string {
  return "cap_sem_" + createHash("sha256")
    .update(JSON.stringify([sessionId, turnId, fullMessageHash, start, end, projectId]))
    .digest("hex").slice(0, 24);
}

export function semanticEvidenceId(
  candidateId: string,
  fullMessageHash: string,
  start: number,
  end: number,
): string {
  return "ev_sem_" + createHash("sha256")
    .update(JSON.stringify([candidateId, fullMessageHash, start, end]))
    .digest("hex").slice(0, 24);
}

/** Global review identity binds both the destination scope and the independently
 * verifiable launch project. Never reuse the project candidate namespace. */
export function semanticGlobalCandidateId(sessionId: string, turnId: string, hash: string,
  start: number, end: number, originProjectId: string): string {
  return "cap_sem_global_" + createHash("sha256")
    .update(JSON.stringify(["global-review-v1", sessionId, turnId, hash, start, end, originProjectId]))
    .digest("hex").slice(0, 24);
}

/** Shared scope/identity derivation for proof and proposal binding. */
export function deriveSemanticSourceIdentity(candidate: CaptureCandidate, evidence: EvidenceRecord) {
  const source = candidate.capture_source;
  const target = candidate.scope_targets?.length === 1 ? candidate.scope_targets[0] : undefined;
  if (source?.version !== 2 || !target) return null;
  const global = target.type === "global";
  const origin = global ? source.global_origin_project_id : target.project;
  if (!origin || (global
    ? target.project !== undefined || target.domain !== undefined || !isSemanticReviewEvidenceId(evidence.id)
    : target.type !== "project" || source.global_origin_project_id !== undefined
      || candidate.id.startsWith("cap_sem_global_"))) return null;
  const candidateId = (global ? semanticGlobalCandidateId : semanticCandidateId)(
    source.session_id, source.turn_id, source.original_message_sha256,
    source.proposition_start, source.proposition_end, origin);
  const evidenceId = (isSemanticReviewEvidenceId(evidence.id) ? semanticReviewEvidenceId : semanticEvidenceId)(
    candidateId, source.original_message_sha256, source.proposition_start, source.proposition_end);
  return { candidateId, evidenceId, origin, global };
}

/** Negative-only auto eligibility. Do not infer completeness from the number
 * of model propositions. Require the exact whole original turn, including
 * whitespace/punctuation, and bind it to the persisted full-message digest.
 * Transcript proof independently checks the source's actual length and hash.
 * This is coverage, NOT proof of semantic correctness or a single instruction.
 */
export function semanticCandidateCoversWholeTurn(candidate: CaptureCandidate): boolean {
  const source = candidate.capture_source;
  return source?.version === 2
    && typeof candidate.text === "string"
    && candidate.text.length > 0 && candidate.text.length <= 300
    && source.proposition_start === 0
    && source.proposition_end === candidate.text.length
    && source.original_character_count === candidate.text.length
    && source.persisted_excerpt_character_count === candidate.text.length
    && createHash("sha256").update(candidate.text).digest("hex") === source.original_message_sha256;
}

/** A prior partial semantic capture is a negative-only hold even if a later
 * assessor labels the entire turn as one proposition. Older singleton evidence
 * already contains the full-message hash and exact excerpt; no migration or
 * trusted persisted eligibility flag is needed. Review evidence remains an
 * independent hold. Not a defense against arbitrary store deletion/rewrite.
 */
export function semanticTurnHasPartialEvidence(
  evidence: readonly EvidenceRecord[], sessionId: string, turnId: string, hash: string,
): boolean {
  return evidence.some(ev =>
    (ev.id.startsWith("ev_sem_") || ev.notes === "capture_evidence_semantic_v1"
      || ev.notes === "capture_evidence_semantic_review_v1")
    && ev.source_session_id === sessionId && ev.source_turn_id === turnId
    && ev.source_message_sha256 === hash
    && (typeof ev.source_summary !== "string"
      || createHash("sha256").update(ev.source_summary).digest("hex") !== hash));
}

/** Separate content-derived review evidence identity; candidate identity
 * stays unchanged so replay cannot duplicate a source span. */
export function semanticReviewEvidenceId(candidateId: string, hash: string, start: number, end: number): string {
  return "ev_sem_review_" + createHash("sha256")
    .update(JSON.stringify(["mixed-review-v1", candidateId, hash, start, end]))
    .digest("hex").slice(0, 24);
}
export const isSemanticReviewEvidenceId = (id: string): boolean => id.startsWith("ev_sem_review_");
export const semanticEvidenceNote = (id: string): string =>
  isSemanticReviewEvidenceId(id) ? "capture_evidence_semantic_review_v1" : "capture_evidence_semantic_v1";

/** Hold later subset assessments when review evidence exists for the same
 * original turn. Not a defense against arbitrary store deletion/rewrite. */
export function semanticTurnHasReviewEvidence(
  evidence: readonly EvidenceRecord[], sessionId: string, turnId: string, hash: string,
): boolean {
  return evidence.some(ev =>
    (isSemanticReviewEvidenceId(ev.id) || ev.notes === "capture_evidence_semantic_review_v1")
    && ev.source_session_id === sessionId && ev.source_turn_id === turnId
    && ev.source_message_sha256 === hash);
}

/**
 * A curator proposal is intentionally allowed to add the target memory ID to
 * related_memory_ids. Every OTHER evidence field must match its independently
 * persisted source row. Checking just the turn/hash/summary is insufficient:
 * the proposed snapshot could change source_identity_quality, trust_class or
 * redaction_status without breaking the old subset comparison.
 *
 * The comparison is deterministic for JSON-backed evidence rows and rejects
 * extra, missing, or changed attributes, including nested metadata.
 */
function sourceSnapshotMatchesStoredEvidence(
  snapshot: EvidenceRecord,
  stored: EvidenceRecord,
  targetRecordId: string,
): boolean {
  if (!Array.isArray(snapshot.related_memory_ids)
    || !Array.isArray(stored.related_memory_ids)) return false;
  const expectedLinks = [...new Set([...stored.related_memory_ids, targetRecordId])].sort();
  const actualLinks = [...new Set(snapshot.related_memory_ids)].sort();
  if (actualLinks.length !== snapshot.related_memory_ids.length
    || JSON.stringify(actualLinks) !== JSON.stringify(expectedLinks)) return false;
  const withoutLinks = (value: EvidenceRecord): string => JSON.stringify(
    Object.keys(value).filter(key => key !== "related_memory_ids").sort()
      .map(key => [key, value[key as keyof EvidenceRecord]]),
  );
  return withoutLinks(snapshot) === withoutLinks(stored);
}

/**
 * Fail closed unless the current candidate, independent stored evidence and
 * ORIGINAL curator proposal all describe the same source identity and span.
 *
 * This rejects the source-A -> same-text source-B relabel attack even when
 * both current candidate and current evidence have been rewritten together.
 * The candidate/evidence IDs cannot be changed without breaking the original
 * proposal ID and source-derivation constraints.
 *
 * No model output or source verification flags are taken as write authority.
 * A fresh trusted transcript proof is still required independently.
 */
export function semanticProposalSourceBindingMatches(
  candidate: CaptureCandidate,
  evidence: EvidenceRecord | undefined,
  op: PatchOp,
): boolean {
  const source = candidate.capture_source;
  if (!source || source.version !== 2 || !evidence
    || source.policy_version !== "capture-semantic-v1"
    || source.identity_quality !== "observed_session_id"
    || !source.session_id || !source.turn_id
    || !/^[a-f0-9]{64}$/.test(source.original_message_sha256)
    || !Number.isSafeInteger(source.proposition_start)
    || !Number.isSafeInteger(source.proposition_end)
    || source.proposition_start < 0
    || source.proposition_end <= source.proposition_start
    || source.proposition_end > source.original_character_count
    || source.proposition_end - source.proposition_start !== candidate.text.length
    || candidate.text.length > 300) return false;

  const identity = deriveSemanticSourceIdentity(candidate, evidence);
  if (!identity) return false;
  const { candidateId: expectedCandidateId, evidenceId: expectedEvidenceId, global, origin } = identity;
  const expectedRef = `session:${source.session_id}:turn:${source.turn_id}`;

  if (candidate.id !== expectedCandidateId || op.candidate_id !== expectedCandidateId
    || evidence.id !== expectedEvidenceId
    || candidate.evidence_refs?.length !== 1
    || candidate.evidence_ids?.length !== 1
    || candidate.evidence_refs[0] !== expectedEvidenceId
    || candidate.evidence_ids[0] !== expectedEvidenceId
    || candidate.source.ref !== expectedRef
    || evidence.source_ref !== expectedRef
    || evidence.source_session_id !== source.session_id
    || evidence.source_turn_id !== source.turn_id
    || evidence.source_message_sha256 !== source.original_message_sha256
    || evidence.source_identity_quality !== "observed_session_id"
    || evidence.trust_class !== "direct_user_instruction"
    || candidate.source.type !== "direct_user_instruction"
    || evidence.redaction_status !== "none"
    || evidence.source_summary !== candidate.text
    || evidence.scope_level !== (global ? "global" : "project")
    || evidence.scope_ref !== (global ? undefined : origin)
    || (global && (evidence.durability_signal !== "user_global"
      || candidate.resource_id !== undefined || candidate.profile_id !== undefined
      || candidate.promotion_eligibility !== "review_only"))
    || evidence.resource_id !== (candidate.resource_id ?? "curation")
    || evidence.profile_id !== (candidate.profile_id ?? "legacy-default")
    || !evidence.tags?.includes("semantic-capture")
    || !evidence.tags?.includes("source-span-v2")
    || evidence.source_kind !== "conversation"
    || evidence.notes !== semanticEvidenceNote(expectedEvidenceId)
    || evidence.polarity !== "supports"
    || op.op !== "add"
    || !op.record || op.record.statement !== candidate.text
    || op.record.scope.type !== (global ? "global" : "project")
    || op.record.scope.project !== (global ? undefined : origin)
    || (global && (op.record.scope.domains !== undefined || op.record.layer !== "L2"
      || op.record.id !== candidate.id.replace(/^cap_/, "mem_")
      || op.record.resource_id !== undefined || op.record.profile_id !== undefined))
    || op.record.evidence.length === 0
    || !op.record.evidence.every(ref => ref.ref === expectedEvidenceId)) return false;

  // This is the source snapshot captured when the genuine curator proposal
  // was assembled. Changing the stored evidence to turn B must not silently
  // change what a reviewer selected for turn A.
  if (op.supportingEvidence?.length !== 1) return false;
  const snapshot = op.supportingEvidence[0]!;
  if (snapshot.id !== expectedEvidenceId) return false;
  return sourceSnapshotMatchesStoredEvidence(snapshot, evidence, op.record.id);
}
