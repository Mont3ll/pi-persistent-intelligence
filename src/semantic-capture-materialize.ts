import { createHash } from "node:crypto";
import { semanticGlobalCandidateId, semanticCandidateId, semanticEvidenceId, semanticReviewEvidenceId, semanticEvidenceNote, semanticTurnHasReviewEvidence, semanticFactEvidenceId, semanticFactKey, SEMANTIC_FACT_TAGS } from "./semantic-source-binding";
import { buildSemanticCaptureSourceAttribution } from "./capture-provenance";
import { appendEvidenceRecordIfMissing, readEvidenceRecords } from "./evidence";
import { appendOrReinforceCandidate, normalizedPreferenceKey } from "./capture-recurrence";
import { listCandidates } from "./inbox";
import { scoreMemoryWorth } from "./memory-worth";
import { scanSecrets, shouldBlockPersistence } from "./secret-scanner";
import { buildCandidateTrustMetadata } from "./trust";
import { isTombstonedRecord } from "./tombstones";
import { acquireGovernanceWriterLock } from "./governance-writer-lock";
import { listTransactionIds, readTransactionManifest } from "./governance-transaction";
import type { OriginalTurn } from "./semantic-assessment";
import { SEMANTIC_PROJECT_CAPTURE_CLASSIFICATION, SEMANTIC_GLOBAL_CAPTURE_CLASSIFICATION, isGlobalSemanticReviewCandidate, isMixedSemanticReviewCandidate, isTypedInstructionReviewCandidate, type SemanticCapturePlan } from "./semantic-capture-plan";
import type { CaptureCandidate } from "./types";

export interface SemanticMaterializationSummary {
  created: number;
  already_present: number;
  held: number;
  rejected: number;
  canonical_writes: 0;
}

/**
 * Persist semantic propositions as candidate + provenance ONLY.
 *
 * This does not issue curator patches or enable automatic promotion. Trusted
 * transcript proof is checked independently later; the model's "durable"
 * label never becomes a stored permission. Existing candidates are retained
 * idempotently instead of duplicating evidence on each analysis retry.
 */
export function materializeSemanticCaptureCandidates(
  root: string,
  original: OriginalTurn,
  plan: SemanticCapturePlan,
  verifiedProjectId: string,
  now: string,
): SemanticMaterializationSummary {
  const result: SemanticMaterializationSummary = {
    created: 0, already_present: 0, held: 0, rejected: 0, canonical_writes: 0,
  };
  const fullHash = createHash("sha256").update(original.text).digest("hex");
  if (!original.sessionId || !original.turnId || !verifiedProjectId
    || plan.sourceSessionId !== original.sessionId
    || plan.sourceTurnId !== original.turnId
    || plan.sourceSha256 !== fullHash || plan.outcome !== "proposed"
    || shouldBlockPersistence(scanSecrets(original.text))) {
    return { ...result, rejected: plan.entries.length || 1 };
  }
  // A typed plan is a negative-only review request bound to the original
  // project and exact turn. Validate all spans before persisting a hold.
  // Do not use a reason string or whether an entry accrues as the fence gate.
  if (plan.typedReviewProjectId !== undefined) {
    if (plan.typedReviewProjectId !== verifiedProjectId || !original.text || original.text.length > 32_000
      || plan.automaticPromotionAuthorized !== false || plan.canonicalWrites !== 0
      || !Array.isArray(plan.entries) || !plan.entries.length || plan.entries.length > 12
      || plan.entries.some((entry, index) => entry.originalSourceSha256 !== fullHash
        || entry.automaticPromotionAuthorized !== false
        || (entry.projectId !== undefined && entry.projectId !== verifiedProjectId)
        || entry.route === "durable_candidate"
        || !Number.isSafeInteger(entry.start) || !Number.isSafeInteger(entry.end)
        || entry.start < 0 || entry.end <= entry.start || entry.end > original.text.length
        || original.text.slice(entry.start, entry.end) !== entry.quote
        || (index > 0 && entry.start < plan.entries[index - 1]!.end))) {
      return { ...result, rejected: plan.entries.length || 1 };
    }
    // Serialize typed fence publication with governed writers. An incomplete
    // transaction may later replace the evidence file from its workspace;
    // require explicit recovery first rather than acknowledge a lost hold.
    // No wait/retry or claim of general cross-process capture serialization.
    const lock = acquireGovernanceWriterLock(root, { transactionId: "__typed_semantic_review__", now });
    try {
      if (listTransactionIds(root).some(id => readTransactionManifest(root, id)?.stage !== "complete"))
        throw new Error("Typed semantic review requires governance recovery");
      return materializeChecked(root, original, plan, verifiedProjectId, now, fullHash, result, true);
    } finally { lock.release(); }
  }
  return materializeChecked(root, original, plan, verifiedProjectId, now, fullHash, result, false);
}

