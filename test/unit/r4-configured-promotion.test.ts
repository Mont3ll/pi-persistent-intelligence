import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configuredPromotion } from "../../src/configured-promotion";
import { factStoreIdentity } from "../../src/semantic-fact-store";
import { ensureMemoryDirs } from "../../src/paths";
import { defaultConfig } from "../../src/config";
import { transportHost } from "../../src/semantic-promotion-transport";

const sha = (s:string) => createHash("sha256").update(s).digest("hex");

async function setup(check:(root:string)=>void | Promise<void>){
  const root = realpathSync(mkdtempSync(join(tmpdir(),"pi-configured-test-")));
  const project="test_project";
  const file=join(root,"fixture");
  writeFileSync(file,"fixture",{mode:0o700});
  const paths=ensureMemoryDirs(root);
  writeFileSync(paths.config,JSON.stringify({...defaultConfig,
    capture:{...defaultConfig.capture,semanticReview:"queued-typed",semanticReviewMaxAttempts:3},
    curator:{...defaultConfig.curator,semanticAuto:"off",autoCurate:"all-eligible",minEvidenceCount:1}}));
  const target={provider:"fixture",model:"test",destination:"local",retention:"none"};
  const env:Record<string,string>={
    PROMOTION_COMMAND:"enabled",PROMOTION_APPROVED:"yes",PROMOTION_BIN:file,
    PROMOTION_ARGS:"[]",PROMOTION_BIN_SHA256:sha("fixture"),
    TYPED_PROJECT_ID:project,TYPED_ROOT:root,PI_PROVIDER:target.provider,
    PI_MODEL:target.model,PI_API_KEY:"synthetic",TYPED_DESTINATION:target.destination,
    TYPED_RETENTION:target.retention,DATA_TRANSMISSION_APPROVED:"yes",
    TYPED_REVIEW_APPROVED:"yes",CANONICAL_CONTEXT_APPROVED:"no",
    PROMOTION_POLICY:JSON.stringify({...target,version:1,project,store:sha(factStoreIdentity(root)!),
      lane:"fact",cap:8,reviewLimit:3,expiresAt:Date.now()+60000,transmit:true})
  };
  const restore=new Map<string,string|undefined>();
  try {
    for(const [k,v] of Object.entries(env)){
      const name="PI_R4_"+k;
      restore.set(name,process.env[name]);
      process.env[name]=v;
    }
    await check(root);
  } finally {
    for(const [k,v] of restore) {
      if(v===undefined)delete process.env[k];else process.env[k]=v;
    }
    rmSync(root,{recursive:true,force:true});
  }
}

test("configured promotion pins scope and latches observed withdrawal",()=>setup(root=>{
  expect(configuredPromotion(root,"other")).toBeUndefined();
  const transport=configuredPromotion(root,"test_project")!;
  expect(transport.approveCanonicalContext()).toBe(false);
  const worker=transportHost(transport).worker;
  expect(worker.approved()).toBe(true);
  process.env.PI_R4_PROMOTION_APPROVED="no";
  expect(worker.approved()).toBe(false);
  process.env.PI_R4_PROMOTION_APPROVED="yes";
  expect(worker.approved()).toBe(false);
}));

for(const key of ["PROMOTION_COMMAND","PROMOTION_APPROVED","PROMOTION_BIN_SHA256",
  "TYPED_REVIEW_APPROVED","DATA_TRANSMISSION_APPROVED","PROMOTION_POLICY","PI_API_KEY"]){
  test("configured promotion requires "+key,()=>setup(root=>{
    delete process.env["PI_R4_"+key];
    expect(configuredPromotion(root,"test_project")).toBeUndefined();
  }));
}

test("configured command passes promotion stage to a real fixture child",()=>setup(async root=>{
  const file=realpathSync(process.execPath);
  process.env.PI_R4_PROMOTION_BIN=file;
  process.env.PI_R4_PROMOTION_BIN_SHA256=createHash("sha256").update(readFileSync(file)).digest("hex");
  process.env.PI_R4_PROMOTION_ARGS=JSON.stringify(["-e",
    "process.stdin.on('end',()=>process.stdout.write(JSON.stringify({stage:process.env.PI_R4_PROMOTION_STAGE,offline:!!process.env.PI_R4_OFFLINE_STAGE})));process.stdin.resume()"]);
  const t=configuredPromotion(root,"test_project")!;
  const raw=await t.exchange("confirmation","{}",new AbortController().signal);
  expect(JSON.parse(raw)).toEqual({stage:"confirmation",offline:false});
}));
