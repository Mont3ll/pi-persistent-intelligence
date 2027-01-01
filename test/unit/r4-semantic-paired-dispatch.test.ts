import {expect,test} from "bun:test";
import {typedComparison,canonicalComparison} from "../../src/semantic-comparison";
import {canonicalInstruction,systemInstruction,projectOfflineArm,sha256} from "../../src/semantic-projection";
import {parsePairedDispatch} from "../../src/semantic-paired-dispatch";

const turn={sessionId:"benchmark-session",turnId:"case-1",text:"The kiln uses steam."};
const typed=typedComparison(turn);
const canonical=canonicalComparison("Log repairs digitally.",[
  {ref:"r1",statement:"Use paper for repairs.",scope:"project",layer:"L2",
    appliesWhen:[],doesNotApplyWhen:[],exceptions:[]}
]);
for(const kind of ["typed","canonical"] as const){
  const pair=kind==="typed"?typed:canonical;
  const base=kind==="typed"?systemInstruction:canonicalInstruction;
  for(const role of ["baseline","challenge"] as const){
    test(kind+" "+role+" binds exact SDK inputs",()=>{
      const {payload,supplement}=pair.arms[role];
      const input={kind,role,payload,systemSupplement:supplement};
      const wire=JSON.stringify(input);
      const arm=parsePairedDispatch(Buffer.from(wire),sha256(wire));
      expect(arm.payload).toBe(pair.arms.baseline.payload);
      expect(arm.system).toBe(role==="baseline"?base:base+"\n"+supplement);
      expect(sha256(arm.system)).toBe(projectOfflineArm(wire).systemHash);
      expect(()=>parsePairedDispatch(Buffer.from(wire),sha256(payload))).toThrow();
      for(const change of [{systemSupplement:supplement+"\n"},{gold:true},{payload:payload+" "}]){
        const altered=JSON.stringify({...input,...change});
        expect(()=>parsePairedDispatch(Buffer.from(altered),sha256(altered))).toThrow();
      }
    });
  }
}
test("projection eligibility does not grant benchmark admission",()=>{
  const {payload,supplement}=typedComparison({...turn,sessionId:"demo"}).arms.challenge;
  const wire=JSON.stringify({kind:"typed",role:"challenge",payload,systemSupplement:supplement});
  expect(projectOfflineArm(wire).frameHash).toBe(sha256(wire));
  expect(()=>parsePairedDispatch(Buffer.from(wire),sha256(wire))).toThrow();
});
