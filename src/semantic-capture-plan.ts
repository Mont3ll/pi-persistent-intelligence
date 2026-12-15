import { createHash } from "node:crypto";
import {
  proposeSemanticReview,
  type OriginalTurn, type SemanticAdapter,
  type SemanticReview, type SemanticProposition,
} from "./semantic-assessment";

/**
 * Authenticated semantic propositions are distinct from candidate authority.
 * This module neither writes the inbox nor grants automatic patch selection.
 * The original Pi transcript, project identity and apply-time policy still
 * need independent verification before any L2 promotion.
 */
export type SemanticCaptureRoute =
  | "durable_candidate"
  | "review_required"
  | "daily_only"
  | "not_memory";
export type SemanticCaptureReason =
  | "direct_standing_project_rule"
  | "global_requires_review"
  | "unknown_scope_or_duration"
  | "not_directly_endorsed"
  | "time_bounded"
  | "uncertain_disposition"
  | "multi_proposition_requires_review"
  | "oversized_proposition"
  | "fact_requires_review"
  | "typed_instruction_requires_review"
  | "typed_kind_requires_review"
  | "model_abstained"
  | "untrusted_source";

export interface SemanticCaptureEntry {
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  readonly route: SemanticCaptureRoute;
  readonly reason: SemanticCaptureReason;
  readonly proposedMemoryKind?: "fact";
  /** Candidate source span, never model-authorized promotion. */
  readonly originalSourceSha256: string;
  readonly projectId?: string;
  readonly automaticPromotionAuthorized: false;
}
export interface SemanticCapturePlan {
  readonly sourceSessionId: string;
  readonly sourceTurnId: string;
  readonly sourceSha256: string;
  readonly outcome: "proposed" | "abstain";
  /** Negative-only: an explicit validated typed proposal requests a turn
   * review fence, even if none of its propositions can accrue. */
  readonly typedReviewProjectId?: string;
  readonly entries: readonly SemanticCaptureEntry[];
  readonly canonicalWrites: 0;
  readonly automaticPromotionAuthorized: false;
}

/** Accrual is weaker than automatic eligibility. Keep the existing planner
 * routes stable; only directly endorsed standing project propositions from
 * a multi-proposition plan get this additional supervised lane. */
export function isMixedSemanticReviewCandidate(plan: SemanticCapturePlan, entry: SemanticCaptureEntry): boolean {
  return plan.outcome === "proposed" && plan.entries.length > 1
    && entry.route === "review_required"
    && entry.reason === "multi_proposition_requires_review"
    && !!entry.projectId && entry.quote.length > 0 && entry.quote.length <= 300
    && entry.automaticPromotionAuthorized === false;
}

/** Explicit typed instructions always accrue through the supervised review
 * namespace, even for a singleton whole turn. No automatic permit is added. */
export function isTypedInstructionReviewCandidate(plan: SemanticCapturePlan, entry: SemanticCaptureEntry): boolean {
  return plan.outcome === "proposed" && entry.route === "review_required"
    && entry.reason === "typed_instruction_requires_review" && !!entry.projectId
    && entry.quote.length > 0 && entry.quote.length <= 300
    && entry.automaticPromotionAuthorized === false && entry.proposedMemoryKind === undefined;
}

/** Global accrual never implies automatic authority or a project downgrade. */
export function isGlobalSemanticReviewCandidate(plan: SemanticCapturePlan, entry: SemanticCaptureEntry): boolean {
  return plan.outcome === "proposed" && entry.route === "review_required"
    && entry.reason === "global_requires_review" && entry.projectId === undefined
    && entry.quote.length > 0 && entry.quote.length <= 300
    && entry.automaticPromotionAuthorized === false;
}

export const SEMANTIC_GLOBAL_CAPTURE_CLASSIFICATION = Object.freeze({
  tags: Object.freeze(["capture", "user_preference", "semantic-proposition"]),
  ruleType: "convention" as const,
  captureIntent: "user_preference" as const,
  memoryKind: "instruction" as const,
});

/** Classification is fixed by the narrow source-v2 project lane, not by
 * editable inbox fields or the assessor. Keep capture and automatic policy
 * on the same versioned definition. */
export const SEMANTIC_PROJECT_CAPTURE_CLASSIFICATION = Object.freeze({
  tags: Object.freeze(["capture", "project_convention", "semantic-proposition"]),
  ruleType: "convention" as const,
  captureIntent: "project_convention" as const,
  memoryKind: "instruction" as const,
});

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

function route(p: SemanticProposition, mixed: boolean): [SemanticCaptureRoute, SemanticCaptureReason] {
  if (p.endorsement !== "direct_user") return ["review_required", "not_directly_endorsed"];
  if (p.disposition === "uncertain") return ["review_required", "uncertain_disposition"];
  if (p.disposition === "not_memory") return ["not_memory", "uncertain_disposition"];
  if (p.disposition === "temporary" || p.duration === "bounded"
    || p.scope === "session") return ["daily_only", "time_bounded"];
  if (p.duration !== "standing" || p.scope === "unknown")
    return ["review_required", "unknown_scope_or_duration"];
  if (p.scope === "global") return ["review_required", "global_requires_review"];
  if (mixed) return ["review_required", "multi_proposition_requires_review"];
  if (p.quote.length > 300) return ["review_required", "oversized_proposition"];
  return ["durable_candidate", "direct_standing_project_rule"];
}

/**
 * A candidate route is deliberately weaker than automatic authorization.
 * The single-proposition fast path lets a future governed auto-promoter act
 * only after it verifies original transcript proof and a fresh semantic gate.
 */
export function planSemanticCapture(
  original: OriginalTurn,
  reviewed: SemanticReview,
  projectId: string,
): SemanticCapturePlan {
  const sourceSha256 = digest(original.text);
  const base = {
    sourceSessionId: original.sessionId,
    sourceTurnId: original.turnId,
    sourceSha256,
    canonicalWrites: 0 as const,
    automaticPromotionAuthorized: false as const,
  };
  if (!original.sessionId || !original.turnId || !projectId
    || reviewed.status !== "proposal_only" || reviewed.result.sourceHash !== sourceSha256) {
    return Object.freeze({
      ...base, outcome: "abstain", entries: Object.freeze([]),
    });
  }
  const ps = reviewed.result.propositions;
  const mixed = ps.length !== 1;
  const entries: SemanticCaptureEntry[] = [];
  for (const p of ps) {
    // Typed reviews must go through the explicit typed planner. Never erase
    // their kind by treating them as legacy instruction proposals.
    if (Object.hasOwn(p, "kind") || original.text.slice(p.start, p.end) !== p.quote) {
      return Object.freeze({ ...base, outcome: "abstain", entries: Object.freeze([]) });
    }
    const [proposedRoute, proposedReason] = route(p, mixed);
    entries.push(Object.freeze({
      start: p.start,
      end: p.end,
      quote: p.quote,
      route: proposedRoute,
      reason: proposedReason,
      originalSourceSha256: sourceSha256,
      ...(p.scope === "project" ? { projectId } : {}),
      automaticPromotionAuthorized: false as const,
    }));
  }
  return Object.freeze({ ...base, outcome: "proposed", entries: Object.freeze(entries) });
}

export async function proposeSemanticCapturePlan(
  original: OriginalTurn,
  projectId: string,
  adapter: SemanticAdapter,
): Promise<SemanticCapturePlan> {
  const assessed = await proposeSemanticReview(original, adapter);
  return planSemanticCapture(original, assessed, projectId);
}
