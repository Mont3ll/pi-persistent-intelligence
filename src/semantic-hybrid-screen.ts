import { proposeTypedSemanticReview, type OriginalTurn, type SemanticAdapter } from "./semantic-assessment";

// Only a veto. Even agreement cannot construct a patch or mint a permit.
export async function hybridInstructionScreen(
  source: OriginalTurn, primary: SemanticAdapter, confirmation: SemanticAdapter,
  current: () => boolean,
): Promise<string | null> {
  const turn = Object.freeze({ ...source });
  if (!primary || !confirmation || primary === confirmation) return "hybrid_adapter_invalid";
  for (const adapter of [primary, confirmation]) {
    if (!current()) return "hybrid_state_changed";
    const review = await proposeTypedSemanticReview(turn, adapter);
    if (!current()) return "hybrid_state_changed";
    if (review.status !== "proposal_only") return "hybrid_assessment_unavailable";
    const propositions = review.result.propositions;
    const p = propositions[0];
    if (propositions.length !== 1 || !p || p.start !== 0 || p.end !== turn.text.length
      || p.quote !== turn.text) return "hybrid_incomplete_or_mixed";
    if (p.kind === "task" || p.kind === "event" || p.duration === "bounded"
      || p.disposition === "temporary") return "hybrid_temporal_hold";
    if (p.scope !== "project" || p.duration !== "standing" || p.disposition !== "durable"
      || p.endorsement !== "direct_user") return "hybrid_authority_unresolved";
    if (p.kind === "fact") return "hybrid_fact_context_only_review";
    if (p.kind !== "instruction") return "hybrid_kind_unresolved";
  }
  return null;
}
