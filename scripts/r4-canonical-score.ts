/** Offline request preparation and scoring; no inference or store access. */
import { readFileSync, statSync } from "node:fs";
import { prepareCanonicalBenchmark, scoreCanonicalBenchmark } from "../src/semantic-canonical-benchmark";
try {
  const [mode, goldPath, third, fourth] = process.argv.slice(2);
  const partition = mode === "prepare" ? third : fourth;
  if (!goldPath || (partition !== "development" && partition !== "holdout")
    || !((mode === "prepare" && process.argv.length === 5) || (mode === "score" && third && process.argv.length === 6)))
    throw Error("invalid_arguments");
  const read = (path: string) => {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 8_000_000) throw Error("invalid_input");
    const bytes = readFileSync(path);
    if (bytes.length > 8_000_000) throw Error("invalid_input");
    return new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(bytes);
  };
  const gold = read(goldPath);
  if (mode === "prepare") {
    const requests = prepareCanonicalBenchmark(gold, partition);
    process.stdout.write(requests.map(row => JSON.stringify(row)).join("\n") + "\n");
  } else process.stdout.write(JSON.stringify(scoreCanonicalBenchmark(gold, read(third!), partition),null,2) + "\n");
} catch { process.stderr.write("canonical_benchmark_failed\n"); process.exitCode = 1; }
