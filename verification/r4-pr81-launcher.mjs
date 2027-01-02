import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {dispatchOnce} from "../scripts/r4-pr81-launcher.mjs";

function fixture(){
  const log=[],now=Date.now(),identity="fixture";
  const clearance={identity,decisionHash:createHash("sha256").update("mock").digest("hex"),
    accountChecked:true,includedCapacity:true,purchasesDisabled:true,noOverage:true,
    registryCustody:true,readOnlyAuthApproved:true,checkedAt:now,expiresAt:now+9000000,
    authFile:"fake",authSha256:"fake"};
  const args={kind:"typed",files:{},signed:{decision:"mock"},pin:"fixture",clearance};
  const gate={
    verifyDecision(){log.push("verify");return {identity,expiresAt:now+8000000};},
    preflight(){log.push("check");return identity;},
    runOnce(kind){log.push("invoke");return {identity,mode:"subscription",complete:true,
      sealed:true,reserved:kind==="typed"?60:206,reportedTokens:100};}
  };
  const io={credential(){log.push("read");return {digest:"fake",expires:now+9000000};},
    claim(){log.push("claim");},record(){log.push("record");}};
  return {log,args,gate,io,run:()=>dispatchOnce(args,gate,io)};
}
for(const kind of ["typed","canonical"])test(kind+" simulated order",async()=>{
  const f=fixture();f.args.kind=kind;
  await f.run();
  assert.deepEqual(f.log,["verify","check","read","claim","invoke","record"]);
});
test("clearance failures precede credential access",async()=>{
  for(const field of ["identity","decisionHash","accountChecked","includedCapacity","purchasesDisabled",
    "noOverage","registryCustody","readOnlyAuthApproved","checkedAt","expiresAt"]){
    const f=fixture();delete f.args.clearance[field];
    await assert.rejects(f.run);assert.deepEqual(f.log,["verify","check"]);
  }
});
test("auth binding and lifetime precede claim",async()=>{
  for(const change of [{digest:"other"},{expires:Date.now()+1000}]){
    const f=fixture();f.io.credential=()=>({digest:"fake",expires:Date.now()+9000000,...change});
    await assert.rejects(f.run);assert.ok(!f.log.includes("claim"));
  }
});
test("stop on claim conflict or dispatch exception",async()=>{
  for(const [target,method] of [["io","claim"],["gate","runOnce"]]){
    const f=fixture();let calls=0;f[target][method]=()=>{calls++;throw Error("hold");};
    await assert.rejects(f.run);assert.equal(calls,1);assert.ok(!f.log.includes("record"));
  }
});
test("failed result retained without retry",async()=>{
  const f=fixture(),invoke=f.gate.runOnce;
  f.gate.runOnce=k=>({...invoke(k),complete:false,reserved:1});
  await assert.rejects(f.run);assert.deepEqual(f.log,["verify","check","read","claim","invoke","record"]);
});
