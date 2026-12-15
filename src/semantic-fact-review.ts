import { planSemanticCapture, isMixedSemanticReviewCandidate, type SemanticCapturePlan, type SemanticCaptureEntry } from "./semantic-capture-plan";
import { semanticRequest, validateSemanticProposal, type OriginalTurn, type SemanticReview } from "./semantic-assessment";

/** Explicitly supplied advisory kind classification, not write authorization.
 * Existing untyped planner/benchmark remain unchanged. Only exact validated
 * standing direct-user project propositions may enter this factual lane. */
export interface SemanticFactSelection {
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  readonly kind: "fact";
}
export function planSemanticFactReview(original: OriginalTurn, review: SemanticReview,
  projectId: string, selections: readonly SemanticFactSelection[]): SemanticCapturePlan {
  const checked = review.status === "proposal_only"
    ? validateSemanticProposal(semanticRequest(original), review.result) : review;
  const plan = planSemanticCapture(original, checked, projectId);
  const abstain = (): SemanticCapturePlan => Object.freeze({...plan, outcome:"abstain" as const, entries:Object.freeze([])});
  if (plan.outcome !== "proposed" || !Array.isArray(selections) || !selections.length || selections.length > 12) return abstain();
  const entries: SemanticCaptureEntry[] = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (!selection || selection.kind !== "fact" || typeof selection.quote !== "string") return abstain();
    const key = JSON.stringify([selection.start,selection.end,selection.quote]);
    if (seen.has(key)) return abstain();
    seen.add(key);
    const entry = plan.entries.find(e => e.start === selection.start && e.end === selection.end && e.quote === selection.quote);
    if (!entry || entry.projectId !== projectId || entry.quote.length > 300
      || (entry.route !== "durable_candidate" && !isMixedSemanticReviewCandidate(plan, entry))) return abstain();
    entries.push(Object.freeze({...entry, route:"review_required" as const, reason:"fact_requires_review" as const,
      proposedMemoryKind:"fact" as const}));
  }
  return Object.freeze({...plan,entries:Object.freeze(entries)});
}
