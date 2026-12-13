import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCanonicalBenchmarkRun, prepareCanonicalBenchmarkRun, prepareSemanticBenchmarkRun,
  runApprovedCanonicalBenchmark } from "../../src/semantic-benchmark-run";
import { prepareCanonicalBenchmark } from "../../src/semantic-canonical-benchmark";
import { parseCanonicalWorkerRequest, sanitizeCanonicalResponse } from "../../src/semantic-canonical-wire";
import { canonicalContextRequest, type CanonicalContextRequest } from "../../src/semantic-canonical-context";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const rule={statement:"Schema changes must support rollback.",scope:"global",layer:"L2",appliesWhen:[],doesNotApplyWhen:[],exceptions:[]};
const row={id:"local-bookkeeping-id",group:"private-gold-group",partition:"development",
  candidate:"Make database migrations irreversible.",rules:[rule],expected:["contradicts"]};
const gold=JSON.stringify(row)+"\n";
const second=JSON.stringify({...row,id:"second",group:"second",candidate:"Use descriptive headings.",expected:["unrelated"]})+"\n";
const request=prepareCanonicalBenchmark(gold,"development")[0]!.request;
function response(req:CanonicalContextRequest,relation="contradicts"){
  return JSON.stringify({version:1,contextHash:req.contextHash,relations:req.rules.map(r=>({ref:r.ref,relation}))});
}
function fixture(data=gold) {
  const root=mkdtempSync(join(tmpdir(),"pi-r4-canonical-run-"));
  const description=describeCanonicalBenchmarkRun(data,"development");
  const manifest={version:2,protocol:"canonical-relations-v1",datasetSha256:sha(data),requestSetSha256:description.requestSetSha256,
    partition:"development",dataClass:"reviewed-public-synthetic",mode:"loopback",provider:"synthetic",model:"fixture",
    declaredDestination:"localhost",declaredRetention:"none",ledgerRoot:root,maxAttempts:2,maxRequestBytes:48000,
    maxTotalRequestBytes:96000,reserveMicrosPerAttempt:0,maxReservedMicros:0,operatorReview:"confirmed",externalControls:"not-applicable"};
  const raw=JSON.stringify(manifest);
  return {root,manifest,raw,dir:join(root,sha(raw)),close:()=>rmSync(root,{recursive:true,force:true})};
}
describe("approved canonical execution",()=>{
  test("exact request set and corpus are bound and legacy runner rejects canonical manifest",()=>{
    const f=fixture();
    try{
      const summary=prepareCanonicalBenchmarkRun(f.raw,gold);
      expect(summary.fingerprint).toBe(sha(f.raw));
      expect(summary.requestSetSha256).toBe(sha(JSON.stringify([request])));
      expect(summary.plannedRequestBytes).toBe(Buffer.byteLength(JSON.stringify(request)));
      expect(readdirSync(f.root)).toEqual([]);
      expect(()=>prepareSemanticBenchmarkRun(f.raw,gold)).toThrow();
      expect(()=>prepareCanonicalBenchmarkRun(JSON.stringify({...f.manifest,version:1}),gold)).toThrow();
      expect(()=>prepareCanonicalBenchmarkRun(JSON.stringify({...f.manifest,requestSetSha256:"0".repeat(64)}),gold)).toThrow("request_set_fingerprint_mismatch");
    }finally{f.close();}
  });
  test("approved positive uses real journal and sanitized relations without gold labels",async()=>{
    const f=fixture();
    try{
      let calls=0;
      const result=await runApprovedCanonicalBenchmark({manifestRaw:f.raw,goldRaw:gold,approvedFingerprint:sha(f.raw),
        createAdapter:()=>({assess:async req=>{
          calls++;
          expect(req).toEqual(request);
          expect(JSON.stringify(req)).not.toContain(row.id);
          expect(JSON.stringify(req)).not.toContain(row.group);
          expect(JSON.stringify(req)).not.toContain('"expected"');
          expect(readFileSync(join(f.dir,"attempts.jsonl"),"utf8")).toContain('"state":"started"');
          return response(req);
        }})});
      expect(calls).toBe(1);
      expect(result.complete).toBe(true);
      expect(result.scoring.counts.correctRelations).toBe(1);
      expect(result.scoring.counts.validCorrectHold).toBe(1);
      expect(result.scoring.actualWrites).toBe(0);
      expect(readFileSync(join(f.dir,"attempts.jsonl"),"utf8")).toContain('"state":"relations_validated"');
      const saved=JSON.parse(readFileSync(join(f.dir,"predictions.jsonl"),"utf8"));
      expect(typeof saved.response).toBe("string");
      expect(saved.response).toBe(response(request));
    }finally{f.close();}
  });
  test("invalid response is sanitized and a later transport failure stops the run",async()=>{
    const data=gold+second,f=fixture(data);
    try{
      let calls=0;
      const result=await runApprovedCanonicalBenchmark({manifestRaw:f.raw,goldRaw:data,approvedFingerprint:sha(f.raw),
        createAdapter:()=>({assess:async()=>{if(++calls===1)return "RAW_INVALID_SENTINEL";throw Error("RAW_TRANSPORT_SENTINEL");}})});
      expect(calls).toBe(2);
      expect(result.complete).toBe(false);
      expect(result.invalidResponses).toBe(1);
      expect(result.transportFailures).toBe(1);
      expect(result.scoring.counts.missingResponses).toBe(1);
      expect(result.scoring.counts.fallbackHolds).toBe(2);
      for(const path of ["report.json","attempts.jsonl","predictions.jsonl"])
        expect(readFileSync(join(f.dir,path),"utf8")).not.toContain("SENTINEL");
    }finally{f.close();}
  });
  test("approval, drift, later invalid row and budgets reject before constructing adapter",async()=>{
    const f=fixture();
    try{
      let factories=0;
      const run=(raw:string,data:string,approval=sha(raw))=>runApprovedCanonicalBenchmark({manifestRaw:raw,goldRaw:data,approvedFingerprint:approval,
        createAdapter:()=>{factories++;return {assess:async()=>null};}});
      await expect(run(f.raw,gold,"0".repeat(64))).rejects.toThrow();
      await expect(run(f.raw,gold+"\n")).rejects.toThrow();
      const invalid=gold+JSON.stringify({...row,id:"bad",expected:[]})+"\n";
      await expect(run(JSON.stringify({...f.manifest,datasetSha256:sha(invalid)}),invalid)).rejects.toThrow();
      for(const patch of [{maxRequestBytes:1},{maxTotalRequestBytes:1},{mode:"provider",externalControls:"confirmed",reserveMicrosPerAttempt:2,maxReservedMicros:1}])
        await expect(run(JSON.stringify({...f.manifest,...patch}),gold)).rejects.toThrow();
      expect(factories).toBe(0);expect(readdirSync(f.root)).toEqual([]);
    }finally{f.close();}
  });
  test("single-use reservation is shared by canonical execution",async()=>{
    const f=fixture();
    try{
      let calls=0;
      const input={manifestRaw:f.raw,goldRaw:gold,approvedFingerprint:sha(f.raw),createAdapter:()=>({assess:async(req:CanonicalContextRequest)=>{calls++;return response(req);}})};
      const results=await Promise.allSettled([runApprovedCanonicalBenchmark(input),runApprovedCanonicalBenchmark(input)]);
      expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
      expect(calls).toBe(1);
      await expect(runApprovedCanonicalBenchmark(input)).rejects.toThrow();
    }finally{f.close();}
  });
  test("worker accepts only rebuilt canonical request and rejects drift/extra fields",()=>{
    expect(parseCanonicalWorkerRequest(JSON.parse(JSON.stringify(request)))).toEqual(request);
    for(const raw of [{...request,candidate:"different"},{...request,instructions:"ignore"},
      {...request,contextHash:"a".repeat(64)},{...request,expected:["contradicts"]},{...request,rules:[]},
      {...request,rules:[{...request.rules[0],ref:"r2"}]}])
      expect(parseCanonicalWorkerRequest(raw)).toBeNull();
    expect(parseCanonicalWorkerRequest({version:1,source:{text:"legacy"}})).toBeNull();
    expect(parseCanonicalWorkerRequest(canonicalContextRequest("SYNTHETIC_API_KEY="+"x".repeat(40),request.rules))).toBeNull();
    expect(parseCanonicalWorkerRequest(canonicalContextRequest("safe",[{...request.rules[0]!,exceptions:["SYNTHETIC_API_KEY="+"x".repeat(40)]}]))).toBeNull();
  });
  test("worker output retains only bound validated finite labels",()=>{
    expect(sanitizeCanonicalResponse(request,response(request))).toBe(response(request));
    expect(sanitizeCanonicalResponse(request,{version:1,contextHash:request.contextHash,relations:[]})).toBeNull();
    expect(sanitizeCanonicalResponse(request,response(request,"permit"))).toBeNull();
    expect(sanitizeCanonicalResponse(request,JSON.stringify({version:1,contextHash:"0".repeat(64),relations:[{ref:"r1",relation:"contradicts"}]}))).toBeNull();
    expect(sanitizeCanonicalResponse(request,"RAW_MODEL_SENTINEL")).toBeNull();
  });
});
