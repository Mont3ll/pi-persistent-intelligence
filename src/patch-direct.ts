import { recurrenceHold } from "./capture-recurrence";
import { consumeProjectFactPermit } from "./semantic-fact-promote";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { addMemoryRecordFromPatch, loadAllRecords, PATCH_APPLY_CONTEXT, updateMemoryRecord, redactMemoryRecordForPrivacyPurge } from "./store";
import { listCandidates, updateCandidateStatus } from "./inbox";
import { classifyCaptureIntent } from "./capture-intent";
import { decideTrustedAutoEvidenceEligibility } from "./auto-evidence-policy";
import { verifyCandidateTranscriptSource, type TranscriptProofOptions } from "./transcript-proof";
import { loadConfig } from "./config";
import { attachVerification } from "./verifier";
import { applyCandidateMatch } from "./matching";
import { isAutoApplyEligibleCandidate } from "./trust";
import { hasSemanticReviewLineage } from "./semantic-lineage";
import { permitsSemanticAutoOperation, type SemanticAutoPermit } from "./semantic-auto-permit";
import { semanticAutoCurrentStateAllowsNewAdd } from "./semantic-auto-current-state";
import { semanticProposalSourceBindingMatches, hasSemanticFactRecordLineage, isSemanticFactEvidenceId } from "./semantic-source-binding";
import { renderMemoryToDisk } from "./render";
import { ensureMemoryDirs } from "./paths";
import { writeVaultPromotionReport } from "./vaultPromotion";
import { createDeletionTombstone, appendDeletionTombstone, isTombstonedRecord, readDeletionTombstones } from "./tombstones";
import { appendEvidenceRecordIfMissing, readEvidenceRecords, redactEvidenceForMemory } from "./evidence";
import { collectPrivacyCandidateCorrelations, purgeCorrelatedPrivacyArtifacts, redactPrivacyPatchForExecution, redactPrivacyPatchForPersistence, validatePrivacyArtifactSet } from "./privacy-artifacts";
import { affectedRecordIdsFromPatchOps, postMutationModeFromOps, runPostMutationChecks } from "./post-mutation-checks";
import type { EvidenceRecord, MemoryPatch, MemoryRecord, PatchOp, PatchSkip, PatchSkipReason } from "./types";

export interface ApplyPatchDirectOptions {
  selectedOpIds?: string[];
  now: string;
  trustedTranscriptOptions?: TranscriptProofOptions;
  semanticAutoPermit?: SemanticAutoPermit;
  semanticAutoExpectedGeneration?: number;
}

function isSelected(op: PatchOp, selected?: string[]): boolean { return selected ? selected.includes(op.op_id) : op.default_selected; }
function mergeUnique(existing: string[] | undefined, incoming: string[] | undefined): string[] | undefined { const merged = [...new Set([...(existing ?? []), ...(incoming ?? [])])]; return merged.length ? merged : undefined; }
function evidenceSupportsRecord(evidence: EvidenceRecord, record: MemoryRecord): boolean { return evidence.redaction_status !== "redacted" && evidence.redaction_status !== "deleted" && evidence.polarity === "supports" && evidence.profile_id === (record.profile_id ?? "legacy-default") && evidence.resource_id === (record.resource_id ?? "curation") && evidence.related_memory_ids.includes(record.id); }
function hasInvalidatedEvidence(root: string, op: PatchOp): boolean { const ids = new Set([...(op.record?.evidence ?? []), ...(op.to_record?.evidence ?? [])].map((ev) => ev.ref)); if (ids.size === 0) return false; return readEvidenceRecords(root).some((ev) => ids.has(ev.id) && (ev.redaction_status === "redacted" || ev.redaction_status === "deleted")); }
type ApplyDecision = { ok: true } | { ok: false; reason: PatchSkipReason; detail: string };
function reject(reason: PatchSkipReason, detail: string): ApplyDecision { return { ok: false, reason, detail }; }

