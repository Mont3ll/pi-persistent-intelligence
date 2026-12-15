import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureMemoryDirs } from "../../src/paths";
import { appendDeletionTombstone, createDeletionTombstone, isTombstonedRecord, readDeletionTombstones } from "../../src/tombstones";

let dirs: string[] = [];
function root() { const dir = mkdtempSync(join(tmpdir(), "pi-tomb-")); dirs.push(dir); ensureMemoryDirs(dir); return dir; }
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs = []; });

describe("deletion tombstones", () => {
  test("creates content-free tombstone for privacy purge", () => {
    const tombstone = createDeletionTombstone({
      resource_id: "user:test",
      profile_id: "project:test",
      deleted_record_id: "mem_sensitive",
      deletion_mode: "privacy_purge",
      deletion_reason: "privacy_sensitive",
      content: "secret memory text",
      now: "2026-05-19T10:00:00.000Z",
    });

    expect(tombstone.id).toContain("tomb_mem_sensitive_");
    expect(tombstone.deleted_record_id).toBe("mem_sensitive");
    expect(tombstone.content_removed).toBe(true);
    expect(tombstone.content_hash).toHaveLength(32);
    expect(JSON.stringify(tombstone)).not.toContain("secret memory text");
  });

  test("appends, reads, and checks tombstones", () => {
    const dir = root();
    const tombstone = appendDeletionTombstone(dir, createDeletionTombstone({ deleted_record_id: "mem_1", deletion_mode: "audit_preserving", deletion_reason: "invalid", now: "2026-05-19T10:00:00.000Z" }));

    expect(readDeletionTombstones(dir)).toHaveLength(1);
    expect(isTombstonedRecord(dir, "mem_1")).toBe(true);
    expect(isTombstonedRecord(dir, "mem_2")).toBe(false);
    expect(existsSync(join(dir, "memory", "tombstones.jsonl"))).toBe(true);
    expect(readFileSync(join(dir, "memory", "tombstones.jsonl"), "utf-8")).toContain(tombstone.id);
  });
});

test("audit tombstone escalates monotonically and retains stable identity", () => {
  const dir = root();
  const first = appendDeletionTombstone(dir, createDeletionTombstone({
    deleted_record_id:"mem_1", deletion_mode:"audit_preserving", deletion_reason:"invalid",
    resource_id:"private-resource", profile_id:"private-profile", content:"synthetic original", now:"2026-12-15T12:00:00Z",
  }));
  const upgraded = appendDeletionTombstone(dir, createDeletionTombstone({
    deleted_record_id:"mem_1", deletion_mode:"privacy_purge", deletion_reason:"privacy_sensitive",
    now:"2026-12-15T13:00:00Z",
  }));
  expect(upgraded.id).toBe(first.id);
  expect(upgraded.deleted_at).toBe(first.deleted_at);
  expect(upgraded.content_hash).toBe(first.content_hash);
  expect(upgraded.deletion_mode).toBe("privacy_purge");
  expect(upgraded.privacy_purged_at).toBe("2026-12-15T13:00:00Z");
  expect(upgraded.resource_id).toBeUndefined();
  expect(upgraded.profile_id).toBeUndefined();
  expect(appendDeletionTombstone(dir,first)).toEqual(upgraded);
  expect(readDeletionTombstones(dir)).toEqual([upgraded]);
  expect(isTombstonedRecord(dir,"mem_1")).toBe(true);
});
