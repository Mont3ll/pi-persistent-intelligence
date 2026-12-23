// Configuration inspection only. A matching declaration never authorizes dispatch.
export type PromotionBudgetSnapshot = { cap:number; reserved:number; reviewReserved:number };
export function inspectPromotionPolicy(
  raw:string|undefined, store:string, project:string,
  settings:{provider?:string;model?:string;destination?:string;retention?:string},
  context:(lane:"fact"|"instruction")=>PromotionBudgetSnapshot & {eligible:boolean;reviewLimit:number},
  now=Date.now(),
) {
  const report=(reason:string)=>({reason,dispatchEnabled:false as const});
  if(!raw)return report("unconfigured");
  try {
    if(raw.length>8192)return report("invalid");
    const p=JSON.parse(raw);
    if(!p || typeof p!=="object" || Array.isArray(p) ||
      Object.keys(p).sort().join(",")!=="cap,destination,expiresAt,lane,model,project,provider,retention,reviewLimit,store,transmit,version" ||
      p.version!==1 || !["fact","instruction"].includes(p.lane) ||
      !Number.isSafeInteger(p.cap)||p.cap<1||p.cap>10000 ||
      !Number.isSafeInteger(p.reviewLimit)||p.reviewLimit<0||p.reviewLimit>10000 ||
      (p.lane==="fact" ? p.reviewLimit===0 : p.reviewLimit!==0) ||
      !Number.isSafeInteger(p.expiresAt) || !Number.isFinite(now))return report("invalid");
    if(p.transmit!==true)return report("consent_missing");
    if(p.expiresAt<=now)return report("expired");
    if(!store || !project || p.store!==store || p.project!==project)return report("scope_mismatch");
    for(const key of ["provider","model","destination","retention"] as const){
      const value=settings[key];
      if(typeof value!=="string" || !value.trim() || value!==p[key])return report("provider_mismatch");
    }
    const c=context(p.lane);
    if(!c.eligible)return report("lane_disabled");
    if(![c.cap,c.reserved,c.reviewReserved,c.reviewLimit].every(v=>Number.isSafeInteger(v)&&v>=0)
      || (!c.cap && c.reserved))return report("unavailable");
    if((c.cap && c.cap!==p.cap)||c.reviewLimit!==p.reviewLimit)return report("budget_mismatch");
    if(c.reserved>=p.cap || (p.lane==="fact" && c.reviewReserved>=p.reviewLimit))return report("budget_exhausted");
    return report("configuration_matches");
  } catch { return report("unavailable"); }
}