function applyDecision(root: string, op: PatchOp, generatedBy: MemoryPatch["generated_by"], mode: MemoryPatch["mode"], explicitlySelected: boolean, proofOptions?: TranscriptProofOptions, semanticAutoPermit?: SemanticAutoPermit, semanticAutoExpectedGeneration?: number): ApplyDecision {
  const records = loadAllRecords(root); const byId = new Map(records.map((record) => [record.id, record]));
  if (op.op === "add" && !op.record) return reject("malformed_operation", `Add operation ${op.op_id} is missing its record.`);
  if (op.op === "supersede" && (!op.target_id || !op.to_record)) return reject("malformed_operation", `Supersede operation ${op.op_id} is missing its target or replacement record.`);
  if (op.op === "reject_candidate" && !op.candidate_id) return reject("malformed_operation", `Reject-candidate operation ${op.op_id} is missing its candidate.`);
  const incoming = op.record ?? op.to_record;
  const authorizedFact = mode === "auto" && explicitlySelected && generatedBy === "curator"
    && op.op === "add" && op.default_selected === true && op.risk === "low"
    && incoming?.memory_kind === "fact" && incoming.authority_plane === "belief"
    && consumeProjectFactPermit(root, op, semanticAutoPermit, semanticAutoExpectedGeneration);
  if (incoming && (hasSemanticFactRecordLineage(incoming)
    || op.supportingEvidence?.some(ev => isSemanticFactEvidenceId(ev.id)))) {
    if (op.op !== "add" || (mode === "auto" && !authorizedFact) || !explicitlySelected || generatedBy !== "curator"
      || !op.candidate_id || !listCandidates(root).some(c => c.id === op.candidate_id
        && c.status === "new" && c.evidence_refs.some(isSemanticFactEvidenceId))) {
      return reject("capture_policy_hold", "Semantic fact requires a source-bound explicitly selected curator add.");
    }
    if (records.some(rec => rec.status === "active" && rec.scope.type === incoming.scope.type
      && rec.scope.project === incoming.scope.project && rec.profile_id === incoming.profile_id
      && rec.resource_id === incoming.resource_id && rec.statement === incoming.statement)) {
      return reject("capture_policy_hold", "Exact statement already retained in this scope; review existing record.");
    }
  }
  const existingFact = op.target_id ? byId.get(op.target_id) : undefined;
  // No typed fact reclassification or replacement contract exists yet.
  // Leave the existing fact intact; normal contest/deprecate/delete remains.
  if (existingFact && hasSemanticFactRecordLineage(existingFact)
    && (op.op === "supersede" || op.op === "add_exception")) {
    return reject("capture_policy_hold", "Semantic fact replacement and directive-style exceptions require a separate governed contract.");
  }
  if (existingFact && hasSemanticFactRecordLineage(existingFact)
    && (op.op === "update" || op.op === "update_stability" || op.op === "flag_for_review" || op.op === "decay")) {
    const protectedFields = ["id","layer","scope","statement","evidence","tags","memory_kind","ruleType",
      "authority_plane","policy_ratification","normalized_key","resource_id","profile_id","thread_id",
      "applies_when","does_not_apply_when","known_exceptions","supersedes","superseded_by"] as const;
    if (protectedFields.some(key => Object.hasOwn(op.updates ?? {}, key)
      && JSON.stringify(op.updates?.[key]) !== JSON.stringify(existingFact[key]))) {
      return reject("capture_policy_hold", "Semantic fact identity and non-directive provenance are immutable under field updates.");
    }
  }
  if (op.candidate_id && (op.op === "add" || op.op === "supersede")) {
    const pending = listCandidates(root);
    const matching = pending.filter((item) => item.id === op.candidate_id);
    const candidate = matching.find((item) => item.status === "new");
    if (matching.length > 0 && !candidate) {
      return reject("target_terminal", `Candidate ${op.candidate_id} is terminal and cannot be promoted.`);
    }
    // Legacy manually authored patch fixtures can carry an informational
    // candidate_id without a stored inbox entry. Curator patches cannot.
    if (!candidate && generatedBy === "curator") {
      return reject("missing_candidate", `No pending candidate ${op.candidate_id} exists for promotion.`);
    }
    if (candidate) {
      if (candidate.worth_decision && candidate.worth_decision !== "candidate") {
        return reject("capture_policy_hold", `Candidate ${candidate.id} has memory-worth decision ${candidate.worth_decision}; promotion is prohibited.`);
      }
      // R4 proposition candidates are independently source-verifiable but
      // their model interpretation is not yet a ratified automatic-authority
      // policy. Neither forged metadata nor a second evidence reference may
      // silently grant automatic application before the semantic benchmark.
      const currentEvidence = readEvidenceRecords(root);
      const recurrence = recurrenceHold(candidate, pending, currentEvidence);
      if (recurrence) return reject("capture_policy_hold", recurrence === "mixed_recurrence"
        ? "Mixed or unverifiable recurrence evidence. Reject this candidate and capture a fresh instruction."
        : "Resolve conflicting pending instructions before applying this candidate.");
      const semanticLineage = hasSemanticReviewLineage(candidate, currentEvidence);
      const semanticConfig = loadConfig(root);
      const semanticAutoAllowed = authorizedFact || semanticLineage
        && mode === "auto" && explicitlySelected
        && generatedBy === "curator"
        && semanticConfig.curator.semanticAuto === "guarded-project"
        && semanticConfig.curator.autoCurate !== "off"
        && op.op === "add" && op.risk === "low" && op.default_selected === true
        && op.record?.layer === "L2"
        && (candidate.confidence ?? 0) >= semanticConfig.curator.minConfidence
        && (semanticConfig.curator.autoCurate !== "high-only"
          || (candidate.confidence ?? 0) >= semanticConfig.curator.autoCurateHighThreshold)
        && candidate.promotion_eligibility === "review_only"
        && candidate.poisoning_risk !== "high"
        // Canonical match/verification is freshly computed in the governed
        // transaction workspace. A model only assesses original user text,
        // not conflicts already stored in canonical memory.
        && semanticAutoCurrentStateAllowsNewAdd(root, candidate)
        && typeof semanticAutoExpectedGeneration === "number"
        && permitsSemanticAutoOperation(semanticAutoPermit, op, candidate,
          semanticAutoExpectedGeneration);
      if (semanticLineage && (!semanticAutoAllowed && (mode === "auto" || !explicitlySelected)
        || candidate.capture_source?.version !== 2)) {
        return reject("capture_policy_hold",
          `Semantic proposition ${candidate.id} requires intact v2 provenance and an explicitly selected supervised governed operation; mutable flags or recurrence cannot authorize automatic writes.`);
      }
      if (semanticLineage) {
        const evidence = currentEvidence.find((record) =>
          record.id === candidate.evidence_refs[0]);
        // The source A -> identical-text source B attack can rewrite BOTH
        // current candidate and stored evidence. Proof of the new B claim
        // does not authorize applying an unchanged proposal selected for A.
        // Recompute capture-derived IDs, compare the original proposal's
        // evidence snapshot, and only then reopen the trusted Pi transcript.
        if (!semanticProposalSourceBindingMatches(candidate, evidence, op)) {
          return reject("capture_policy_hold",
            `Semantic proposition ${candidate.id} is not bound to its original proposal and captured source identity.`);
        }
        const freshProof = evidence && verifyCandidateTranscriptSource(
          candidate, evidence, proofOptions);
        if (!freshProof?.verified
          || freshProof.source_hash !== candidate.capture_source?.original_message_sha256
          || freshProof.matched_session_id !== candidate.capture_source?.session_id
          || freshProof.matched_user_turn_id !== candidate.capture_source?.turn_id) {
          return reject("capture_policy_hold",
            `Semantic proposition ${candidate.id} lacks fresh original-turn transcript proof at governed apply.`);
        }
      }
      if (candidate.capture_intent === "not_memory" || candidate.capture_intent === "temporary_instruction") {
        return reject("capture_policy_hold", `Candidate ${candidate.id} was captured as ${candidate.capture_intent}; promotion is prohibited.`);
      }
      const current = classifyCaptureIntent(candidate.text);
      const noDurableCueOnly = current.intent === "not_memory"
        && current.reasons.length === 1
        && current.reasons[0] === "no_durable_intent";
      const explicitlyNonDurable = (current.intent === "temporary_instruction" || current.intent === "not_memory"
        || current.durability === "temporary" || current.durability === "task") && !noDurableCueOnly;
      if (explicitlyNonDurable) {
        return reject("capture_policy_hold", `Current capture policy classifies candidate ${candidate.id} as ${current.intent}/${current.durability} [${current.reasons.join(", ")}]; promotion is prohibited.`);
      }
      // no_durable_intent is an absence of a recognized cue, not an explicit
      // task-bound or rejected classification. Never auto-promote such a
      // candidate from an auto patch; deliberate manual review may approve it
      // only after the normal structured-evidence and record checks.
      if (noDurableCueOnly && candidate.capture_intent && (mode === "auto" || !explicitlySelected)) {
        return reject("capture_policy_hold", `Candidate ${candidate.id} has no currently recognized durability cue; promotion requires an explicit manual selection from a non-auto proposal.`);
      }
      // Revalidate the independent auto-source evidence gate at application.
      // A proposal's default_selected flag or prior verified marker is not
      // sufficient when its underlying evidence/configuration has changed.
      const cfg = loadConfig(root);
      const referenceFloor = cfg.curator.minEvidenceCount;
      if (candidate.evidence_refs.length < referenceFloor && (mode === "auto" || !explicitlySelected) && !semanticAutoAllowed) {
        const evidenceDecision = decideTrustedAutoEvidenceEligibility(candidate, readEvidenceRecords(root), cfg.curator, proofOptions);
        if (!evidenceDecision.eligible) {
          return reject("capture_policy_hold", `Candidate ${candidate.id} does not satisfy the current automatic evidence policy; explicit non-auto review is required.`);
        }
        const verified = attachVerification(root, applyCandidateMatch(candidate, loadAllRecords(root).filter((record) => record.status === "active")));
          const projectScope = candidate.scope_targets?.length === 1 ? candidate.scope_targets[0] : undefined;
          const proposed = op.record;
          const staleAutoConfig = mode === "auto"
            && (cfg.curator.autoCurate === "off"
              || (cfg.curator.autoCurate === "high-only"
                && (candidate.confidence ?? 0) < cfg.curator.autoCurateHighThreshold));
          const staleOrEditedPatch = !proposed
            || proposed.statement !== candidate.text
            || proposed.scope.type !== "project"
            || proposed.scope.project !== projectScope?.project
            || proposed.resource_id !== candidate.resource_id
            || proposed.profile_id !== candidate.profile_id;
          if (staleAutoConfig || staleOrEditedPatch
            || (candidate.confidence ?? 0) < cfg.curator.minConfidence
            || op.op !== "add" || op.risk !== "low" || op.default_selected !== true
            || !isAutoApplyEligibleCandidate(verified, cfg.governance.mode)) {
            return reject("capture_policy_hold", `Candidate ${candidate.id} failed the current automatic trust, scope, configuration, verification, or match gate.`);
          }
      }
      const replacement = op.record ?? op.to_record;
      if (replacement && replacement.statement !== candidate.text) {
        const edited = classifyCaptureIntent(replacement.statement);
        if (edited.intent === "temporary_instruction" || edited.intent === "not_memory"
          || edited.durability === "temporary" || edited.durability === "task") {
          return reject("capture_policy_hold", `Edited statement for candidate ${candidate.id} is ${edited.intent}/${edited.durability}; cannot bypass capture policy by editing a patch.`);
        }
      }
    }
  }
  const updateOps = ["update", "update_stability", "flag_for_review", "decay"];
  if (updateOps.includes(op.op) && (!op.target_id || !op.updates)) return reject("malformed_operation", `Update operation ${op.op_id} is missing its target or update fields.`);
  const targetOnlyOps = ["deprecate", "contest", "uncontest", "add_exception", "delete"];
  if (targetOnlyOps.includes(op.op) && !op.target_id) return reject("malformed_operation", `Operation ${op.op_id} is missing its target.`);
  if (op.op === "add_exception" && !op.updates) return reject("malformed_operation", `Operation ${op.op_id} is missing its exception fields.`);
  if ((op.record || op.to_record) && hasInvalidatedEvidence(root, op)) return reject("invalidated_evidence", `Operation ${op.op_id} references redacted or deleted evidence.`);
  if (op.requiresStructuredEvidence && (op.op === "add" || op.op === "supersede")) {
    const record = op.record ?? op.to_record;
    const validIds = new Set([...readEvidenceRecords(root).filter((item) => record && evidenceSupportsRecord(item, record)).map((item) => item.id), ...(op.supportingEvidence ?? []).filter((item) => record && evidenceSupportsRecord(item, record)).map((item) => item.id)]);
    if (record?.evidence.length && !record.evidence.some((item) => validIds.has(item.ref))) return reject("unresolved_evidence", `Operation ${op.op_id} has no verified structured evidence.`);
  }
  if (op.op === "add") { const id = op.record!.id; if (isTombstonedRecord(root, id)) return reject("tombstoned", `Record ${id} is tombstoned.`); if (byId.has(id)) return reject("duplicate_id", `Record ${id} already exists in canonical memory.`); return { ok: true }; }
  if (op.op === "reject_candidate") { const candidateId = op.candidate_id!; if (!listCandidates(root).some((candidate) => candidate.id === candidateId)) return reject("missing_candidate", `Candidate ${candidateId} does not exist.`); return { ok: true }; }
  if (op.target_id && isTombstonedRecord(root, op.target_id) && !(op.op === "delete" && op.deletion_mode === "privacy_purge")) return reject("tombstoned", `Target ${op.target_id} is tombstoned.`);
  if ([...updateOps, ...targetOnlyOps, "supersede"].includes(op.op)) { const target = op.target_id ? byId.get(op.target_id) : undefined; if (!target) return reject("missing_target", `Target ${op.target_id ?? "(missing)"} does not exist.`); if ((target.status === "deleted" || target.status === "superseded") && !(op.op === "delete" && op.deletion_mode === "privacy_purge")) return reject("target_terminal", `Target ${target.id} has terminal status ${target.status}.`); }
  if (op.op === "supersede") { if (op.target_id === op.to_record!.id) return reject("self_supersession", `A record cannot supersede itself: ${op.target_id}.`); if (byId.has(op.to_record!.id)) return reject("replacement_id_conflict", `Replacement record ${op.to_record!.id} already exists.`); }
  return { ok: true };
}

