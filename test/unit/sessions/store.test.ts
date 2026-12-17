import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore, type SessionRecord } from "../../../src/sessions/store";
import { buildSessionContextBlock } from "../../../src/session-search";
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

/** Persist synthetic index rows in an isolated root; no ambient session discovery. */
function scopedStore(root: string, rows: Array<Partial<SessionRecord> & Pick<SessionRecord, "id">>) {
  const store = new SessionStore(root);
  writeFileSync(join(root, "sessions", "session-index.jsonl"), rows.map(row => JSON.stringify({
    file: "", mtime: 0, sizeBytes: 0, date: "2026-05-12",
    startedAt: "2026-05-12T10:00:00.000Z", endedAt: "2026-05-12T10:01:00.000Z",
    cwd: "", project: "project", projectSlug: "project", archived: false,
    models: [], userMessageCount: 1, toolsUsed: [], filesModified: [],
    firstMessage: "", decisions: [], compactionSummaries: [], totalCost: 0, totalTokens: 0,
    _indexText: "", ...row,
  })).join("\n") + "\n");
  store.load();
  return store;
}

test("automatic session context is directory-bound, not display-name or substring scoped", () => {
  const root = tempRoot(), a = join(root, "a", "project"), b = join(root, "b", "project"),
    c = join(root, "otherproject");
  for (const dir of [a,b,c]) mkdirSync(dir, { recursive: true });
  // Same package name is also insufficient to establish a shared boundary.
  for (const dir of [a,b]) writeFileSync(join(dir,"package.json"), JSON.stringify({name:"same-fixture"}));
  const store = scopedStore(root, [
    {id:"a",cwd:a,firstMessage:"Local fact",decisions:["Local decision"],toolsUsed:["local-tool"]},
    {id:"b",cwd:b,firstMessage:"Foreign fact",name:"Foreign name",decisions:["Foreign decision"],toolsUsed:["foreign-tool"]},
    {id:"c",cwd:c,project:"otherproject",firstMessage:"Similar label fact"},
    {id:"unknown",cwd:"",firstMessage:"Unknown fact"},
    {id:"relative",cwd:"project",firstMessage:"Relative fact"},
    {id:"missing",cwd:join(root,"missing"),firstMessage:"Missing fact"},
    {id:"archived",cwd:a,archived:true,firstMessage:"Archived fact"},
    {id:"yesterday",cwd:a,date:"2026-05-11",firstMessage:"Yesterday fact"},
  ]);
  const block = buildSessionContextBlock(store,"2026-05-12",a);
  expect(block).toContain("Local fact");
  expect(block).toContain("Local decision");
  expect(block).toContain("local-tool");
  for(const marker of ["Foreign","foreign-tool","Similar label","Unknown","Relative","Missing","Archived","Yesterday"]) expect(block).not.toContain(marker);
  const switched = buildSessionContextBlock(store,"2026-05-12",b);
  expect(switched).toContain("Foreign name");
  expect(switched).toContain("Foreign decision");
  expect(switched).not.toContain("Local fact");
  expect(buildSessionContextBlock(store,"2026-05-12")).toBe("");
  expect(buildSessionContextBlock(store,"2026-05-12","project")).toBe("");
  expect(buildSessionContextBlock(store,"2026-05-12",join(root,"missing"))).toBe("");
  // Explicit owner/session search remains available across the index.
  expect(store.list({}).map(s=>s.id)).toContain("b");
});

test("automatic session limit is applied after exact scope filtering", () => {
  const root=tempRoot(), a=join(root,"local"), b=join(root,"foreign");
  mkdirSync(a);mkdirSync(b);
  const store=scopedStore(root,[
    ...[1,2,3,4].map(i=>({id:"foreign"+i,cwd:b,startedAt:`2026-05-12T19:0${i}:00.000Z`,firstMessage:"Foreign "+i})),
    ...[1,2,3,4].map(i=>({id:"local"+i,cwd:a,startedAt:`2026-05-12T10:0${i}:00.000Z`,firstMessage:"Local "+i})),
  ]);
  const block=buildSessionContextBlock(store,"2026-05-12",a);
  expect(block).toContain("Local 4");expect(block).toContain("Local 3");expect(block).toContain("Local 2");
  expect(block).not.toContain("Local 1");expect(block).not.toContain("Foreign");
  expect(block.split("\n").filter(line=>line.startsWith("- "))).toHaveLength(3);
});

test("same resolved git root allows subdirectory continuity but separate checkout stays excluded", () => {
  const root=tempRoot(), a=join(root,"checkout-a"), b=join(root,"checkout-b");
  const sub=join(a,"src");
  for(const dir of [a,b]){
    mkdirSync(join(dir,".git"),{recursive:true});
    writeFileSync(join(dir,".git","config"),'[remote "origin"]\n  url = https://example.invalid/fixture.git\n');
  }
  mkdirSync(sub);
  const store=scopedStore(root,[
    {id:"local",cwd:a,firstMessage:"Same checkout"},
    {id:"foreign",cwd:b,firstMessage:"Separate checkout"},
  ]);
  const block=buildSessionContextBlock(store,"2026-05-12",sub);
  expect(block).toContain("Same checkout");expect(block).not.toContain("Separate checkout");
});
