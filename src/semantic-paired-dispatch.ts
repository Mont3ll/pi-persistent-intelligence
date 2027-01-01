import {resolvePairedArm,sha256} from "./semantic-projection";
import {parseSubscriptionPropositionRequest} from "./semantic-subscription";
import {parseCanonicalWorkerRequest} from "./semantic-canonical-wire";

// The expected digest binds an invocation to exact bytes. It is not authorization.
export function parsePairedDispatch(bytes:Buffer,expected:string) {
  if(bytes.length>128000 || sha256(bytes)!==expected) throw Error("paired_frame_identity");
  const wire=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
  const arm=resolvePairedArm(wire);
  const raw=JSON.parse(arm.payload);
  const request=arm.kind==="typed"
    ?parseSubscriptionPropositionRequest(raw,"quotes-typed-v1")
    :parseCanonicalWorkerRequest(raw);
  if(!request || JSON.stringify(request)!==arm.payload) throw Error("paired_request_invalid");
  return arm;
}