function markCandidateIfNew(root: string, id: string, status: "patched" | "rejected"): void { if (listCandidates(root).some((candidate) => candidate.id === id && candidate.status === "new")) updateCandidateStatus(root, id, status); }

function applyOp(root: string, patchId: string, op: PatchOp, now: string): void {
  for (const evidence of op.supportingEvidence ?? []) appendEvidenceRecordIfMissing(root, evidence);
  if (op.op === "add") { if (!op.record) throw new Error(`Patch op ${op.op_id} missing record`); addMemoryRecordFromPatch(root, op.record); return; }
  if (op.op === "decay" || op.op === "update" || op.op === "update_stability" || op.op === "flag_for_review") { if (!op.target_id || !op.updates) throw new Error(`Patch op ${op.op_id} missing update fields`); updateMemoryRecord(root, op.target_id, (record) => ({ ...record, ...op.updates }), PATCH_APPLY_CONTEXT); return; }
  if (op.op === "deprecate") { if (!op.target_id) throw new Error(`Patch op ${op.op_id} missing target_id`); updateMemoryRecord(root, op.target_id, (record) => ({ ...record, status: "deprecated", updated_at: now.slice(0, 10) }), PATCH_APPLY_CONTEXT); return; }
  if (op.op === "contest" || op.op === "uncontest") { if (!op.target_id) throw new Error(`Patch op ${op.op_id} missing target_id`); updateMemoryRecord(root, op.target_id, (record) => ({ ...record, status: op.op === "contest" ? "contested" : "active", evidence: op.reason ? [...record.evidence, { type: "manual", ref: patchId, note: op.reason }] : record.evidence, updated_at: now.slice(0, 10) }), PATCH_APPLY_CONTEXT); return; }
  if (op.op === "add_exception") { if (!op.target_id || !op.updates) throw new Error(`Patch op ${op.op_id} missing exception fields`); updateMemoryRecord(root, op.target_id, (record) => ({ ...record, applies_when: mergeUnique(record.applies_when, op.updates?.applies_when), does_not_apply_when: mergeUnique(record.does_not_apply_when, op.updates?.does_not_apply_when), known_exceptions: mergeUnique(record.known_exceptions, op.updates?.known_exceptions), updated_at: now.slice(0, 10) }), PATCH_APPLY_CONTEXT); return; }
  if (op.op === "delete") {
    if (!op.target_id) throw new Error("Delete operation missing target");
    const id = op.target_id;
    const mode = op.deletion_mode ?? "audit_preserving";
    const reason = op.deletion_reason ?? "other";
    const targets = loadAllRecords(root).filter(record => record.id === id);
    if (targets.length !== 1) throw new Error("Delete target identity is missing or ambiguous");
    const record = targets[0]!;
    const content = JSON.stringify({ statement: record.statement, evidence: record.evidence, tags: record.tags });
    const proposedTombstone = createDeletionTombstone({
      resource_id: mode === "privacy_purge" ? undefined : record.resource_id,
      profile_id: mode === "privacy_purge" ? undefined : record.profile_id,
      deleted_record_id: id, deletion_mode: mode, deletion_reason: reason, content, now,
    });
    if (mode === "privacy_purge") {
      const tombstone = appendDeletionTombstone(root, proposedTombstone);
      if (tombstone.deletion_mode !== "privacy_purge"
        || !redactMemoryRecordForPrivacyPurge(root, id, PATCH_APPLY_CONTEXT)) {
        throw new Error("Privacy purge canonical redaction failed");
      }
      redactEvidenceForMemory(root, id);
      // Include the pre-redaction statement in the existing managed derivative
      // cleanup, not in any durable diagnostic or exception message.
      if (record.statement !== "[deleted]") purgeCorrelatedPrivacyArtifacts(root, id, [record.statement]);
      const after = loadAllRecords(root).filter(item => item.id === id);
      const tombstones = readDeletionTombstones(root).filter(item => item.deleted_record_id === id);
      const evidence = readEvidenceRecords(root).filter(item => item.related_memory_ids.includes(id));
      if (after.length !== 1 || after[0]!.status !== "deleted" || after[0]!.statement !== "[deleted]"
        || after[0]!.evidence.length !== 1 || after[0]!.evidence[0]!.type !== "deletion"
        || after[0]!.evidence[0]!.ref !== tombstone.id
        || tombstones.length !== 1 || tombstones[0]!.deletion_mode !== "privacy_purge"
        || evidence.some(item => item.redaction_status !== "deleted" || item.source_summary !== "[deleted]"
          || item.source_excerpt !== undefined || item.excerpt_hash !== undefined)) {
        throw new Error("Privacy purge postcondition failed");
      }
      return;
    }
    if (!updateMemoryRecord(root, id, item => ({ ...item, status: "deleted", updated_at: now.slice(0, 10) }), PATCH_APPLY_CONTEXT))
      throw new Error("Audit deletion canonical update failed");
    if (appendDeletionTombstone(root, proposedTombstone).deletion_mode !== "audit_preserving")
      throw new Error("Audit deletion tombstone postcondition failed");
    return;
  }
  if (op.op === "supersede") { if (!op.target_id || !op.to_record) throw new Error(`Patch op ${op.op_id} missing supersede fields`); const invalidationDate = op.to_record.created_at || now.slice(0, 10); const replacement = { ...op.to_record, supersedes: [...new Set([...(op.to_record.supersedes ?? []), op.target_id])], valid_from: op.to_record.valid_from ?? invalidationDate, updated_at: now.slice(0, 10) }; updateMemoryRecord(root, op.target_id, (record) => ({ ...record, status: "superseded", superseded_by: [...new Set([...record.superseded_by, replacement.id])], valid_to: record.valid_to ?? invalidationDate, invalidated_by: record.invalidated_by ?? replacement.id, validity_reason: record.validity_reason ?? `Superseded by ${replacement.id}.`, updated_at: now.slice(0, 10) }), PATCH_APPLY_CONTEXT); addMemoryRecordFromPatch(root, replacement); return; }
  if (op.op === "reject_candidate") { if (!op.candidate_id) throw new Error(`Patch op ${op.op_id} missing candidate_id`); updateCandidateStatus(root, op.candidate_id, "rejected"); return; }
  if (op.op === "promote_to_vault_candidate") { writeVaultPromotionReport(root, patchId, op); return; }
}