/** The same non-supporting identity is used for old mixed-turn holds and
 * explicit typed holds. Never rewrite an existing marker or attach it to a
 * candidate as support. Source metadata is retained, not the source quote.
 */
function appendTurnReviewFence(root:string,original:OriginalTurn,fullHash:string,projectId:string,now:string,typed:boolean):void {
  const id = "ev_sem_review_turn_" + createHash("sha256").update(JSON.stringify([
    "mixed-review-turn-v1", original.sessionId, original.turnId, fullHash, projectId,
  ])).digest("hex").slice(0,24);
  const row = appendEvidenceRecordIfMissing(root,{
    id, resource_id:"curation", profile_id:"legacy-default", created_at:now,
    source_kind:"conversation", source_session_id:original.sessionId, source_turn_id:original.turnId,
    source_message_sha256:fullHash, source_ref:`session:${original.sessionId}:turn:${original.turnId}`,
    source_summary:typed?"[semantic typed-turn review hold]":"[semantic mixed-turn review hold]",
    trust_class:"agent_inference", polarity:"qualifies", related_memory_ids:[],
    scope_level:"project",scope_ref:projectId,tags:["semantic-review-fence"],
    notes:"capture_evidence_semantic_review_turn_v1",
  });
  if(row.source_session_id!==original.sessionId||row.source_turn_id!==original.turnId
    ||row.source_message_sha256!==fullHash||row.source_ref!==`session:${original.sessionId}:turn:${original.turnId}`
    ||row.scope_level!=="project"||row.scope_ref!==projectId||row.trust_class!=="agent_inference"
    ||row.polarity!=="qualifies"||row.related_memory_ids.length!==0
    ||row.redaction_status!=="none"||row.notes!=="capture_evidence_semantic_review_turn_v1")
    throw new Error("Semantic review fence identity mismatch");
}

