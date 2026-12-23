import {test,expect} from "bun:test";
import {bindSyntheticPolicy,inspectPromotionPolicy} from "../../src/semantic-promotion-policy";
const settings={provider:"fixture",model:"test",destination:"offline",retention:"none"};
const policy={...settings,version:1,lane:"fact",store:"s",project:"p",cap:3,reviewLimit:2,transmit:true,expiresAt:101};
const budget={cap:3,reserved:1,reviewReserved:1,reviewLimit:2,eligible:true};
const inspect=(p:object,b=budget)=>inspectPromotionPolicy(JSON.stringify(p),"s","p",settings,()=>b,100);
test("promotion preflight is advisory even for matching lanes",()=>{
  expect(inspect(policy)).toEqual({reason:"configuration_matches",dispatchEnabled:false});
  expect(inspect({...policy,lane:"instruction",reviewLimit:0},{...budget,reviewLimit:0}).reason).toBe("configuration_matches");
});
test("promotion preflight rejects missing, changed or stale declarations",()=>{
  for(const raw of [undefined,"{","null","[]"])
    expect(inspectPromotionPolicy(raw,"s","p",settings,()=>budget,100).reason).not.toBe("configuration_matches");
  for(const change of [{transmit:false},{expiresAt:100},{project:"q"},{store:"other"},{cap:0},{extra:true},
    {provider:"other"},{model:"other"},{destination:"other"},{retention:"other"},{lane:"other"}]){
    const result=inspect({...policy,...change});
    expect(result.reason).not.toBe("configuration_matches");
    expect(result.dispatchEnabled).toBe(false);
  }
});
test("promotion preflight respects both budgets and admission",()=>{
  for(const change of [{cap:4},{reviewLimit:4}])expect(inspect(policy,{...budget,...change}).reason).toBe("budget_mismatch");
  for(const change of [{reserved:3},{reviewReserved:2}])expect(inspect(policy,{...budget,...change}).reason).toBe("budget_exhausted");
  expect(inspect(policy,{...budget,eligible:false}).reason).toBe("lane_disabled");
  expect(inspectPromotionPolicy(JSON.stringify(policy),"s","p",settings,()=>{throw Error("private")},100)).toEqual({reason:"unavailable",dispatchEnabled:false});
});

const binding=()=>({raw:JSON.stringify(policy),store:"s",project:"p",settings:{...settings},
  lane:"fact" as const,cap:3,reviewLimit:2});
test("bound synthetic policy expires and observed changes require a new session",()=>{
  let now=100;
  const b=binding();
  const check=bindSyntheticPolicy(()=>b,()=>now);
  expect(check()).toBe(true);
  b.settings.provider="different";
  expect(check()).toBe(false);
  b.settings.provider=settings.provider;
  expect(check()).toBe(false);
  const fresh=bindSyntheticPolicy(()=>b,()=>now);
  expect(fresh()).toBe(true);
  now=101;
  expect(fresh()).toBe(false);
});
test("synthetic policy requires exact worker scope and declaration",()=>{
  for(const change of [{raw:undefined},{store:"other"},{project:"other"},{lane:"instruction"},
    {cap:4},{reviewLimit:3},{raw:JSON.stringify({...policy,expiresAt:200})}]){
    const b=binding();
    const check=bindSyntheticPolicy(()=>b,()=>100);
    Object.assign(b,change);
    expect(check()).toBe(false);
  }
  expect(bindSyntheticPolicy(()=>{throw Error("unavailable")})()).toBe(false);
});
