import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
  files: string[];
};
const required = [
  "scripts/r4-pi-semantic-worker.ts",
  "scripts/r4-semantic-evaluate.ts",
  "scripts/r4-semantic-score.ts",
  "scripts/r4-semantic-run.ts",
  "scripts/r4-canonical-score.ts",
  "scripts/r4-canonical-run.ts",
  "scripts/r4-subscription-run.ts",
];

describe("R4 evaluation package distribution contract", () => {
  for (const path of required) {
    test(`explicit documented entry point is shipped: ${path}`, () => {
      expect(manifest.files).toContain(path);
      expect(existsSync(new URL(path, root))).toBe(true);
    });
  }

  test("evaluation scripts remain opt-in and are not Pi extension entry points", () => {
    const config = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
      pi: { extensions: string[] };
    };
    expect(config.pi.extensions).toEqual(["./index.ts"]);
  });
});