function materializeChecked(root:string,original:OriginalTurn,plan:SemanticCapturePlan,
  verifiedProjectId:string,now:string,fullHash:string,result:SemanticMaterializationSummary,
  typed:boolean):SemanticMaterializationSummary {
  const evidenceRows = readEvidenceRecords(root);
  // Conservatively block recapture of a source turn with purged evidence.
  if (evidenceRows.some(ev => ev.source_message_sha256 === fullHash
    && ev.source_session_id === original.sessionId && ev.source_turn_id === original.turnId
    && (ev.redaction_status === "deleted" || ev.redaction_status === "redacted")))
    return { ...result, rejected: plan.entries.length || 1 };
  // Publish the negative fence FIRST. A held unsupported kind, conflicting
  // evidence, duplicate candidate or worth rejection must not bypass it.
  // If the fence write throws, no typed candidate accrual is attempted.
  if (typed) appendTurnReviewFence(root,original,fullHash,verifiedProjectId,now,true);
  const priorReview = typed || semanticTurnHasReviewEvidence(evidenceRows, original.sessionId, original.turnId, fullHash);
  const current = new Set(listCandidates(root).map(candidate => candidate.id));
  let mixedExisting = false;
  for (const entry of plan.entries) {
    const mixedReview = isMixedSemanticReviewCandidate(plan, entry) || isTypedInstructionReviewCandidate(plan, entry);
    const globalReview = isGlobalSemanticReviewCandidate(plan, entry);
    const factReview = entry.proposedMemoryKind === "fact" && entry.route === "review_required"
      && entry.reason === "fact_requires_review" && entry.projectId === verifiedProjectId;
    if ((entry.proposedMemoryKind !== undefined && !factReview)
      || (!factReview && !globalReview && !mixedReview && (plan.entries.length !== 1 || entry.route !== "durable_candidate")) || entry.automaticPromotionAuthorized
      || (!globalReview && entry.projectId !== verifiedProjectId)
      || entry.originalSourceSha256 !== fullHash
      || !Number.isSafeInteger(entry.start) || !Number.isSafeInteger(entry.end)
      || entry.start < 0 || entry.end <= entry.start || entry.end > original.text.length
      || original.text.slice(entry.start, entry.end) !== entry.quote
      || entry.quote.length > 300) {
      result.held++;
      continue;
    }
    const projectId = semanticCandidateId(original.sessionId, original.turnId,
      fullHash, entry.start, entry.end, verifiedProjectId);
    const globalId = semanticGlobalCandidateId(original.sessionId, original.turnId,
      fullHash, entry.start, entry.end, verifiedProjectId);
    const id = globalReview ? globalId : projectId;
    const otherId = globalReview ? projectId : globalId;
    if (isTombstonedRecord(root, id.replace(/^cap_/, "mem_"))
      || isTombstonedRecord(root, otherId.replace(/^cap_/, "mem_"))) {
      result.rejected++;
      continue;
    }
    const factId = semanticFactEvidenceId(id, fullHash, entry.start, entry.end);
    const conflictingKind = factReview
      ? evidenceRows.some(ev => ev.id === semanticEvidenceId(id, fullHash, entry.start, entry.end)
        || ev.id === semanticReviewEvidenceId(id, fullHash, entry.start, entry.end))
      : evidenceRows.some(ev => ev.id === factId);
    if (conflictingKind) { result.held++; continue; }
    // A different scope interpretation of the same exact span is not a new
    // memory. Preserve existing source/evidence and record a review hold.
    if (current.has(otherId) || evidenceRows.some(ev =>
      ev.id === semanticEvidenceId(otherId, fullHash, entry.start, entry.end)
      || ev.id === semanticReviewEvidenceId(otherId, fullHash, entry.start, entry.end)
      || ev.id === semanticFactEvidenceId(otherId, fullHash, entry.start, entry.end))) {
      mixedExisting = true;
      result.held++;
      continue;
    }
    const classification = globalReview ? SEMANTIC_GLOBAL_CAPTURE_CLASSIFICATION : SEMANTIC_PROJECT_CAPTURE_CLASSIFICATION;
    const trustClass = factReview ? "direct_user_assertion" as const : "direct_user_instruction" as const;
    const scope = globalReview ? "global" as const : "project" as const;
    const durability = globalReview ? "user_global" as const : "project" as const;
    if (current.has(id)) {
      if (mixedReview) mixedExisting = true;
      result.already_present++;
      continue;
    }
    const worth = scoreMemoryWorth({
      observation: entry.quote,
      explicitUserRequest: true,
      durability: globalReview ? "long_term" : "project", scope: globalReview ? "global" : verifiedProjectId,
      evidenceStrength: 0.9, operationalImpact: 0.8,
    });
    if (worth.decision !== "candidate") {
      result.held++;
      continue;
    }
    const capturedSource = {
      ...buildSemanticCaptureSourceAttribution(original.sessionId, original.turnId, original.text, entry.start, entry.end),
      ...(globalReview ? { global_origin_project_id: verifiedProjectId } : {}),
    };
    const sourceRef = `session:${original.sessionId}:turn:${original.turnId}`;
    const oldId = semanticEvidenceId(id, fullHash, entry.start, entry.end);
    const reviewId = semanticReviewEvidenceId(id, fullHash, entry.start, entry.end);
    // Recover an interrupted singleton evidence write in its original
    // namespace rather than duplicate supporting evidence when the next
    // assessment is mixed. A separate non-supporting hold fences the turn.
    const evidenceId = factReview ? factId : globalReview || evidenceRows.some(ev => ev.id === reviewId) ? reviewId
      : evidenceRows.some(ev => ev.id === oldId) ? oldId
      : mixedReview || priorReview ? reviewId : oldId;
    // The semantic evidence namespace cannot collide with a legacy source
    // summary from the same turn. Interrupted/retried capture reuses the
    // exact evidence record instead of appending duplicates.
    const ev = appendEvidenceRecordIfMissing(root, {
      id: evidenceId, resource_id: "curation", profile_id: "legacy-default",
      created_at: now, source_kind: "conversation",
      source_session_id: original.sessionId, source_turn_id: original.turnId,
      source_message_sha256: fullHash,
      source_identity_quality: capturedSource.identity_quality,
      source_ref: sourceRef, source_summary: entry.quote,
      trust_class: trustClass, polarity: "supports",
      durability_signal: durability, related_memory_ids: [],
      scope_level: scope, ...(globalReview ? {} : { scope_ref: verifiedProjectId }),
      tags: ["semantic-capture", "source-span-v2"],
      notes: semanticEvidenceNote(evidenceId),
    });
    // A persisted ID alone is not proof of its row. Do not link corrupted
    // or redacted evidence after an interrupted capture.
    if (ev.redaction_status !== "none" || ev.source_summary !== entry.quote
      || ev.source_session_id !== original.sessionId || ev.source_turn_id !== original.turnId
      || ev.source_message_sha256 !== fullHash || ev.source_ref !== sourceRef
      || ev.scope_level !== scope || ev.scope_ref !== (globalReview ? undefined : verifiedProjectId)
      || ev.durability_signal !== durability
      || ev.source_identity_quality !== capturedSource.identity_quality
      || ev.source_kind !== "conversation" || ev.trust_class !== trustClass
      || ev.notes !== semanticEvidenceNote(evidenceId)) {
      result.rejected++;
      continue;
    }
    const trust = buildCandidateTrustMetadata(trustClass, durability);
    const candidate: CaptureCandidate = {
      id, created_at: now,
      source: { type: trustClass, ref: sourceRef },
      text: entry.quote, tags: factReview ? [...SEMANTIC_FACT_TAGS] : [...classification.tags],
      evidence_refs: [ev.id], evidence_ids: [ev.id],
      confidence: factReview ? 0.8 : 0.9, status: "new",
      ...(factReview ? {normalized_key: semanticFactKey(verifiedProjectId, entry.quote)}
        : {ruleType: classification.ruleType}),
      memory_kind: factReview ? "fact" : classification.memoryKind, worth_decision: worth.decision,
      worth_score: worth.worth_score, worth_reasons: worth.reasons,
      ...trust,
      // No model-derived authority; subsequent independently verified
      // transcript and fresh semantic policy must grant it separately.
      promotion_eligibility: "review_only",
      capture_source: capturedSource,
      ...(factReview ? {} : {capture_intent: classification.captureIntent}),
      scope_targets: [{
        type: scope, ...(globalReview ? {} : { project: verifiedProjectId }),
        confidence: 0.9, basis: ["semantic_source_span", "requires_transcript_proof"],
      }],
      normalized_preference_key: factReview ? semanticFactKey(verifiedProjectId, entry.quote)
        : normalizedPreferenceKey(entry.quote, classification.captureIntent),
      source_session_ids: [original.sessionId],
      source_turn_ids: [`${original.sessionId}:${original.turnId}`],
    };
    const persisted = appendOrReinforceCandidate(root, candidate);
    if (mixedReview && evidenceId === oldId) mixedExisting = true;
    current.add(id);
    if (persisted.action === "created") result.created++;
    else result.already_present++;
  }
  // If all newly observed mixed-review spans already had singleton
  // candidates, persist a non-supporting turn hold instead of changing
  // their evidence IDs or duplicating their text. The marker is never a
  // proposition or a source-authorizing evidence record.
  if (mixedExisting && !semanticTurnHasReviewEvidence(readEvidenceRecords(root),
    original.sessionId, original.turnId, fullHash)) {
    appendTurnReviewFence(root,original,fullHash,verifiedProjectId,now,false);
  }
  return result;
}
