import {describe,expect,test} from "bun:test";
import {semanticRequest,inspectQuoteSemanticProposal,inspectSemanticProposal,validateSemanticProposal} from "../../src/semantic-assessment";
const original={sessionId:"s",turnId:"t",text:"🙂 Use UTC. For today, skip the check."};
const request=semanticRequest(original,"quotes");
const standing={quote:"Use UTC.",disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"} as const;
const temporary={quote:"For today, skip the check.",disposition:"temporary",endorsement:"direct_user",duration:"bounded",scope:"session"} as const;
const envelope=(propositions:unknown[],req=request)=>({version:1,sourceHash:req.source.hash,outcome:"proposed",propositions});
describe("explicit quote-only wire protocol",()=>{
 test("deterministic UTF-16 positions, sorted detached output, original strict review",()=>{
  const result=inspectQuoteSemanticProposal(request,envelope([temporary,standing]));
  expect(result.diagnostic).toBe("accepted");
  if(result.review.status!=="proposal_only")throw Error("expected_proposal");
  expect(result.review.canApply).toBe(false);
  expect(result.review.result.propositions).toEqual([
   {start:3,end:11,...standing},{start:12,end:original.text.length,...temporary}]);
  const legacy=validateSemanticProposal(semanticRequest(original),result.review.result);
  if(legacy.status!=="proposal_only")throw Error("expected_legacy_proposal");
  expect(result.review).toEqual(legacy);
  expect(Object.isFrozen(result.review.result.propositions[0])).toBe(true);
 });
 test("legacy request and wire are not interchangeable and no offset repair",()=>{
  const old=semanticRequest(original);
  expect(inspectQuoteSemanticProposal(old,envelope([standing],old)).diagnostic).toBe("untrusted_source_anchor");
  expect(inspectSemanticProposal(old,envelope([standing],old)).diagnostic).toBe("span_offset_type");
  expect(inspectQuoteSemanticProposal(request,envelope([{...standing,start:3,end:11}])).diagnostic).toBe("proposition_fields");
  expect(inspectQuoteSemanticProposal({...request},envelope([standing])).diagnostic).toBe("untrusted_source_anchor");
 });
 test("missing, empty, repeated including overlapping occurrences and altered quotations fail closed",()=>{
  const repeated=semanticRequest({...original,text:"Use UTC. Use UTC."},"quotes");
  expect(inspectQuoteSemanticProposal(repeated,envelope([standing],repeated)).diagnostic).toBe("quote_not_unique");
  const overlap=semanticRequest({...original,text:"aaa"},"quotes");
  expect(inspectQuoteSemanticProposal(overlap,envelope([{...standing,quote:"aa"}],overlap)).diagnostic).toBe("quote_not_unique");
  for(const quote of ["","Use utc.","Use  UTC.","Use UTC!","nonexistent"])
   expect(inspectQuoteSemanticProposal(request,envelope([{...standing,quote}])).diagnostic).toBe("quote_not_found");
 });
 test("no partial salvage on mixed invalidity, overlapping spans or label failure",()=>{
  for(const [raw,diagnostic] of [
   [envelope([standing,{...temporary,quote:"missing"}]),"quote_not_found"],
   [envelope([standing,{...standing,quote:"UTC."}]),"overlapping_spans"],
   [envelope([standing,{...standing}]),"overlapping_spans"],
   // In-process aliased object identity is rejected before span validation.
   [envelope([standing,standing]),"malformed_assessment"],
   [envelope([standing,{...temporary,scope:"forever"}]),"label_scope"],
   [envelope([standing,{...temporary,duration:"permanent"}]),"label_duration"],
  ] as const){
   const result=inspectQuoteSemanticProposal(request,raw);
   expect(result.diagnostic).toBe(diagnostic);expect(result.review.status).toBe("abstain");
  }
 });
 test("strict envelope, abstention, source hash, hostile getters",()=>{
  expect(inspectQuoteSemanticProposal(request,{...envelope([]),outcome:"abstain"}).diagnostic).toBe("model_abstained");
  expect(inspectQuoteSemanticProposal(request,{...envelope([standing]),outcome:"abstain"}).diagnostic).toBe("invalid_abstention");
  expect(inspectQuoteSemanticProposal(request,envelope([])).diagnostic).toBe("empty_proposal");
  expect(inspectQuoteSemanticProposal(request,{...envelope([standing]),sourceHash:"wrong"}).diagnostic).toBe("envelope_source_hash");
  expect(inspectQuoteSemanticProposal(request,{...envelope([standing]),outcome:"success"}).diagnostic).toBe("envelope_outcome");
  let accessed=false;
  const hostile={...standing,get quote(){accessed=true;throw Error("private");}};
  expect(inspectQuoteSemanticProposal(request,envelope([hostile])).diagnostic).toBe("malformed_assessment");
  expect(accessed).toBe(false);
 });
 test("semantic v2 clarifies retention meaning without granting authority or changing normalized schema",()=>{
  const source={...original,text:"The workshop lasts two days. For today only, skip the check."};
  const v2=semanticRequest(source,"quotes-v2");
  const v1=semanticRequest(source,"quotes");
  expect(v2.source).toEqual(v1.source);
  expect(v2.instructions).not.toBe(v1.instructions);
  for(const clause of [
   "Read the entire turn",
   "including declarative facts",
   "Distinguish the duration of the knowledge",
   "Duration and scope are independent",
   "retaining punctuation, attribution and all local qualifiers",
   "Keep a relevant unresolved proposition",
   "never give unadopted or quoted guidance direct_user endorsement",
  ])expect(v2.instructions).toContain(clause);
  const fact={...standing,quote:"The workshop lasts two days."};
  const bounded={...temporary,quote:"For today only, skip the check."};
  const raw=envelope([fact,bounded],v2);
  const a=inspectQuoteSemanticProposal(v2,raw),b=inspectQuoteSemanticProposal(v1,raw);
  expect(a).toEqual(b);expect(a.diagnostic).toBe("accepted");expect(a.review.canApply).toBe(false);
  // An incorrect model label is not silently corrected by this contract.
  const incorrect=inspectQuoteSemanticProposal(v2,envelope([{...fact,duration:"bounded"}],v2));
  if(incorrect.review.status!=="proposal_only")throw Error("expected_advisory_proposal");
  expect(incorrect.review.result.propositions[0]!.duration).toBe("bounded");
  expect(inspectQuoteSemanticProposal(v2,envelope([{...fact,kind:"fact"}],v2)).diagnostic).toBe("proposition_fields");
  expect(inspectQuoteSemanticProposal(v2,envelope([{...fact,quote:"The workshop lasts three days."}],v2)).diagnostic).toBe("quote_not_found");
 });
 test("qualification does not imply complete context or promotion authority",()=>{
  const mixed=semanticRequest({...original,text:"Do not adopt this suggestion: Use UTC."},"quotes");
  const result=inspectQuoteSemanticProposal(mixed,envelope([standing],mixed));
  expect(result.diagnostic).toBe("accepted");
  expect(result.review.canApply).toBe(false);
 });
});
