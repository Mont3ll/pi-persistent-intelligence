import { createHash } from "node:crypto";
import { appendSessionActivity, collectSessionActivity, type CaptureActivityAction } from "./capture-activity";
import { hasProcessedMessage, readCaptureCheckpoint, writeCaptureCheckpoint } from "./capture-checkpoint";
import { materializeSemanticCaptureCandidates } from "./semantic-capture-materialize";
import { classifyCaptureIntent, localProjectContext } from "./capture-intent";
import { buildCaptureSourceAttribution } from "./capture-provenance";
import { appendOrReinforceCandidate, findExactActiveCanonical, normalizedPreferenceKey } from "./capture-recurrence";
import { resolveCaptureScopes } from "./capture-scope";
import { loadConfig } from "./config";
import { appendDailyLog } from "./daily";
import { appendEvidenceRecordIfMissing } from "./evidence";
import { readJsonl, writeJsonl } from "./jsonl";
import { scoreMemoryWorth } from "./memory-worth";
import { ensureMemoryDirs } from "./paths";
import { resolveProjectIdentity } from "./profile";
import { scanSecrets, shouldBlockPersistence } from "./secret-scanner";
import { buildCandidateTrustMetadata } from "./trust";
import type { CaptureCandidate, CaptureEventOutcome, CaptureIntent, CaptureScopeTarget, MemoryRuleType, ProjectIdentity } from "./types";

export interface CaptureTurnInput {
  session_id: string;
  turn_id: string;
  message: string;
  launch_cwd: string;
  actions: CaptureActivityAction[];
  resolver?: (path: string) => ProjectIdentity;
  persistedUserTurn?: () => { turnId: string; text: string } | null;
  explicit_project_mentions?: string[];
  now?: string;
}

export interface CaptureTurnResult {
  processed_turn_id: string;
  candidates_created: number;
  candidates_reinforced: number;
  already_represented: number;
  daily_only: number;
  rejected: number;
  skipped_checkpointed: boolean;
}

