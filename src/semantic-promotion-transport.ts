import {exchangeObserver} from "./semantic-exchange-accounting";
import type { PromotionWorker, SyntheticHostPromotion } from "./semantic-review-queue";
import type { SemanticAdapter } from "./semantic-assessment";

export const configuredBinding = Symbol("configured promotion binding");
type Stage = "review" | "primary" | "confirmation" | "guarded" | "canonical";
export type SyntheticTransport = {
  worker: Omit<PromotionWorker,"primary"|"confirmation"|"guarded"|"canonical">;
  target: Readonly<{provider:string;model:string;destination:string;retention:string}>;
  timeoutMs: number;
  approveCanonicalContext: () => boolean;
  exchange: (stage:Stage, json:string, signal:AbortSignal)=>Promise<string>;
};

/** Session-bound transport. No provider discovery or automatic consent. */
export function transportHost(input:SyntheticTransport, live:()=>boolean=()=>true): SyntheticHostPromotion {
  const {exchange,timeoutMs,approveCanonicalContext}=input;
  const target=Object.freeze({...input.target});
  const spec=Object.freeze({...input.worker});
  const matches=()=>target.provider===process.env.PI_R4_PI_PROVIDER &&
    target.model===process.env.PI_R4_PI_MODEL &&
    target.destination===process.env.PI_R4_TYPED_DESTINATION &&
    target.retention===process.env.PI_R4_TYPED_RETENTION;
  const approved=()=>{
    try {
      return (spec.experimentalSyntheticOnly===true || !!spec[configuredBinding]) && Number.isSafeInteger(timeoutMs)
        && timeoutMs>0 && timeoutMs<=20000 && typeof exchange==="function"
        && live() && spec.approved()===true && matches() && live();
    } catch { return false; }
  };
  const adapter=(stage:Stage):SemanticAdapter=>({assess:req=>send(stage,req)});
  async function send(stage:Stage, request:unknown, parent?:AbortSignal){
    const record=exchangeObserver();
    let invoked=false, received=false;
    const controller=new AbortController();
    const abort=()=>controller.abort();
    const allowed=()=>!controller.signal.aborted && !parent?.aborted && approved()
      && (stage!=="canonical" || approveCanonicalContext()===true);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      const json=JSON.stringify(request);
      if(Buffer.byteLength(json)>(stage==="canonical"?48000:36000) || !allowed())throw Error();
      record?.("intent");
      if(!allowed())throw Error();
      parent?.addEventListener("abort",abort,{once:true});
      const cancelled=new Promise<never>((_,reject)=>{
        controller.signal.addEventListener("abort",()=>reject(Error()),{once:true});
      });
      timer=setTimeout(abort,timeoutMs);
      invoked=true;
      const response=await Promise.race([cancelled,exchange(stage,json,controller.signal)]);
      received=true;
      if(!allowed() || typeof response!=="string" || Buffer.byteLength(response)>16000)throw Error();
      // Semantic adapters consume objects. The canonical validator owns decoding
      // and must receive the original bounded string, including whitespace.
      const value:unknown=stage==="canonical"?response:JSON.parse(response);
      record?.("returned");
      return value;
    } catch {
      try { record?.(invoked ? (received?"discarded":"failed") : "denied"); }
      catch { /* a durable intent without a terminal outcome remains unknown */ }
      throw Error("promotion_transport_unavailable");
    }
    finally {
      if(timer!==undefined)clearTimeout(timer);
      parent?.removeEventListener("abort",abort);
    }
  }
  return {review:adapter("review"),worker:{...spec,approved,
    primary:adapter("primary"),confirmation:adapter("confirmation"),guarded:adapter("guarded"),
    canonical:{assess:(req,signal)=>send("canonical",req,signal)}}};
}
