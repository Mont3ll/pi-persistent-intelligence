/** Explicit opt-in canonical benchmark. Never imported by installed host. */
import { mkdirSync,readFileSync,statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandJsonAdapter } from "../src/semantic-assessment-command";
import { describeCanonicalBenchmarkRun,prepareCanonicalBenchmarkRun,runApprovedCanonicalBenchmark } from "../src/semantic-benchmark-run";
import type { CanonicalContextRequest } from "../src/semantic-canonical-context";
function read(path:string,limit:number){
  const stat=statSync(path);if(!stat.isFile()||stat.size>limit)throw Error("invalid_input");
  const bytes=readFileSync(path);if(bytes.length>limit)throw Error("invalid_input");
  return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
}
try {
  const [action,manifestPath,goldPath,approvedFingerprint]=process.argv.slice(2);
  if (action==="describe") {
    if (!manifestPath || (goldPath!=="development"&&goldPath!=="holdout") || process.argv.length!==5) throw Error("invalid_arguments");
    process.stdout.write(JSON.stringify(describeCanonicalBenchmarkRun(read(manifestPath,8000000),goldPath),null,2)+"\n");
  } else {
  if(!manifestPath||!goldPath||(action!=="prepare"&&action!=="run")
    ||process.argv.length!==(action==="prepare"?5:6))throw Error("invalid_arguments");
  const manifestRaw=read(manifestPath,16384),goldRaw=read(goldPath,8000000);
  const summary=prepareCanonicalBenchmarkRun(manifestRaw,goldRaw);
  if(action==="prepare")process.stdout.write(JSON.stringify(summary,null,2)+"\n");
  else {
    const credential=process.env.PI_R4_BENCHMARK_API_KEY?.trim();
    if(!credential||!approvedFingerprint||approvedFingerprint!==summary.fingerprint||summary.mode!=="provider")
      throw Error("approval_or_provider_required");
    const worker=fileURLToPath(new URL("./r4-pi-semantic-worker.ts",import.meta.url));
    const report=await runApprovedCanonicalBenchmark({manifestRaw,goldRaw,approvedFingerprint,
      createAdapter:({manifest,directory})=>{
        const home=join(directory,"home"),tmp=join(directory,"tmp");
        mkdirSync(home,{mode:0o700});mkdirSync(tmp,{mode:0o700});
        return commandJsonAdapter<CanonicalContextRequest>(process.execPath,[worker,"--canonical"],20000,
          {PATH:"/usr/bin:/bin",HOME:home,TMPDIR:tmp,PI_R4_PI_PROVIDER:manifest.provider,
           PI_R4_PI_MODEL:manifest.model,PI_R4_PI_API_KEY:credential},directory);
      }});
    process.stdout.write(JSON.stringify(report,null,2)+"\n");
    if(!report.complete)process.exitCode=2;
  }
  }
} catch {process.stderr.write("canonical_benchmark_run_failed\n");process.exitCode=1;}
