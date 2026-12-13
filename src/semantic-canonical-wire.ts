import { canonicalContextRequest, validateCanonicalRelations, CANONICAL_CONTEXT_MAX_BYTES,
  CANONICAL_CONTEXT_MAX_RULES, type CanonicalContextRequest, type ContextRule } from "./semantic-canonical-context";
import { scanSecrets } from "./secret-scanner";
const object=(v:unknown):v is Record<string,unknown> => !!v && typeof v==="object" && !Array.isArray(v);
const exact=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k));
const strings=(v:unknown):v is string[]=>Array.isArray(v)&&v.every(s=>typeof s==="string");
/** Only JSON-parsed data from bounded stdin. Rebuild the fixed prompt and
 * exact hash, reject extra metadata, known secrets, and wrong request mode. */
export function parseCanonicalWorkerRequest(raw:unknown):CanonicalContextRequest|null {
  try {
    if (!object(raw)||!exact(raw,["version","contextHash","candidate","rules","instructions"])
      || raw.version!==1||typeof raw.candidate!=="string"||!raw.candidate.trim()||raw.candidate.length>300
      || !Array.isArray(raw.rules)||raw.rules.length<1||raw.rules.length>CANONICAL_CONTEXT_MAX_RULES) return null;
    const rules:ContextRule[]=[];
    for(const v of raw.rules) {
      if(!object(v)||!exact(v,["ref","statement","scope","layer","appliesWhen","doesNotApplyWhen","exceptions"])
        || v.ref!=="r"+(rules.length+1)||typeof v.statement!=="string"||!v.statement.trim()
        ||(v.scope!=="global"&&v.scope!=="project"&&v.scope!=="domain")
        ||(v.layer!=="L1"&&v.layer!=="L2")||!strings(v.appliesWhen)||!strings(v.doesNotApplyWhen)||!strings(v.exceptions))return null;
      rules.push({ref:v.ref,statement:v.statement,scope:v.scope,layer:v.layer,appliesWhen:v.appliesWhen,doesNotApplyWhen:v.doesNotApplyWhen,exceptions:v.exceptions});
    }
    const request=canonicalContextRequest(raw.candidate,rules);
    if(raw.contextHash!==request.contextHash||raw.instructions!==request.instructions
      ||Buffer.byteLength(JSON.stringify(request))>CANONICAL_CONTEXT_MAX_BYTES
      ||[request.candidate,...rules.flatMap(r=>[r.statement,...r.appliesWhen,...r.doesNotApplyWhen,...r.exceptions])]
        .some(t=>scanSecrets(t).hasHighConfidenceSecret))return null;
    return request;
  } catch{return null;}
}
export function sanitizeCanonicalResponse(request:CanonicalContextRequest,raw:unknown):string|null {
  const relations=validateCanonicalRelations(request,raw);
  return relations===null?null:JSON.stringify({version:1,contextHash:request.contextHash,relations});
}
