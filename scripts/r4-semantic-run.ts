/** Explicitly approved, read-only public/synthetic benchmark. No live hook. */
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandSemanticAdapter } from "../src/semantic-assessment-command";
import { prepareSemanticBenchmarkRun, runApprovedSemanticBenchmark } from "../src/semantic-benchmark-run";

function readBounded(path: string, limit: number): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > limit) throw new Error("invalid_run_input");
  const bytes = readFileSync(path);
  if (bytes.byteLength > limit) throw new Error("invalid_run_input");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

try {
  const [action, manifestPath, goldPath, approvedFingerprint] = process.argv.slice(2);
  if (!manifestPath || !goldPath || (action !== "prepare" && action !== "run")
    || (action === "prepare" ? process.argv.length !== 5 : process.argv.length !== 6))
    throw new Error("invalid_run_arguments");
  const manifestRaw = readBounded(manifestPath, 16_384);
  const goldRaw = readBounded(goldPath, 8_000_000);
  const summary = prepareSemanticBenchmarkRun(manifestRaw, goldRaw);
  if (action === "prepare") {
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } else {
    // A separate explicit operator invocation is required. No default credential,
    // ambient auth store, arbitrary model executable or inherited preload.
    const credential = process.env.PI_R4_BENCHMARK_API_KEY?.trim();
    if (!credential || !approvedFingerprint || approvedFingerprint !== summary.fingerprint)
      throw new Error("benchmark_approval_or_credential_missing");
    if (summary.mode === "loopback") {
      // The production CLI cannot itself prove an offline network namespace.
      // Loopback tests use the trusted verifier-only library adapter boundary.
      // Never let a nominal zero-cost manifest accidentally reach a provider.
      throw new Error("loopback_requires_isolated_verifier_adapter");
    }
    const worker = fileURLToPath(new URL("./r4-pi-semantic-worker.ts", import.meta.url));
    const report = await runApprovedSemanticBenchmark({
      manifestRaw, goldRaw, approvedFingerprint,
      createAdapter: ({ manifest, directory }) => {
        const home = join(directory, "home"), tmp = join(directory, "tmp");
        mkdirSync(home, { mode: 0o700 }); mkdirSync(tmp, { mode: 0o700 });
        return commandSemanticAdapter(process.execPath, [worker], 20_000, {
          PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp,
          PI_R4_PI_PROVIDER: manifest.provider, PI_R4_PI_MODEL: manifest.model,
          PI_R4_PI_API_KEY: credential,
        }, directory);
      },
    });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    if (!report.complete) process.exitCode = 2;
  }
} catch {
  process.stderr.write("semantic_benchmark_run_failed\n");
  process.exitCode = 1;
}
