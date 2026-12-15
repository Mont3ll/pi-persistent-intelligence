import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../../../src/sessions/store";
import { ensureMemoryDirs } from "../../../src/paths";

let tempDirs: string[] = [];
function tempRoot() {
  const root = join(tmpdir(), `pi-sess-store-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  tempDirs.push(root);
  ensureMemoryDirs(root);
  return root;
}

afterEach(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function makeSessionFile(sessDir: string, id: string, cwd: string, userMsg: string, decision?: string): string {
  mkdirSync(sessDir, { recursive: true });
  const file = join(sessDir, `2026-05-12T10-00-00-000Z_${id}.jsonl`);
  const header = { type: "session", version: 3, id, timestamp: "2026-05-12T10:00:00.000Z", cwd };
  const userEntry = {
    type: "message", id: "aa1", parentId: null, timestamp: "2026-05-12T10:01:00.000Z",
    message: { role: "user", content: userMsg + (decision ? `\n${decision}` : ""), timestamp: Date.now() }
  };
  writeFileSync(file, [header, userEntry].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

describe("SessionStore", () => {
  test("loads empty index cleanly", () => {
    const root = tempRoot();
    const store = new SessionStore(root);
    store.load();
    expect(store.size()).toBe(0);
  });

  test("syncs only synthetic active and archived sessions in an isolated home", () => {
    const root = tempRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    const active = makeSessionFile(join(home, ".pi", "agent", "sessions", "fixture"), "active-fixture", project, "Active synthetic session.");
    const archived = makeSessionFile(join(home, ".pi", "agent", "sessions-archive", "fixture"), "archive-fixture", project, "Archived synthetic session.");
    // parser.ts resolves its default directories at module initialization.
    // Changing HOME in the shared test process after import is too late
    // and mutating global env would contaminate unrelated tests.
    const modulePath = fileURLToPath(new URL("../../../src/sessions/store.ts", import.meta.url));
    const script = `
      import assert from "node:assert/strict";
      import { homedir } from "node:os";
      import { appendFileSync, unlinkSync } from "node:fs";
      assert.equal(homedir(), ${JSON.stringify(home)});
      const { SessionStore } = await import(${JSON.stringify(modulePath)});
      const store = new SessionStore(${JSON.stringify(root)});
      store.load();
      assert.equal(store.size(), 0);
      assert.deepEqual(store.sync(), {added:2,updated:0,removed:0});
      assert.equal(store.size(), 2);
      assert.equal(store.get("active-fixture")?.file, ${JSON.stringify(active)});
      assert.equal(store.get("active-fixture")?.archived, false);
      assert.equal(store.get("archive-fixture")?.file, ${JSON.stringify(archived)});
      assert.equal(store.get("archive-fixture")?.archived, true);
      assert.deepEqual(store.sync(), {added:0,updated:0,removed:0});
      appendFileSync(${JSON.stringify(active)}, "\\n");
      assert.deepEqual(store.sync(), {added:0,updated:1,removed:0});
      unlinkSync(${JSON.stringify(archived)});
      assert.deepEqual(store.sync(), {added:0,updated:0,removed:1});
      const reloaded = new SessionStore(${JSON.stringify(root)});
      reloaded.load();
      assert.equal(reloaded.size(), 1);
      assert.equal(reloaded.get("active-fixture")?.file, ${JSON.stringify(active)});
      assert.equal(reloaded.get("archive-fixture"), null);
    `;
    const child = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      env: { HOME: home, USERPROFILE: home, TMPDIR: root, PATH: process.env.PATH ?? "" },
      encoding: "utf8",
      timeout: 4000,
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error("Isolated session sync failed: " + child.stderr);
    expect(child.status).toBe(0);
  });

  test("search returns empty for no records", () => {
    const root = tempRoot();
    const store = new SessionStore(root);
    store.load();
    const results = store.search({ query: "memory governance" });
    expect(results).toHaveLength(0);
  });

  test("list returns empty for no records", () => {
    const root = tempRoot();
    const store = new SessionStore(root);
    store.load();
    const sessions = store.list({});
    expect(sessions).toHaveLength(0);
  });

  test("getTodaySummary returns empty string for no sessions", () => {
    const root = tempRoot();
    const store = new SessionStore(root);
    store.load();
    expect(store.getTodaySummary("2026-05-12")).toBe("");
  });

  test("getRecentDecisions returns empty for no sessions", () => {
    const root = tempRoot();
    const store = new SessionStore(root);
    store.load();
    expect(store.getRecentDecisions(7)).toHaveLength(0);
  });
});
