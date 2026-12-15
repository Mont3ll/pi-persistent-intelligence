import {
  semanticRequest,inspectTypedSemanticProposal,validateSemanticProposal,proposeTypedSemanticReview,
  type OriginalTurn,type SemanticAdapter,type TypedSemanticReview,
} from "./semantic-assessment";
import {planSemanticCapture,isMixedSemanticReviewCandidate,isGlobalSemanticReviewCandidate,type SemanticCapturePlan,type SemanticCaptureEntry} from "./semantic-capture-plan";

/** Explicit opt-in typed planning; no legacy fallback or host dispatch.
 * Revalidate the entire normalized typed envelope against the original turn.
 * The existing planner supplies scope/duration/endorsement routing. Only
 * supported project facts and project/global instructions may accrue.
 * Event/task/unknown kinds, unsupported scopes and ambiguity remain held.
 */
export function planTypedSemanticCapture(original:OriginalTurn, reviewed:TypedSemanticReview, projectId:string):SemanticCapturePlan{
  const abstained={status:"abstain" as const,reason:"typed_review_invalid",canApply:false as const};
  const empty=()=>planSemanticCapture(original,abstained,projectId);
  if(reviewed.status!=="proposal_only"||!projectId)return empty();
  try{
    const req=semanticRequest(original,"quotes-typed-v1");
    const checked=inspectTypedSemanticProposal(req,reviewed.result,"normalized").review;
    if(checked.status!=="proposal_only")return empty();
    const ps=checked.result.propositions;
    const baseReview=validateSemanticProposal(semanticRequest(original),{
      ...checked.result,propositions:ps.map(({kind:_kind,...p})=>p),
    });
    const plan=planSemanticCapture(original,baseReview,projectId);
    if(plan.outcome!=="proposed")return plan;
    const entries:SemanticCaptureEntry[]=plan.entries.map(entry=>{
      const p=ps.find(p=>p.start===entry.start&&p.end===entry.end)!;
      const eligibleProject=entry.route==="durable_candidate"||isMixedSemanticReviewCandidate(plan,entry);
      if(p.kind==="fact"&&eligibleProject&&entry.projectId===projectId&&entry.quote.length<=300)
        return Object.freeze({...entry,route:"review_required" as const,reason:"fact_requires_review" as const,proposedMemoryKind:"fact" as const});
      if(p.kind==="instruction"&&eligibleProject&&entry.projectId===projectId&&entry.quote.length<=300)
        return Object.freeze({...entry,route:"review_required" as const,reason:"typed_instruction_requires_review" as const});
      if(p.kind==="instruction"&&isGlobalSemanticReviewCandidate(plan,entry))return entry;
      // Retain non-memory/daily diagnostics but never pass unsupported
      // typed entries into any of the legacy materializable review lanes.
      if(entry.route==="daily_only"||entry.route==="not_memory")return entry;
      return Object.freeze({...entry,route:"review_required" as const,reason:"typed_kind_requires_review" as const});
    });
    return Object.freeze({...plan,typedReviewProjectId:projectId,entries:Object.freeze(entries)});
  }catch{return empty();}
}
export async function proposeTypedSemanticCapturePlan(original:OriginalTurn,projectId:string,adapter:SemanticAdapter):Promise<SemanticCapturePlan>{
  return planTypedSemanticCapture(original,await proposeTypedSemanticReview(original,adapter),projectId);
}