export interface CaptureEvent {
  id: string;
  session_id: string;
  turn_id: string;
  message_hash: string;
  outcome: CaptureEventOutcome;
  intent: CaptureIntent | "project_fact" | "project_objective";
  reason: string;
  scope_types: string[];
  created_at: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function appendCaptureEvent(root: string, event: CaptureEvent): void {
  const paths = ensureMemoryDirs(root);
  const config = loadConfig(root);
  const rows = readJsonl<CaptureEvent>(paths.runtime.captureEvents).filter((item) => item.id !== event.id);
  rows.push(event);
  writeJsonl(paths.runtime.captureEvents, rows.slice(-config.capture.activityRetentionCount));
}

export function listCaptureEvents(root: string): CaptureEvent[] {
  return readJsonl<CaptureEvent>(ensureMemoryDirs(root).runtime.captureEvents);
}

function candidateRuleType(intent: CaptureIntent, text: string): MemoryRuleType {
  if (intent === "user_preference") return /\bavoid(?:ing)?\b/i.test(text) ? "avoid_pattern" : "preference";
  if (intent === "project_convention") return "convention";
  if (intent === "workflow_playbook") return "workflow";
  return "correction";
}

function globalTarget(scopes: CaptureScopeTarget[]): boolean {
  return scopes.some((scope) => scope.type === "global");
}

function emptyResult(turnId: string): CaptureTurnResult {
  return { processed_turn_id: turnId, candidates_created: 0, candidates_reinforced: 0, already_represented: 0, daily_only: 0, rejected: 0, skipped_checkpointed: false };
}

export function processCaptureTurn(root: string, input: CaptureTurnInput): CaptureTurnResult {
  const now = input.now ?? new Date().toISOString();
  const messageHash = hash(input.message.trim());
  const processingHash = hash(`${input.turn_id}:${input.message.trim()}`);
  const checkpoint = readCaptureCheckpoint(root, input.session_id);
  if (hasProcessedMessage(checkpoint, processingHash)) return { ...emptyResult(input.turn_id), skipped_checkpointed: true };

  const config = loadConfig(root);
  const activity = collectSessionActivity({
    session_id: input.session_id,
    turn_id: input.turn_id,
    launch_cwd: input.launch_cwd,
    actions: input.actions,
    resolver: input.resolver,
    explicit_project_mentions: input.explicit_project_mentions,
    now,
  });
  appendSessionActivity(root, activity, config);

  const result = emptyResult(input.turn_id);
  const intent = classifyCaptureIntent(input.message);
  const context = intent.reasons[0] === "no_durable_intent" ? localProjectContext(input.message) : undefined;
  let outcome: CaptureEventOutcome = "rejected";
  let reason = intent.reasons[0] ?? "not_memory";
  let scopes: CaptureScopeTarget[] = [];

  if (shouldBlockPersistence(scanSecrets(input.message))) {
    result.rejected++;
    reason = "secret_detected";
  } else if (intent.intent === "temporary_instruction") {
    appendDailyLog(root, now.slice(0, 10), `<!-- ${now} -->\n## Temporary preference\n- ${input.message.trim().slice(0, 300)}`);
    result.daily_only++;
    outcome = "daily_only";
    reason = "temporary_instruction";
  } else if (context) {
    // Use the host entry identity, never the checkpoint timestamp or a
    // guessed ID. Existing fact review rechecks the transcript at apply.
    try {
      const turn = input.persistedUserTurn?.();
      const projectId = (input.resolver ?? resolveProjectIdentity)(input.launch_cwd).project_id;
      if (!turn || !turn.turnId || turn.text !== input.message || !projectId || scanSecrets(turn.text).findings.length) {
        result.rejected++;
        reason = "project_context_source_unavailable";
      } else {
        const original = { sessionId: input.session_id, turnId: turn.turnId, text: turn.text };
        const sourceSha256 = hash(turn.text);
        const quote = turn.text.trim();
        const start = turn.text.indexOf(quote);
        const summary = materializeSemanticCaptureCandidates(root, original, {
          sourceSessionId: original.sessionId, sourceTurnId: original.turnId, sourceSha256,
          typedReviewProjectId: projectId, outcome: "proposed", canonicalWrites: 0,
          automaticPromotionAuthorized: false,
          entries: [{ start, end: start + quote.length, quote, projectId,
            originalSourceSha256: sourceSha256, proposedMemoryKind: "fact",
            route: "review_required", reason: "fact_requires_review", automaticPromotionAuthorized: false }],
        }, projectId, now);
        result.candidates_created = summary.created;
        result.already_represented = summary.already_present;
        result.rejected = summary.rejected + summary.held;
        outcome = summary.created ? "candidate_created" : summary.already_present ? "candidate_already_represented" : "rejected";
        reason = result.rejected ? "project_context_held" : context;
        scopes = [{ type: "project", project: projectId, confidence: 0.9, basis: ["session_project"] }];
      }
    } catch {
      // Leave this turn retryable after writer contention or recovery.
      appendCaptureEvent(root, {
        id: "capture_event_" + hash(input.session_id + ":" + input.turn_id + ":" + messageHash).slice(0, 20),
        session_id: input.session_id, turn_id: input.turn_id, message_hash: messageHash,
        outcome: "rejected", intent: context, reason: "project_context_capture_failed", scope_types: [], created_at: now,
      });
      result.rejected++;
      return result;
    }
  } else if (intent.intent === "not_memory") {
    result.rejected++;
  } else {
    const launchProject = (input.resolver ?? resolveProjectIdentity)(input.launch_cwd);
    scopes = resolveCaptureScopes({
      text: input.message,
      decision: intent,
      launch_project: launchProject,
      activity: [activity],
    });
    const durability = globalTarget(scopes) ? "user_global" : "project";
    const trustClass = intent.intent === "behavior_correction" ? "user_correction" : "direct_user_instruction";
    const trust = buildCandidateTrustMetadata(trustClass, durability);
    const worth = scoreMemoryWorth({
      observation: input.message,
      explicitUserRequest: true,
      durability: globalTarget(scopes) ? "long_term" : "project",
      scope: scopes.map((scope) => scope.project ?? scope.type).join(","),
      evidenceStrength: 0.9,
      operationalImpact: intent.intent === "user_preference" ? 0.6 : 0.8,
    });
    if (worth.decision === "daily_only") {
      appendDailyLog(root, now.slice(0, 10), `<!-- ${now} -->\n## Temporary preference\n- ${input.message.trim().slice(0, 300)}`);
      result.daily_only++;
      outcome = "daily_only";
      reason = "memory_worth_daily_only";
    } else {
      const canonicalMatch = worth.decision === "candidate" ? findExactActiveCanonical(
        root, input.message, scopes, {
          session_id: input.session_id,
          launch_cwd: input.launch_cwd,
          project_id: launchProject.project_id,
          recent_files_touched: input.actions
            .filter((action) => action.kind === "read" || action.kind === "write")
            .map((action) => (action as { path: string }).path),
        },
      ) : null;
      if (canonicalMatch) {
        result.already_represented++;
        outcome = "candidate_already_represented";
        reason = "active_canonical_exact_match";
      } else {
        const key = normalizedPreferenceKey(input.message, intent.intent);
        const groupHash = hash(`${messageHash}:${input.session_id}`).slice(0, 20);
        const sourceRef = `session:${input.session_id}:turn:${input.turn_id}`;
        const capturedText = input.message.trim().slice(0, 300).replace(/\s+/g, " ");
        const captureSource = buildCaptureSourceAttribution(input.session_id, input.turn_id, input.message, capturedText);
        const evidence = appendEvidenceRecordIfMissing(root, {
          id: "",
          resource_id: "curation",
          profile_id: "legacy-default",
          created_at: now,
          source_kind: "conversation",
          source_session_id: input.session_id,
          source_turn_id: input.turn_id,
          source_message_sha256: captureSource.original_message_sha256,
          source_identity_quality: captureSource.identity_quality,
          source_ref: sourceRef,
          source_summary: input.message.trim().slice(0, 300).replace(/\s+/g, " "),
          trust_class: trustClass,
          polarity: "supports",
          durability_signal: durability,
          related_memory_ids: [],
          scope_level: scopes.length === 1 ? scopes[0].type : "multi",
          tags: ["capture-evidence"],
          notes: "capture_evidence_v1",
        });
        const candidate: CaptureCandidate = {
          id: `cap_pref_${groupHash}`,
          created_at: now,
          source: { type: trustClass, ref: sourceRef },
          text: capturedText,
          capture_source: captureSource,
          tags: [...new Set(["capture", intent.intent, ...intent.applicability])],
          evidence_refs: [evidence.id],
          evidence_ids: [evidence.id],
          confidence: intent.confidence,
          status: "new",
          ruleType: candidateRuleType(intent.intent, input.message),
          memory_kind: "instruction",
          worth_decision: worth.decision,
          worth_score: worth.worth_score,
          worth_reasons: worth.reasons,
          ...trust,
          promotion_eligibility: globalTarget(scopes) ? "review_only" : trust.promotion_eligibility,
          capture_group_id: `capture_group_${groupHash}`,
          capture_intent: intent.intent,
          scope_targets: scopes,
          normalized_preference_key: key,
          recurrence_count: 1,
          source_session_ids: [input.session_id],
          source_turn_ids: [`${input.session_id}:${input.turn_id}`],
          activity_evidence_ids: [activity.id],
          proposed_applies_when: intent.applicability,
        };
        const persisted = appendOrReinforceCandidate(root, candidate);
        if (persisted.action === "created") {
          result.candidates_created++;
          outcome = "candidate_created";
        } else {
          result.candidates_reinforced++;
          outcome = "candidate_reinforced";
        }
        reason = intent.reasons[0] ?? "captured";
      }
    }
  }

  appendCaptureEvent(root, {
    id: `capture_event_${hash(`${input.session_id}:${input.turn_id}:${messageHash}`).slice(0, 20)}`,
    session_id: input.session_id,
    turn_id: input.turn_id,
    message_hash: messageHash,
    outcome,
    intent: context ?? intent.intent,
    reason,
    scope_types: scopes.map((scope) => scope.type),
    created_at: now,
  });
  writeCaptureCheckpoint(root, {
    session_id: input.session_id,
    last_turn_id: input.turn_id,
    processed_message_hashes: [...(checkpoint?.processed_message_hashes ?? []), processingHash],
    updated_at: now,
  });
  return result;
}
