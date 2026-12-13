import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareSemanticBenchmarkRun, runApprovedSemanticBenchmark } from "../../src/semantic-benchmark-run";
import type { SemanticRequest } from "../../src/semantic-assessment";
import { commandSemanticAdapter } from "../../src/semantic-assessment-command";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const text = "Always run the synthetic audit in this project.";
const prop = { start: 0, end: text.length, quote: text, disposition: "durable", endorsement: "direct_user", duration: "standing", scope: "project" };
const gold = JSON.stringify({ id: "private-label-id", group: "test", partition: "development",
  original: { sessionId: "private-session-id", turnId: "private-turn-id", text }, expected: [prop] }) + "\n";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-r4-run-"));
  chmodSync(root, 0o700);
  const manifest = { version: 1, datasetSha256: sha(gold), partition: "development",
    dataClass: "reviewed-public-synthetic", mode: "loopback", provider: "synthetic", model: "test",
    declaredDestination: "localhost", declaredRetention: "none", ledgerRoot: root,
    maxAttempts: 1, maxRequestBytes: 36000, maxTotalRequestBytes: 36000,
    reserveMicrosPerAttempt: 0, maxReservedMicros: 0, operatorReview: "confirmed", externalControls: "not-applicable" };
  const raw = JSON.stringify(manifest);
  return { root, manifest, raw, close: () => rmSync(root, { recursive: true, force: true }) };
}
const proposal = (r: SemanticRequest) => ({ version: 1, sourceHash: r.source.hash, outcome: "proposed", propositions: [prop] });