function validatePatchId(patchId: string): void { if (!patchId || basename(patchId) !== patchId || patchId === "." || patchId === "..") throw new Error("Invalid patch ID: path components are not allowed"); }
export function writePatchFile(root: string, patch: MemoryPatch): string { validatePatchId(patch.patch_id); const paths = ensureMemoryDirs(root); const file = join(paths.patches, `${patch.patch_id}.json`); writeFileSync(file, `${JSON.stringify(patch, null, 2)}\n`, "utf-8"); return file; }
export function listPatchFiles(root: string): string[] { const paths = ensureMemoryDirs(root); return readdirSync(paths.patches).filter((name) => name.endsWith(".json")).map((name) => name.replace(/\.json$/, "")).sort(); }
export function readPatchFile(root: string, patchId: string): MemoryPatch { const paths = ensureMemoryDirs(root); const normalizedId = patchId.endsWith(".json") ? patchId.slice(0, -5) : patchId; validatePatchId(normalizedId); const file = join(paths.patches, `${normalizedId}.json`); if (!existsSync(file)) throw new Error(`Patch not found: ${patchId}`); const parsed = JSON.parse(readFileSync(file, "utf-8")) as Omit<MemoryPatch, "skipped_ops"> & { skipped_ops?: Array<PatchSkip | string> }; return { ...parsed, skipped_ops: (parsed.skipped_ops ?? []).map((entry): PatchSkip => typeof entry === "string" ? { op_id: entry, reason: "legacy_unknown", detail: "Historical patch did not record why this operation was skipped." } : entry) }; }

