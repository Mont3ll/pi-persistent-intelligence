/** Offline scorer. Does not load a provider, launch a worker or alter a PI store. */
import { readFileSync, statSync } from "node:fs";
import { scoreSemanticBenchmark } from "../src/semantic-benchmark";

try {
  const [goldPath, predictionPath, partition] = process.argv.slice(2);
  if (!goldPath || !predictionPath || (partition !== "development" && partition !== "holdout")
    || process.argv.length !== 5) throw new Error("invalid_arguments");
  const readBounded = (path: string) => {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 8_000_000) throw new Error("invalid_input_file");
    const bytes = readFileSync(path);
    if (bytes.byteLength > 8_000_000) throw new Error("invalid_input_file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  const report = scoreSemanticBenchmark(readBounded(goldPath), readBounded(predictionPath), partition);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} catch {
  process.stderr.write("semantic_benchmark_scoring_failed\n");
  process.exitCode = 1;
}
