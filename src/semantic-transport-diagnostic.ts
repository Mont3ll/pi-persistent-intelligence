/** Fixed failure vocabulary. No raw exception text, provider body, path,
 * request or credential may cross this diagnostic boundary. "attempted"
 * means the guarded fetch was invoked, not that the provider received it. */
const stages = Object.freeze({
 sdk_unavailable:"worker_start",sdk_incompatible:"worker_start",
 request_invalid:"request",credential_unavailable:"credential",
 resource_load_failed:"resource_load",model_unavailable:"model",session_init_failed:"session",
 guard_rejected:"dispatch",fetch_failed:"dispatch",prompt_failed:"completion",
 completion_incomplete:"completion",result_invalid:"result",
 spawn_failed:"adapter",child_exit:"adapter",timeout:"adapter",output_limit:"adapter",
 invalid_json:"adapter",invalid_request:"adapter",unknown:"adapter",
} as const);
export type TransportFailureCode=keyof typeof stages;
export type GuardedDispatch="not_attempted"|"attempted"|"unknown";
export type TransportFailure=Readonly<{version:1;stage:typeof stages[TransportFailureCode];code:TransportFailureCode;dispatch:GuardedDispatch}>;
export const MAX_FAILURE_BYTES=512;
const tagged=new WeakMap<object,TransportFailure>();
export function transportFailure(code:TransportFailureCode,dispatch:GuardedDispatch):TransportFailure {
 return Object.freeze({version:1,stage:stages[code],code,dispatch});
}
export function transportError(code:TransportFailureCode,dispatch:GuardedDispatch="unknown"):Error {
 const err=new Error("semantic_transport_failed");
 tagged.set(err,transportFailure(code,dispatch));return err;
}
export function failureFromError(value:unknown):TransportFailure|undefined {
 return value!==null&&typeof value==="object"?tagged.get(value):undefined;
}
export function failureError(failure:TransportFailure):Error{return transportError(failure.code,failure.dispatch);}
/** Only one exact, bounded JSON line from the fixed child. Extra output or
 * malformed/unknown metadata is discarded, never logged or interpolated. */
export function parseTransportFailure(raw:Buffer):TransportFailure|undefined {
 if(raw.length===0||raw.length>MAX_FAILURE_BYTES)return undefined;
 try{
  const s=new TextDecoder("utf-8",{fatal:true}).decode(raw);
  const v=JSON.parse(s) as Record<string,unknown>;
  if(!v||typeof v!=="object"||Array.isArray(v)||Object.keys(v).length!==4
   ||v.version!==1||typeof v.code!=="string"||!Object.hasOwn(stages,v.code)
   ||(v.dispatch!=="not_attempted"&&v.dispatch!=="attempted"&&v.dispatch!=="unknown"))return undefined;
  const f=transportFailure(v.code as TransportFailureCode,v.dispatch);
  // Only the exact worker serialization is trusted, not arbitrary stderr
  // containing a JSON-looking fragment or unrecognized properties.
  return s===JSON.stringify(f)+"\n"&&v.stage===f.stage?f:undefined;
 }catch{return undefined;}
}