export function applyPatchDirect(root: string, patch: MemoryPatch, options: ApplyPatchDirectOptions): MemoryPatch {
  const privacyTargets = patch.ops.filter((op) => isSelected(op, options.selectedOpIds) && op.op === "delete" && op.deletion_mode === "privacy_purge" && op.target_id).map((op) => op.target_id!);
  // A caller can still possess an old, unredacted proposal after privacy
  // deletion. Execution must check that original op for tombstones, but its
  // *returned receipt* and latest-view patch must never persist old payloads.
  // This also covers no-canonical-change tombstoned replays.
  const alreadyPurged = new Set(readDeletionTombstones(root)
    .filter((tombstone) => tombstone.deletion_mode === "privacy_purge")
    .map((tombstone) => tombstone.deleted_record_id));
  const tombstonedTargets = [...new Set(patch.ops.flatMap((op) =>
    [op.target_id, op.record?.id, op.to_record?.id].filter(
      (id): id is string => typeof id === "string" && alreadyPurged.has(id))))];
  const persistencePrivacyTargets = [...new Set([...privacyTargets, ...tombstonedTargets])];
  if (privacyTargets.length > 0) validatePrivacyArtifactSet(root);
  const correlatedCandidateIds = privacyTargets.length > 0 ? collectPrivacyCandidateCorrelations(root, privacyTargets) : [];
  const executionPatch = redactPrivacyPatchForExecution(patch, privacyTargets, correlatedCandidateIds);
  writePatchFile(root, redactPrivacyPatchForPersistence(patch, persistencePrivacyTargets, correlatedCandidateIds));
  for (const targetId of privacyTargets) purgeCorrelatedPrivacyArtifacts(root, targetId);
  const applied_ops: string[] = []; const skipped_ops: PatchSkip[] = [];
  for (const op of executionPatch.ops) { const selected = isSelected(op, options.selectedOpIds); const decision = selected ? applyDecision(root, op, executionPatch.generated_by, executionPatch.mode, options.selectedOpIds?.includes(op.op_id) === true, options.trustedTranscriptOptions, options.semanticAutoPermit, options.semanticAutoExpectedGeneration) : reject("not_selected", `Operation ${op.op_id} was not selected for application.`); if (decision.ok) { applyOp(root, patch.patch_id, op, options.now); applied_ops.push(op.op_id); } else skipped_ops.push({ op_id: op.op_id, ...(op.candidate_id ? { candidate_id: op.candidate_id } : {}), reason: decision.reason, detail: decision.detail }); }
  const candidateIds = [...new Set(executionPatch.ops.flatMap((op) => op.candidate_id ? [op.candidate_id] : []))];
  for (const candidateId of candidateIds) { const candidateOps = executionPatch.ops.filter((op) => op.candidate_id === candidateId); const appliedCount = candidateOps.filter((op) => applied_ops.includes(op.op_id)).length; const selectedCount = candidateOps.filter((op) => isSelected(op, options.selectedOpIds)).length; if (appliedCount === candidateOps.length) markCandidateIfNew(root, candidateId, "patched"); else if (selectedCount > 0 && appliedCount === 0) { const selectedSkips = skipped_ops.filter((skip) => skip.candidate_id === candidateId && candidateOps.some((op) => op.op_id === skip.op_id)); if (!selectedSkips.every((skip) => skip.reason === "unresolved_evidence" || skip.reason === "capture_policy_hold")) markCandidateIfNew(root, candidateId, "rejected"); } }
  const status: MemoryPatch["status"] = applied_ops.length === 0 && skipped_ops.length > 0 ? "rejected_at_apply" : skipped_ops.length > 0 ? "partially_applied" : "applied";
  const appliedPatch: MemoryPatch = { ...executionPatch, status, applied_at: options.now, applied_ops, skipped_ops };
  const persistedPatch = redactPrivacyPatchForPersistence(appliedPatch, persistencePrivacyTargets, correlatedCandidateIds); writePatchFile(root, persistedPatch);
  const appliedOps = executionPatch.ops.filter((op) => applied_ops.includes(op.op_id));
  const privacyProjectionTargets = appliedOps.flatMap(op =>
    op.op === "delete" && op.deletion_mode === "privacy_purge" && op.target_id ? [op.target_id] : []);
  renderMemoryToDisk(root, undefined, privacyProjectionTargets);
  const findings = runPostMutationChecks({ root, patchId: patch.patch_id, ops: appliedOps, affectedRecordIds: affectedRecordIdsFromPatchOps(appliedOps), mode: postMutationModeFromOps(appliedOps), phase: "post_patch" });
  if (appliedOps.some(op => op.op === "delete" && op.deletion_mode === "privacy_purge") && findings.some(f => f.severity === "error")) throw new Error("Privacy purge post-mutation validation failed");
  return persistedPatch;
}
