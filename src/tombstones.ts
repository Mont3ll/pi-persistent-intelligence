import { createHash } from "node:crypto";
import { appendJsonl, readJsonl, writeJsonl } from "./jsonl";
import { ensureMemoryDirs } from "./paths";
import type { DeletionMode, DeletionReason, DeletionTombstone } from "./types";

function hash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 32);
}

export interface CreateDeletionTombstoneInput {
  resource_id?: string;
  profile_id?: string;
  deleted_record_id: string;
  deletion_mode: DeletionMode;
  deletion_reason: DeletionReason;
  content?: string;
  now?: string;
}

export function createDeletionTombstone(input: CreateDeletionTombstoneInput): DeletionTombstone {
  const deletedAt = input.now ?? new Date().toISOString();
  return {
    id: `tomb_${input.deleted_record_id}_${hash(`${input.deleted_record_id}\n${deletedAt}`).slice(0, 10)}`,
    resource_id: input.resource_id,
    profile_id: input.profile_id,
    deleted_record_id: input.deleted_record_id,
    deleted_at: deletedAt,
    deletion_mode: input.deletion_mode,
    deletion_reason: input.deletion_reason,
    content_hash: input.content ? hash(input.content) : undefined,
    content_removed: true,
  };
}

export function appendDeletionTombstone(root: string, tombstone: DeletionTombstone): DeletionTombstone {
  const paths = ensureMemoryDirs(root);
  const rows = readDeletionTombstones(root);
  const matches = rows.filter(row => row.deleted_record_id === tombstone.deleted_record_id);
  if (matches.length > 1) throw new Error("Ambiguous deletion tombstone identity");
  const existing = matches[0];
  if (!existing) {
    appendJsonl(paths.memory.tombstones, tombstone);
    return tombstone;
  }
  // Monotonic transition only. Retain the stable audit identity and original
  // deletion date/hash, remove scope metadata and record the stronger mode.
  // Never downgrade a privacy-purged row or change its tombstone on replay.
  if (existing.deletion_mode !== "audit_preserving" || tombstone.deletion_mode !== "privacy_purge") return existing;
  const upgraded: DeletionTombstone = {
    id: existing.id, deleted_record_id: existing.deleted_record_id,
    deleted_at: existing.deleted_at, deletion_mode: "privacy_purge",
    deletion_reason: tombstone.deletion_reason,
    content_hash: existing.content_hash ?? tombstone.content_hash,
    content_removed: true,
    privacy_purged_at: tombstone.deleted_at,
  };
  writeJsonl(paths.memory.tombstones, rows.map(row => row === existing ? upgraded : row));
  return upgraded;
}

export function readDeletionTombstones(root: string): DeletionTombstone[] {
  const paths = ensureMemoryDirs(root);
  return readJsonl<DeletionTombstone>(paths.memory.tombstones);
}

export function isTombstonedRecord(root: string, recordId: string): boolean {
  return readDeletionTombstones(root).some((tombstone) => tombstone.deleted_record_id === recordId);
}
