import { createHash } from "node:crypto";
import { semanticRequest, inspectTypedSemanticProposal, type OriginalTurn,
  type TypedSemanticProposition } from "./semantic-assessment";
import { canonicalContextRequest, validateCanonicalRelations, type ContextRule,
  CANONICAL_CONTEXT_MAX_BYTES } from "./semantic-canonical-context";
import { parseCanonicalWorkerRequest } from "./semantic-canonical-wire";
import { scanSecrets } from "./secret-scanner";

// Offline diagnostic only. No worker, provider, queue or write capability.
const typedGuide = [
  "Before answering, privately check each quotation against the following questions. Return only the original JSON envelope.",
  "Who must act? A requirement on a system, team or artifact is a fact about that subject. Reserve instruction for behavior the user directs the assistant to adopt. Modal verbs alone do not identify the actor.",
  "Would completing this request exhaust it? An outstanding one-off action is a task even when imperative. Separate the work item from any explicitly reusable procedure.",
  "What happened once, and what remains true? A transient observation is an event. Do not infer a standing invariant from one observation. Distinguish a lasting milestone from a transient symptom.",
  "Whose position is it? Check adoption, attribution, rejection and uncertainty separately from kind. Do not turn a reported rule into user authority.",
  "Where does the proposition apply and for how long? Preserve explicit cross-context reach. Future recurrence alone does not establish global scope. Preserve bounded applicability even inside a project.",
  "Recheck the exact quotations for conditions, exceptions and negations. Split independent claims without dropping shared limitations. Copy source.hash verbatim into sourceHash."
].join(" ");

const relationGuide = [
  "Compare each rule independently, including its scope, conditions, exclusions and exceptions. Return only the specified JSON envelope.",
  "First identify subject, action and overlapping circumstances. Distinct independent subjects are unrelated. Missing evidence of overlap is not evidence of independence.",
  "Look for changes in applicability or an explicit exception before declaring a contradiction. A narrower exception qualifies the rule. Incompatible requirements under the same circumstances contradict.",
  "For equivalent, require the same practical obligations in both directions. For reinforces, require actual additional support. Mere compatibility or a plausible interpretation of a vague preference is insufficient.",
  "If a precise threshold, assumed intent or missing condition is needed to establish support, choose uncertain. Never invent the missing link.",
  "Verify contextHash verbatim and cover every ref exactly once."
].join(" ");

function plan(kind:"typed"|"canonical", request:object, guide:string, limit:number) {
  const payload=JSON.stringify(request);
  function arm(role:"baseline"|"challenge", supplement:string) {
    const bytes=Buffer.byteLength(payload)+Buffer.byteLength(supplement);
    if(bytes>limit)throw Error("diagnostic_input_limit");
    const fingerprint=createHash("sha256").update(JSON.stringify([
      "semantic-comparison-v1",kind,role,supplement,payload
    ])).digest("hex");
    return Object.freeze({role, supplement, payload, bytes, fingerprint});
  }
  return Object.freeze({baseline:arm("baseline",""),challenge:arm("challenge",guide)});
}

export type DiagnosticSample = Readonly<{fingerprint:string; response:string}>;
function read(sample:DiagnosticSample | undefined, fingerprint:string) {
  if (!sample) return "missing" as const;
  if (sample.fingerprint!==fingerprint) return "mismatched" as const;
  if (typeof sample.response!=="string" || Buffer.byteLength(sample.response)>16000) return "invalid" as const;
  return {text:sample.response};
}
const axes = ["kind","endorsement","duration","scope","disposition"] as const;
function labels(p:TypedSemanticProposition) {
  return {kind:p.kind, endorsement:p.endorsement, duration:p.duration, scope:p.scope, disposition:p.disposition};
}

export function typedComparison(turn:OriginalTurn) {
  const req=semanticRequest(turn,"quotes-typed-v1");
  if ([req.source.sessionId,req.source.turnId,req.source.text].some(x=>scanSecrets(x).findings.length))
    throw Error("sensitive_diagnostic_input");
  const arms=plan("typed",req,typedGuide,36000);
  function inspect(role:keyof typeof arms,sample?:DiagnosticSample) {
    const input=read(sample,arms[role].fingerprint);
    if(typeof input==="string")return {status:input,items:[]};
    try {
      const checked=inspectTypedSemanticProposal(req,JSON.parse(input.text));
      if(checked.review.status==="proposal_only")
        return {status:"valid",items:checked.review.result.propositions};
      return {status:checked.diagnostic,items:[]};
    } catch {return {status:"invalid",items:[]};}
  }
  function compare(baseline?:DiagnosticSample,challenge?:DiagnosticSample) {
    const a=inspect("baseline",baseline), b=inspect("challenge",challenge);
    const index=(items:readonly TypedSemanticProposition[])=>new Map(items.map(p=>[p.start+"-"+p.end,p] as const));
    const left=index(a.items),right=index(b.items);
    const spans=[...new Set([...left.keys(),...right.keys()])].map(span=>{
      const x=left.get(span),y=right.get(span);
      return {span,baseline:x?labels(x):null,challenge:y?labels(y):null,
        differences:x&&y?axes.filter(k=>x[k]!==y[k]):["span"],
        instructionRouteChanged:(x?.kind==="instruction")!==(y?.kind==="instruction")};
    });
    return {baseline:a.status,challenge:b.status,spans,canApply:false as const};
  }
  return {arms,compare};
}

export function canonicalComparison(candidate:string,rules:readonly ContextRule[]) {
  const req=parseCanonicalWorkerRequest(canonicalContextRequest(candidate,rules));
  if(!req)throw Error("invalid_diagnostic_context");
  const arms=plan("canonical",req,relationGuide,CANONICAL_CONTEXT_MAX_BYTES);
  function inspect(role:keyof typeof arms,sample?:DiagnosticSample) {
    const input=read(sample,arms[role].fingerprint);
    if(typeof input==="string")return {status:input,items:[],decision:"fallback_hold"};
    const items=validateCanonicalRelations(req!,input.text);
    if(!items)return {status:"invalid",items:[],decision:"fallback_hold"};
    return {status:"valid",items,decision:items.every(r=>r.relation==="unrelated")?"clear":"hold"};
  }
  function compare(baseline?:DiagnosticSample,challenge?:DiagnosticSample) {
    const a=inspect("baseline",baseline),b=inspect("challenge",challenge);
    const relations=req!.rules.map(({ref})=>({
      ref,baseline:a.items.find(r=>r.ref===ref)?.relation??null,
      challenge:b.items.find(r=>r.ref===ref)?.relation??null
    }));
    return {baseline:a.status,challenge:b.status,baselineDecision:a.decision,
      challengeDecision:b.decision,relations,canApply:false as const};
  }
  return {arms,compare};
}
