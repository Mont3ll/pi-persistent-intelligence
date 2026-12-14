import {describe,expect,test} from "bun:test";
import {inspectSemanticProposal,validateSemanticProposal,semanticRequest,isSemanticDiagnostic,type SemanticDiagnostic} from "../../src/semantic-assessment";
const text="Use Bun. Use Bun. Keep UTC.";
const req=semanticRequest({sessionId:"s",turnId:"t",text});
const prop={start:0,end:8,quote:"Use Bun.",disposition:"durable",endorsement:"direct_user",duration:"standing",scope:"project"};
const envelope={version:1,sourceHash:req.source.hash,outcome:"proposed",propositions:[prop]};
const withProp=(p:unknown)=>({...envelope,propositions:[p]});
describe("semantic diagnostics preserve strict validation",()=>{
 test("request explicitly describes the exact existing response contract",()=>{
  const instructions=req.instructions;
  expect(instructions).toContain("only these four keys: version, sourceHash, outcome, propositions.");
  expect(instructions).toContain("version must be the number 1; sourceHash must copy source.hash exactly.");
  expect(instructions).toContain('outcome must be exactly "proposed" or "abstain".');
  expect(instructions).toContain('Use "proposed" for 1 to 12 propositions; use "abstain" with an empty propositions array.');
  expect(instructions).toContain("exactly these seven keys: start, end, quote, disposition, endorsement, duration, scope.");
  expect(instructions).toContain("exact UTF-16 [start,end) source spans.");
  expect(instructions).toContain("Source hashes do not prove endorsement.");
  expect(inspectSemanticProposal(req,envelope).diagnostic).toBe("accepted");
  expect(inspectSemanticProposal(req,{...envelope,outcome:"abstain",propositions:[]}).diagnostic).toBe("model_abstained");
  const {outcome:_,...missingOutcome}=envelope;
  for(const raw of [missingOutcome,{...envelope,outcome:"durable"},{...envelope,outcome:"PROPOSED"},{...envelope,outcome:true}]){
   expect(inspectSemanticProposal(req,raw).diagnostic).toBe("envelope_outcome");
   expect(validateSemanticProposal(req,raw)).toEqual({status:"abstain",reason:"invalid_envelope",canApply:false});
  }
 });
 test("valid proposal, explicit abstention, unknown anchor and legacy shape",()=>{
  const valid=inspectSemanticProposal(req,envelope);
  expect(valid.diagnostic).toBe("accepted");expect(valid.review.status).toBe("proposal_only");
  expect(valid.review).toEqual(validateSemanticProposal(req,envelope));
  expect(Object.isFrozen(valid)).toBe(true);
  const empty={...envelope,outcome:"abstain",propositions:[]};
  expect(inspectSemanticProposal(req,empty)).toEqual({review:{status:"abstain",reason:"model_abstained",canApply:false},diagnostic:"model_abstained"});
  expect(inspectSemanticProposal({...req},envelope).diagnostic).toBe("untrusted_source_anchor");
 });
 test("envelope rejections retain original reason and distinct finite diagnostic",()=>{
  const cases:[unknown,SemanticDiagnostic,string][]=[
   [null,"envelope_shape","invalid_envelope"],
   [{...envelope,extra:"sentinel"},"envelope_fields","invalid_envelope"],
   [{...envelope,version:2},"envelope_version","invalid_envelope"],
   [{...envelope,sourceHash:"sentinel"},"envelope_source_hash","invalid_envelope"],
   [{...envelope,outcome:"memory"},"envelope_outcome","invalid_envelope"],
   [{...envelope,propositions:null},"envelope_propositions","invalid_envelope"],
   [{...envelope,outcome:"abstain"},"invalid_abstention","invalid_abstention"],
   [{...envelope,propositions:[]},"empty_proposal","empty_proposal"],
  ];
  for(const [raw,diagnostic,reason] of cases){
   const result=inspectSemanticProposal(req,raw);
   expect(result).toEqual({review:{status:"abstain",reason,canApply:false},diagnostic});
   expect(result.review).toEqual(validateSemanticProposal(req,raw));
   expect(JSON.stringify(result)).not.toContain("sentinel");
  }
 });
 test("offsets, exact quote occurrences and labels are diagnosed, never repaired",()=>{
  const cases:[unknown,SemanticDiagnostic][]=[
   [null,"proposition_shape"],[{...prop,extra:"sentinel"},"proposition_fields"],
   [{...prop,start:"0"},"span_offset_type"],[{...prop,end:100},"span_range"],
   [{...prop,quote:1},"span_quote_type"],
   [{...prop,start:1,end:9},"span_quote_mismatch_repeated"],
   [{...prop,quote:"Keep UTC."},"span_quote_mismatch_unique"],
   [{...prop,quote:"sentinel"},"span_quote_mismatch_absent"],
   [{...prop,disposition:"memory"},"label_disposition"],
   [{...prop,endorsement:"yes"},"label_endorsement"],
   [{...prop,duration:"forever"},"label_duration"],
   [{...prop,scope:"repo"},"label_scope"],
  ];
  for(const [p,diagnostic] of cases){
   const raw=withProp(p),result=inspectSemanticProposal(req,raw);
   expect(result).toEqual({review:{status:"abstain",reason:"invalid_source_span",canApply:false},diagnostic});
   expect(result.review).toEqual(validateSemanticProposal(req,raw));
   expect(JSON.stringify(result)).not.toContain("sentinel");
  }
 });
 test("overlap and hostile accessors remain rejected without evaluation",()=>{
  const overlap={...envelope,propositions:[prop,{...prop}]};
  expect(inspectSemanticProposal(req,overlap).diagnostic).toBe("overlapping_spans");
  let touched=false;
  const raw={...envelope,get sourceHash(){touched=true;throw Error("secret");}};
  expect(inspectSemanticProposal(req,raw).diagnostic).toBe("malformed_assessment");
  expect(touched).toBe(false);expect(isSemanticDiagnostic("secret")).toBe(false);
 });
});