describe("R4 approved read-only benchmark run", () => {
  test("prepare fingerprints exact plan and no execution", () => {
    const f = fixture();
    try {
      const p = prepareSemanticBenchmarkRun(f.raw, gold);
      expect(p.fingerprint).toBe(sha(f.raw));
      expect(p.plannedAttempts).toBe(1);
      expect(p.actualProviderSpend).toBeNull();
      expect(readdirSync(f.root)).toEqual([]);
    } finally { f.close(); }
  });
  test("positive approved run validates proposal and excludes gold metadata from requests", async () => {
    const f = fixture();
    try {
      const r = await runApprovedSemanticBenchmark({ manifestRaw: f.raw, goldRaw: gold, approvedFingerprint: sha(f.raw),
        createAdapter: () => ({ assess: async request => {
          const encoded = JSON.stringify(request);
          expect(encoded).not.toContain("private-label-id");
          expect(encoded).not.toContain("private-session-id");
          expect(encoded).not.toContain("private-turn-id");
          expect(encoded).not.toContain('"expected"');
          return proposal(request);
        } }) });
      expect(r.complete).toBe(true);
      expect(r.attempted).toBe(1);
      expect(r.scoring.counts.correctUseful).toBe(1);
      expect(r.scoring.actualWrites).toBe(0);
      const dir = join(f.root, sha(f.raw));
      expect(readFileSync(join(dir, "attempts.jsonl"), "utf8")).toContain('"state":"started"');
      expect(readFileSync(join(dir, "predictions.jsonl"), "utf8")).toContain("private-label-id");
    } finally { f.close(); }
  });
  test("wrong approval, changed corpus and forbidden data class never create adapter", async () => {
    const f = fixture();
    try {
      let made = 0;
      const run = (manifestRaw: string, goldRaw: string, approvedFingerprint: string) =>
        runApprovedSemanticBenchmark({ manifestRaw, goldRaw, approvedFingerprint,
          createAdapter: () => { made++; return { assess: async () => ({}) }; } });
      await expect(run(f.raw, gold, "0".repeat(64))).rejects.toThrow();
      await expect(run(f.raw, gold + "\n", sha(f.raw))).rejects.toThrow();
      const denied = JSON.stringify({ ...f.manifest, dataClass: "private" });
      await expect(run(denied, gold, sha(denied))).rejects.toThrow();
      expect(made).toBe(0);
      expect(readdirSync(f.root)).toEqual([]);
    } finally { f.close(); }
  });
  test("all request and estimated spend limits preflight the complete corpus", () => {
    const f = fixture();
    try {
      for (const overrides of [{ maxRequestBytes: 1 }, { maxTotalRequestBytes: 1 },
        { mode: "provider", externalControls: "confirmed", reserveMicrosPerAttempt: 2, maxReservedMicros: 1 },
        { mode: "provider", externalControls: "not-applicable", reserveMicrosPerAttempt: 1, maxReservedMicros: 1 }]) {
        expect(() => prepareSemanticBenchmarkRun(JSON.stringify({ ...f.manifest, ...overrides }), gold)).toThrow();
      }
      // Use two valid rows, with the second intentionally empty to isolate attempt budget.
      const second = JSON.stringify({ id: "two", group: "two", partition: "development",
        original: { sessionId: "two", turnId: "two", text: "No labelled rule." }, expected: [] }) + "\n";
      expect(() => prepareSemanticBenchmarkRun(JSON.stringify({ ...f.manifest, datasetSha256: sha(gold + second) }), gold + second)).toThrow("attempt_budget_exceeded");
    } finally { f.close(); }
  });
  test("same approval cannot be reused or concurrently executed", async () => {
    const f = fixture();
    try {
      let calls = 0;
      const input = { manifestRaw: f.raw, goldRaw: gold, approvedFingerprint: sha(f.raw),
        createAdapter: () => ({ assess: async (r: SemanticRequest) => { calls++; return proposal(r); } }) };
      const results = await Promise.allSettled([runApprovedSemanticBenchmark(input), runApprovedSemanticBenchmark(input)]);
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(calls).toBe(1);
      await expect(runApprovedSemanticBenchmark(input)).rejects.toThrow();
    } finally { f.close(); }
  });
  test("transport failure is journaled, never retried and leaves missing denominator", async () => {
    const f = fixture();
    try {
      const input = { manifestRaw: f.raw, goldRaw: gold, approvedFingerprint: sha(f.raw),
        createAdapter: () => ({ assess: async () => { throw new Error("SECRET_SENTINEL"); } }) };
      const r = await runApprovedSemanticBenchmark(input);
      expect(r.complete).toBe(false);
      expect(r.transportFailures).toBe(1);
      expect(r.scoring.counts.missingResponses).toBe(1);
      expect(r.scoring.counts.missedUseful).toBe(1);
      expect(readFileSync(join(f.root, sha(f.raw), "attempts.jsonl"), "utf8")).not.toContain("SECRET_SENTINEL");
      await expect(runApprovedSemanticBenchmark(input)).rejects.toThrow();
    } finally { f.close(); }
  });
  test("invalid raw output is sanitized, distinct from real abstention", async () => {
    const f = fixture();
    try {
      const r = await runApprovedSemanticBenchmark({ manifestRaw: f.raw, goldRaw: gold, approvedFingerprint: sha(f.raw),
        createAdapter: () => ({ assess: async () => ({ secret: "RAW_MODEL_SENTINEL" }) }) });
      expect(r.invalidResponses).toBe(1);
      expect(r.scoring.counts.invalidResponses).toBe(1);
      expect(readFileSync(join(f.root, sha(f.raw), "predictions.jsonl"), "utf8")).not.toContain("RAW_MODEL_SENTINEL");
    } finally { f.close(); }
  });
  test("all gold rows validate before adapter creation and no calls follow a transport failure", async () => {
    const f = fixture();
    try {
      const second = JSON.stringify({ id: "two", group: "two", partition: "development",
        original: { sessionId: "two", turnId: "two", text: "No labelled rule." }, expected: [] }) + "\n";
      const valid = gold + second;
      const invalid = gold + second.replace('"expected":[]', '"expected":[{}]');
      const rawFor = (data: string) => JSON.stringify({ ...f.manifest, datasetSha256: sha(data), maxAttempts: 2 });
      let factories = 0, attempts = 0;
      const run = (data: string) => runApprovedSemanticBenchmark({
        manifestRaw: rawFor(data), goldRaw: data, approvedFingerprint: sha(rawFor(data)),
        createAdapter: () => {
          factories++;
          return { assess: async () => { attempts++; throw new Error("transport_failure"); } };
        },
      });
      await expect(run(invalid)).rejects.toThrow();
      expect(factories).toBe(0);
      const r = await run(valid);
      expect(attempts).toBe(1);
      expect(r.scoring.counts.missingResponses).toBe(2);
      expect(r.complete).toBe(false);
    } finally { f.close(); }
  });
  test("explicit model abstention is preserved as distinct from malformed output", async () => {
    const f = fixture();
    try {
      const r = await runApprovedSemanticBenchmark({ manifestRaw: f.raw, goldRaw: gold, approvedFingerprint: sha(f.raw),
        createAdapter: () => ({ assess: async request => ({
          version: 1, sourceHash: request.source.hash, outcome: "abstain", propositions: [],
        }) }) });
      expect(r.modelAbstentions).toBe(1);
      expect(r.invalidResponses).toBe(0);
      expect(r.scoring.counts.modelAbstentions).toBe(1);
      expect(r.scoring.counts.missedUseful).toBe(1);
    } finally { f.close(); }
  });
  test("insecure ledger root is rejected before adapter creation", async () => {
    const f = fixture();
    try {
      chmodSync(f.root, 0o755);
      await expect(runApprovedSemanticBenchmark({ manifestRaw: f.raw, goldRaw: gold, approvedFingerprint: sha(f.raw),
        createAdapter: () => { throw new Error("unexpected_adapter"); } })).rejects.toThrow("unsafe_benchmark_ledger_root");
    } finally { f.close(); }
  });
  test("explicit child environment and cwd do not inherit ambient credentials or caller cwd", async () => {
    const f = fixture();
    const prior = process.env.PI_R4_TEST_AMBIENT_SENTINEL;
    process.env.PI_R4_TEST_AMBIENT_SENTINEL = "secret";
    try {
      const adapter = commandSemanticAdapter(process.execPath, ["-e",
        "process.stdout.write(JSON.stringify({ambient:process.env.PI_R4_TEST_AMBIENT_SENTINEL??null,explicit:process.env.PI_R4_TEST_EXPLICIT??null,cwd:process.cwd()}))"], 5000,
        { PI_R4_TEST_EXPLICIT: "only" }, f.root);
      const r = await adapter.assess({ version: 1, source: { role: "user", sessionId: "a", turnId: "b", text, hash: sha(text) }, instructions: "test" });
      expect(r).toEqual({ ambient: null, explicit: "only", cwd: f.root });
    } finally {
      if (prior === undefined) delete process.env.PI_R4_TEST_AMBIENT_SENTINEL;
      else process.env.PI_R4_TEST_AMBIENT_SENTINEL = prior;
      f.close();
    }
  });
});
