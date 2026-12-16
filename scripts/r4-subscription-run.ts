/** Subscription-only synthetic benchmark. Separate from API-key and loopback CLIs. */
import { mkdirSync,readFileSync,statSync,mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { failureFromError,transportError } from "../src/semantic-transport-diagnostic";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandJsonAdapter } from "../src/semantic-assessment-command";
import { describeCanonicalBenchmarkRun,describeSubscriptionPropositionRun,prepareSubscriptionCanonicalRun,
  prepareSubscriptionPropositionRun,runApprovedSubscriptionCanonicalRun,runApprovedSubscriptionPropositionRun,runApprovedSubscriptionTypedPropositionRun,
  type BenchmarkRunContext } from "../src/semantic-benchmark-run";
import type { CanonicalContextRequest } from "../src/semantic-canonical-context";
import type { SemanticRequest } from "../src/semantic-assessment";
import { subscriptionCredentials, type SubscriptionPropositionMode } from "../src/semantic-subscription";
function read(path:string,limit:number) {
  const stat=statSync(path);if(!stat.isFile()||stat.size>limit)throw Error("invalid_input");
  const bytes=readFileSync(path);if(bytes.length>limit)throw Error("invalid_input");
  return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
}
try {
  const [action,protocol,first,second,approval]=process.argv.slice(2);
  if(protocol!=="propositions"&&protocol!=="canonical-relations-v1"&&protocol!=="propositions-quote-v1"&&protocol!=="propositions-quote-v2"&&protocol!=="propositions-typed-quote-v1")throw Error("invalid_protocol");
  const canonical=protocol==="canonical-relations-v1";
  const quoteOnly:SubscriptionPropositionMode=protocol==="propositions-typed-quote-v1"?"quotes-typed-v1":protocol==="propositions-quote-v2"?"quotes-v2":protocol==="propositions-quote-v1";
  if(!first||!second)throw Error("invalid_arguments");
  if(action==="describe") {
    if(process.argv.length!==6||(second!=="development"&&second!=="holdout"))throw Error("invalid_arguments");
    const gold=read(first,8_000_000);
    const summary=canonical?describeCanonicalBenchmarkRun(gold,second):describeSubscriptionPropositionRun(gold,second,quoteOnly);
    process.stdout.write(JSON.stringify(summary,null,2)+"\n");
  } else {
    if((action!=="prepare"&&action!=="run")||process.argv.length!==(action==="prepare"?6:7))throw Error("invalid_arguments");
    const manifestRaw=read(first,16_384),goldRaw=read(second,8_000_000);
    const summary=canonical?prepareSubscriptionCanonicalRun(manifestRaw,goldRaw):prepareSubscriptionPropositionRun(manifestRaw,goldRaw,quoteOnly);
    if(action==="prepare")process.stdout.write(JSON.stringify(summary,null,2)+"\n");
    else {
      if(!approval||approval!==summary.fingerprint)throw Error("approval_mismatch");
      // No ambient auth, preload, API key, custom endpoint or inherited proxy configuration.
      const worker=fileURLToPath(new URL("./r4-pi-semantic-worker.ts",import.meta.url));
      // Test the actual worker import in a private child, with no OAuth,
      // no inherited resolution/preload settings and auto-install disabled.
      // This is before createAdapter/reservation, not a model attempt.
      const preflight=mkdtempSync(join(tmpdir(),"pi-r4-sdk-preflight-"));
      try{
        const home=join(preflight,"home"),tmp=join(preflight,"tmp");
        mkdirSync(home,{mode:0o700});mkdirSync(tmp,{mode:0o700});
        const probe=await commandJsonAdapter<null>(process.execPath,["--no-install",worker,"--subscription-preflight"],20_000,
          {PATH:"/usr/bin:/bin",HOME:home,TMPDIR:tmp},preflight,true).assess(null);
        if(!probe||typeof probe!=="object"||JSON.stringify(probe)!==JSON.stringify({sdk:"available"}))
          throw transportError("sdk_incompatible","not_attempted");
      }finally{rmSync(preflight,{recursive:true,force:true});}
      // The manifest has already been fully validated by prepare. Check the
      // owner-selected credential before reservation too; recheck in child.
      try{subscriptionCredentials(JSON.parse(manifestRaw).authFile);}
      catch{throw transportError("credential_unavailable","not_attempted");}
      const factory=<R>({manifest,directory}:BenchmarkRunContext)=>{
        if(manifest.mode!=="subscription"||!manifest.authFile)throw Error("invalid_subscription_manifest");
        subscriptionCredentials(manifest.authFile);
        const home=join(directory,"home"),tmp=join(directory,"tmp");
        mkdirSync(home,{mode:0o700});mkdirSync(tmp,{mode:0o700});
        return commandJsonAdapter<R>(process.execPath,["--no-install",worker,"--subscription",...(canonical?["--canonical"]:quoteOnly==="quotes-typed-v1"?["--typed-quote-v1"]:quoteOnly==="quotes-v2"?["--quote-v2"]:quoteOnly?["--quote"]:[])],60_000,
          {PATH:"/usr/bin:/bin",HOME:home,TMPDIR:tmp,PI_R4_PI_PROVIDER:manifest.provider,
           PI_R4_PI_MODEL:manifest.model,PI_R4_SUBSCRIPTION_AUTH_FILE:manifest.authFile},directory,true);
      };
      const input={manifestRaw,goldRaw,approvedFingerprint:approval};
      const report=canonical
        ?await runApprovedSubscriptionCanonicalRun({...input,createAdapter:factory<CanonicalContextRequest>})
        :quoteOnly==="quotes-typed-v1"?await runApprovedSubscriptionTypedPropositionRun({...input,createAdapter:factory<SemanticRequest>})
        :await runApprovedSubscriptionPropositionRun({...input,createAdapter:factory<SemanticRequest>},quoteOnly);
      process.stdout.write(JSON.stringify(report,null,2)+"\n");
      if(!report.complete)process.exitCode=2;
    }
  }
}catch(error){const failure=failureFromError(error);process.stderr.write(failure?JSON.stringify(failure)+"\n":"subscription_benchmark_run_failed\n");process.exitCode=1;}
