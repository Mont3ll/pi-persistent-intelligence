import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const root = join(import.meta.dir, "../..");

test("the install contains the extension import graph and excludes evaluation tooling", () => {
  const pack = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline"], {
    cwd: root, encoding: "utf8", timeout: 30000,
  });
  if (pack.status !== 0) throw Error(pack.error?.message ?? pack.stderr);
  const files = new Set<string>(JSON.parse(pack.stdout)[0].files.map((f: {path:string}) => f.path));
  expect([...files].filter(path => path.startsWith("scripts/") || path.startsWith("verification/"))).toEqual([]);
  for (const name of ["benchmark", "benchmark-run", "canonical-benchmark", "canonical-wire",
    "completion", "subscription", "typed-benchmark", "comparison", "replay"]) {
    expect(files.has("src/semantic-" + name + ".ts")).toBe(false);
  }
  expect(files.has("src/replay-fixtures.ts")).toBe(false);
  expect(files.has("docs/wiki/r4-queued-typed-review.md")).toBe(true);
  const pending = ["index.ts"];
  const seen = new Set<string>();
  while (pending.length) {
    const path = pending.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    if (!files.has(path)) throw Error("Missing runtime module " + path);
    const source = readFileSync(join(root, path), "utf8");
    for (const [, spec] of source.matchAll(/(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = normalize(join(dirname(path), spec));
      const target = [base, base + ".ts", base + "/index.ts"].find(x => x.endsWith(".ts") && existsSync(join(root, x)));
      if (target) pending.push(target);
    }
  }
}, 35000);

test("only the extension is registered with Pi", () => {
  const config = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(config.pi.extensions).toEqual(["./index.ts"]);
  expect(config.pi.skills).toEqual(["./skills"]);
});
