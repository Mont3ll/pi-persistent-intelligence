import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { readCanonicalState, writeCanonicalStateAtomic } from "./governance-generation";
import { acquireGovernanceWriterLock, StaleCanonicalGenerationError } from "./governance-writer-lock";
import { resolvePaths, ensureMemoryDirs } from "./paths";
import { renderMemoryToDisk } from "./render";
import { governanceManifestSnapshotDirectory } from "./privacy-artifacts";
import type { MemoryPatch } from "./types";

export { StaleCanonicalGenerationError } from "./governance-writer-lock";
export type GovernanceTransactionStage = "validated" | "staged" | "intent_written" | "canonical_published" | "generation_published" | "projections_derived" | "complete";
export interface PrivacyManifestSnapshotCommitment { original: string; working: string; }
export interface GovernanceTransactionManifest { transaction_id: string; stage: GovernanceTransactionStage; expected_generation: number; next_generation: number; created_at: string; updated_at: string; result?: MemoryPatch; privacy_manifest_snapshot?: boolean; privacy_snapshot_commitment?: PrivacyManifestSnapshotCommitment; privacy_projection_target_ids?: string[]; }
export class GovernanceAdmissionChangedError extends Error {
  constructor() { super("governance_admission_changed"); }
}

export interface GovernanceTransactionOptions { beforeIntent?: () => boolean; transactionId: string; expectedGeneration?: number; now: string; faultAfterStage?: GovernanceTransactionStage; snapshotPrivacyManifests?: boolean; privacyPurgeOpIds?: readonly string[]; }
export class GovernanceRecoveryBlockedError extends Error { constructor(message: string) { super(message); this.name = "GovernanceRecoveryBlockedError"; } }

function safeTransactionId(value: string): string { if (!value || basename(value) !== value || value === "." || value === "..") throw new Error("Invalid governance transaction ID"); return value.replace(/[^a-zA-Z0-9_.-]/g, "_"); }
export function transactionDirectory(root: string, transactionId: string): string { return join(resolvePaths(root).governance.transactions, safeTransactionId(transactionId)); }
export function transactionManifestPath(root: string, transactionId: string): string { return join(transactionDirectory(root, transactionId), "intent.json"); }
export function transactionWorkspacePath(root: string, transactionId: string): string { return join(transactionDirectory(root, transactionId), "workspace"); }
export function writeTransactionManifest(root: string, manifest: GovernanceTransactionManifest): void {
  const file = transactionManifestPath(root, manifest.transaction_id); mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`; const fd = openSync(temporary, "wx", 0o600);
  try { writeSync(fd, `${JSON.stringify(manifest, null, 2)}\n`, undefined, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, file);
}
export function readTransactionManifest(root: string, transactionId: string): GovernanceTransactionManifest | null { const file = transactionManifestPath(root, transactionId); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as GovernanceTransactionManifest : null; }
export function listTransactionIds(root: string): string[] { const dir = resolvePaths(root).governance.transactions; return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : []; }
function maybeFault(options: GovernanceTransactionOptions, stage: GovernanceTransactionStage): void { if (options.faultAfterStage === stage) throw new Error(`Injected governance transaction fault after ${stage}`); }

const WORKSPACE_ENTRIES = ["config.json", "schemas", "memory", "rendered", "scratchpad.md", "daily", "inbox", "patches", "runtime", "reports", "sessions", "search"] as const;
const CANONICAL_ENTRIES = ["memory", "inbox"] as const;
const AUXILIARY_ENTRIES = ["patches", "runtime", "reports"] as const;
function walkFiles(root: string, entry: string): string[] { const target = join(root, entry); if (!existsSync(target)) return []; if (!statSync(target).isDirectory()) return [target]; return readdirSync(target, { withFileTypes: true }).flatMap((child) => child.isDirectory() ? walkFiles(root, join(entry, child.name)) : [join(root, entry, child.name)]); }
function fingerprint(root: string, entries: readonly string[]): string { const hash = createHash("sha256"); for (const file of entries.flatMap((entry) => walkFiles(root, entry)).sort()) { hash.update(relative(root, file)); hash.update("\0"); hash.update(readFileSync(file)); hash.update("\0"); } return hash.digest("hex"); }
/**
 * Fail closed on untracked historical artifacts. A missing intent, symlinked
 * transaction folder, or unknown backup must never be silently discarded
 * before a privacy purge snapshots its full historical receipt inventory.
 * Called inside the writer lock and also prior to ordinary recovery.
 */
export function validatePrivacyHistoricalInventory(root: string, activeTransactionId?: string, allowRecoverableIncomplete = false): string[] {
  const directory = resolvePaths(root).governance.transactions;
  if (!existsSync(directory)) return [];
  const ids: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === activeTransactionId) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()
      || !lstatSync(join(directory, entry.name)).isDirectory()) {
      throw new GovernanceRecoveryBlockedError("Unrecognized or symlinked governance transaction artifact prevents privacy purge");
    }
    const dir = join(directory, entry.name);
    let manifestFound = false;
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      const childPath = join(dir, child.name);
      if (child.name === "intent.json") {
        if (!child.isFile() || child.isSymbolicLink() || !lstatSync(childPath).isFile()) {
          throw new GovernanceRecoveryBlockedError("Unsafe historical governance manifest");
        }
        manifestFound = true;
      } else if (child.name === "workspace") {
        if (!child.isDirectory() || child.isSymbolicLink() || !lstatSync(childPath).isDirectory()) {
          throw new GovernanceRecoveryBlockedError("Unsafe historical governance workspace");
        }
      } else if (child.name.startsWith("intent.json.tmp-")) {
        if (!child.isFile() || child.isSymbolicLink() || !lstatSync(childPath).isFile()) {
          throw new GovernanceRecoveryBlockedError("Unsafe historical governance manifest temporary");
        }
      } else {
        throw new GovernanceRecoveryBlockedError("Unrecognized historical governance backup or artifact");
      }
    }
    if (!manifestFound) {
      throw new GovernanceRecoveryBlockedError("Missing historical governance intent manifest");
    }
    const manifest = readTransactionManifest(root, entry.name);
    if (!manifest || manifest.transaction_id !== entry.name
      || !["validated", "staged", "intent_written", "canonical_published",
        "generation_published", "projections_derived", "complete"].includes(manifest.stage)
      || (manifest.stage !== "complete" && !allowRecoverableIncomplete)
      || (manifest.stage === "complete" && !manifest.result)) {
      throw new GovernanceRecoveryBlockedError("Incomplete or invalid governance manifest prevents privacy purge");
    }
    ids.push(entry.name);
  }
  return ids.sort();
}

/**
 * A privacy purge must redact historical completed transaction results,
 * but mutating those receipts before a durable purge intent would be unsafe.
 * Snapshot only completed manifests into the transaction workspace. Keep
 * originals alongside working copies to verify publication/recovery.
 */
function snapshotPrivacyManifests(root: string, workspace: string): void {
  const snapshots = governanceManifestSnapshotDirectory(workspace);
  const originalDir = join(snapshots, "original");
  const workingDir = join(snapshots, "working");
  mkdirSync(originalDir, { recursive: true });
  mkdirSync(workingDir, { recursive: true });
  // The writer created its own transaction directory and workspace before
  // invoking this preflight. That directory has no intent yet; it is NOT a
  // prior transaction and must never be snapshotted as historical evidence.
  const currentTransactionId = basename(dirname(workspace));
  for (const id of validatePrivacyHistoricalInventory(root, currentTransactionId)) {
    const path = transactionManifestPath(root, id);
    if (!existsSync(path)) throw new GovernanceRecoveryBlockedError(`Missing manifest for governance transaction ${id}`);
    const raw = readFileSync(path, "utf8");
    const manifest: GovernanceTransactionManifest = JSON.parse(raw);
    if (manifest.transaction_id !== id || manifest.stage !== "complete" || !manifest.result) {
      throw new GovernanceRecoveryBlockedError(`Incomplete or invalid governance manifest ${id} prevents privacy purge`);
    }
    const name = `${safeTransactionId(id)}.json`;
    writeFileSync(join(originalDir, name), raw, { mode: 0o600 });
    writeFileSync(join(workingDir, name), raw, { mode: 0o600 });
  }
}

// The live SQLite queue has independent reservations and private modes.
// Never snapshot it or publish it back, even from pre-existing recovery workspaces.
function runtimeChildren(dir: string): string[] {
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid runtime directory");
  return readdirSync(dir).filter(name => name !== "semantic-review-v1");
}

function cloneLiveStore(root: string, transactionId: string, privacyManifestSnapshot = false): string {
  ensureMemoryDirs(root);
  const workspace = transactionWorkspacePath(root, transactionId);
  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
  for (const entry of WORKSPACE_ENTRIES) {
    const source = join(root, entry);
    if (entry === "runtime") {
      const target = join(workspace, entry);
      mkdirSync(target, { recursive: true });
      for (const name of runtimeChildren(source)) {
        cpSync(join(source, name), join(target, name), { recursive: true, force: true });
      }
      continue;
    }
    if (existsSync(source)) cpSync(source, join(workspace, entry), { recursive: true, force: true });
  }
  try {
    ensureMemoryDirs(workspace);
    if (privacyManifestSnapshot) snapshotPrivacyManifests(root, workspace);
    return workspace;
  } catch (error) {
    // The transaction has not written durable intent. Do not retain copies
    // of private historical manifests after a failed preflight snapshot.
    rmSync(transactionDirectory(root, transactionId), { recursive: true, force: true });
    throw error;
  }
}

/**
 * Capture a content commitment to BOTH copies of each historical manifest
 * before writing durable purge intent. The filename and exact bytes of each
 * snapshot are hashed. Recovery must not treat valid JSON or a matching file
 * inventory as proof that a historical result was actually redacted.
 *
 * This is a corruption/reversion check for a locally trusted manifest store,
 * not a signature against an attacker who can rewrite the durable intent.
 */
function snapshotCommitment(workspace: string): PrivacyManifestSnapshotCommitment {
  const snapshots = governanceManifestSnapshotDirectory(workspace);
  if (!existsSync(snapshots) || !lstatSync(snapshots).isDirectory()) {
    throw new GovernanceRecoveryBlockedError("Missing privacy governance snapshot root");
  }
  const expectedDirs = ["original", "working"];
  const children = readdirSync(snapshots, { withFileTypes: true });
  if (children.length !== expectedDirs.length || children.some((entry) =>
    !expectedDirs.includes(entry.name) || !entry.isDirectory()
    || entry.isSymbolicLink() || !lstatSync(join(snapshots, entry.name)).isDirectory())) {
    throw new GovernanceRecoveryBlockedError("Invalid privacy governance snapshot directories");
  }
  const digest = (kind: "original" | "working"): { files: string[]; hash: string } => {
    const directory = join(snapshots, kind);
    const entries = readdirSync(directory, { withFileTypes: true });
    const files = entries.map((entry) => {
      const file = join(directory, entry.name);
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")
        || !lstatSync(file).isFile()) {
        throw new GovernanceRecoveryBlockedError("Invalid privacy governance snapshot file");
      }
      return entry.name;
    }).sort();
    const hash = createHash("sha256").update("pi-privacy-snapshot-v1\\0").update(kind).update("\\0");
    for (const name of files) {
      hash.update(name).update("\\0").update(readFileSync(join(directory, name))).update("\\0");
    }
    return { files, hash: hash.digest("hex") };
  };
  const original = digest("original");
  const working = digest("working");
  if (JSON.stringify(original.files) !== JSON.stringify(working.files)) {
    throw new GovernanceRecoveryBlockedError("Missing or mismatched privacy manifest working snapshots");
  }
  return { original: original.hash, working: working.hash };
}

function assertSnapshotCommitment(workspace: string, expected: PrivacyManifestSnapshotCommitment | undefined): void {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected.original)
    || !/^[a-f0-9]{64}$/.test(expected.working)) {
    throw new GovernanceRecoveryBlockedError("Missing or invalid durable privacy snapshot commitment");
  }
  const actual = snapshotCommitment(workspace);
  if (actual.original !== expected.original || actual.working !== expected.working) {
    throw new GovernanceRecoveryBlockedError("Historical privacy snapshot bytes differ from durable purge intent");
  }
}

/**
 * Publish redactions before canonical data, so replaying an old completed
 * receipt cannot leak private content after canonical purge publication.
 * Recovery is idempotent if a crash happened after a subset was redacted.
 */
function publishPrivacyManifestRedactions(root: string, workspace: string, expectedCommitment?: PrivacyManifestSnapshotCommitment): void {
  const snapshots = governanceManifestSnapshotDirectory(workspace);
  const originals = join(snapshots, "original");
  const working = join(snapshots, "working");
  if (!existsSync(snapshots) && !expectedCommitment) return;
  // Validate committed exact bytes BEFORE comparing any working snapshot to
  // its original or rewriting a single live historical result.
  assertSnapshotCommitment(workspace, expectedCommitment);
  if (!lstatSync(snapshots).isDirectory()
    || !existsSync(originals) || !existsSync(working)
    || !lstatSync(originals).isDirectory() || !lstatSync(working).isDirectory()) {
    throw new GovernanceRecoveryBlockedError("Incomplete or unsafe privacy manifest snapshot inventory");
  }
  const snapshotEntries = readdirSync(snapshots, { withFileTypes: true });
  if (snapshotEntries.length !== 2 || snapshotEntries.some((entry) =>
    !["original", "working"].includes(entry.name)
    || !entry.isDirectory() || entry.isSymbolicLink())) {
    throw new GovernanceRecoveryBlockedError("Unrecognized privacy manifest snapshot artifact");
  }
  const readSnapshotNames = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).map((entry) => {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")
        || !lstatSync(join(directory, entry.name)).isFile()) {
        throw new GovernanceRecoveryBlockedError("Unsafe privacy manifest snapshot artifact");
      }
      return entry.name;
    }).sort();
  const originalNames = readSnapshotNames(originals);
  const workingNames = readSnapshotNames(working);
  if (JSON.stringify(originalNames) !== JSON.stringify(workingNames)) {
    throw new GovernanceRecoveryBlockedError("Missing or mismatched privacy manifest working snapshots");
  }
  // Recheck the historical directory inventory before publishing any old
  // receipt. No unexpected backup, symlinked transaction or missing intent
  // may be silently bypassed after durable intent.
  const currentTransactionId = basename(dirname(workspace));
  const historicalIds = validatePrivacyHistoricalInventory(root, currentTransactionId);
  if (JSON.stringify(historicalIds.map((id) => `${id}.json`)) !== JSON.stringify(originalNames)) {
    throw new GovernanceRecoveryBlockedError("Privacy snapshot does not cover every historical transaction");
  }
  const changes: GovernanceTransactionManifest[] = [];
  // Validate ALL historical manifest snapshots and current live state before
  // rewriting any of them. On recovery, already-published redactions are
  // allowed, but divergent historical receipts stop the purge.
  for (const entry of readdirSync(working, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      throw new GovernanceRecoveryBlockedError("Invalid governance manifest redaction snapshot");
    }
    const id = entry.name.slice(0, -5);
    const original = readFileSync(join(originals, entry.name), "utf8");
    const redacted = readFileSync(join(working, entry.name), "utf8");
    if (original === redacted) continue;
    const manifest = JSON.parse(redacted) as GovernanceTransactionManifest;
    if (manifest.transaction_id !== id || manifest.stage !== "complete" || !manifest.result) {
      throw new GovernanceRecoveryBlockedError(`Invalid redacted governance manifest ${id}`);
    }
    const live = readFileSync(transactionManifestPath(root, id), "utf8");
    if (live === redacted) continue; // already published before interrupted recovery
    if (live !== original) {
      throw new GovernanceRecoveryBlockedError(`Governance manifest ${id} changed during privacy purge`);
    }
    changes.push(manifest);
  }
  for (const manifest of changes) writeTransactionManifest(root, manifest);

  // A completed transaction no longer needs its workspace or orphaned
  // manifest temp writes. Those leftovers can retain the pre-purge content
  // even after intent.json itself has been redacted. Purge them only after
  // durable privacy intent, while the exclusive governance writer lock is
  // held; interruption is recoverable by rerunning this publication step.
  for (const entry of readdirSync(working, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      throw new GovernanceRecoveryBlockedError("Invalid governance cleanup snapshot");
    }
    const id = entry.name.slice(0, -5);
    const historical = readTransactionManifest(root, id);
    if (historical?.stage !== "complete") {
      throw new GovernanceRecoveryBlockedError(`Incomplete historical transaction ${id} during privacy cleanup`);
    }
    const directory = transactionDirectory(root, id);
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      if (child.name === "workspace") {
        const leftover = join(directory, child.name);
        if (!lstatSync(leftover).isDirectory()) {
          throw new GovernanceRecoveryBlockedError(`Unexpected historical workspace type for ${id}`);
        }
        rmSync(leftover, { recursive: true, force: true });
      } else if (child.name.startsWith("intent.json.tmp-")) {
        const temporary = join(directory, child.name);
        if (!lstatSync(temporary).isFile()) {
          throw new GovernanceRecoveryBlockedError(`Unexpected historical manifest temporary type for ${id}`);
        }
        unlinkSync(temporary);
      }
    }
  }
}
function publishEntry(root: string, workspace: string, entry: string): void { const source = join(workspace, entry); if (!existsSync(source)) return; const destination = join(root, entry); const staged = `${destination}.tx-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`; rmSync(staged, { recursive: true, force: true }); cpSync(source, staged, { recursive: true, force: true }); rmSync(destination, { recursive: true, force: true }); renameSync(staged, destination); }
function publishEntries(root: string, workspace: string, entries: readonly string[]): void {
  for (const entry of entries) {
    if (entry !== "runtime") {
      publishEntry(root, workspace, entry);
      continue;
    }
    const source = join(workspace, entry);
    if (!existsSync(source)) continue;
    const destination = join(root, entry);
    mkdirSync(destination, { recursive: true });
    const staged = new Set(runtimeChildren(source));
    const previous = runtimeChildren(destination);
    for (const name of staged) publishEntry(destination, source, name);
    for (const name of previous) {
      if (!staged.has(name)) rmSync(join(destination, name), { recursive: true, force: true });
    }
  }
}
export function publishTransactionWorkspace(root: string, transactionId: string, expectedCommitment?: PrivacyManifestSnapshotCommitment): void { const workspace = transactionWorkspacePath(root, transactionId); if (!existsSync(workspace)) throw new GovernanceRecoveryBlockedError(`Missing transaction workspace for ${transactionId}`); publishPrivacyManifestRedactions(root, workspace, expectedCommitment); publishEntries(root, workspace, [...CANONICAL_ENTRIES, ...AUXILIARY_ENTRIES]); }

/**
 * Preserve every successful governed selection as its own immutable receipt.
 * patches/<patch_id>.json remains the legacy latest-view path, but must not
 * be treated as an exhaustive history when multiple subsets are applied.
 *
 * The result is already privacy-redacted by applyPatchDirect. This snapshot
 * lives in the transaction workspace and is published atomically with the
 * canonical change. Never write an attempt snapshot for a no-change result.
 */
function writeImmutableAttemptReceipt(workspace: string, transactionId: string, result: MemoryPatch): void {
  const directory = join(workspace, "patches", "receipts");
  mkdirSync(directory, { recursive: true });
  const filename = join(directory, `${safeTransactionId(transactionId)}.json`);
  const contents = `${JSON.stringify(result, null, 2)}\n`;
  if (existsSync(filename)) {
    if (readFileSync(filename, "utf8") !== contents) {
      throw new GovernanceRecoveryBlockedError(`Conflicting governed attempt receipt for ${transactionId}`);
    }
    return;
  }
  const fd = openSync(filename, "wx", 0o600);
  try {
    writeSync(fd, contents, undefined, "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** Caller must hold the governance writer lock. */
export function completeInterruptedTransaction(root: string, manifest: GovernanceTransactionManifest, now: string): MemoryPatch {
  if (!manifest.result) throw new GovernanceRecoveryBlockedError(`Transaction ${manifest.transaction_id} has no persisted result`);
  if (manifest.stage === "complete") return manifest.result;
  const state = readCanonicalState(root);
  if (state.generation > manifest.next_generation) throw new GovernanceRecoveryBlockedError(`Canonical generation ${state.generation} is ahead of incomplete transaction ${manifest.transaction_id}`);
  if (state.generation !== manifest.expected_generation && state.generation !== manifest.next_generation) throw new GovernanceRecoveryBlockedError(`Canonical generation ${state.generation} does not match transaction ${manifest.transaction_id}`);
  if (manifest.privacy_manifest_snapshot === true) assertSnapshotCommitment(transactionWorkspacePath(root, manifest.transaction_id), manifest.privacy_snapshot_commitment);
  let current = manifest;
  if (state.generation === manifest.expected_generation) {
    publishTransactionWorkspace(root, manifest.transaction_id, manifest.privacy_snapshot_commitment); current = { ...current, stage: "canonical_published", updated_at: now }; writeTransactionManifest(root, current);
    writeCanonicalStateAtomic(root, { generation: manifest.next_generation, last_transaction_id: manifest.transaction_id, updated_at: now }); current = { ...current, stage: "generation_published", updated_at: now }; writeTransactionManifest(root, current);
  }
  // New manifests bind cleanup to applied purge targets. Historical in-flight
  // privacy manifests lack this optional field, but redacted receipts retain
  // target IDs; renderer independently requires genuine redacted tombstones.
  const projectionTargets = manifest.privacy_projection_target_ids
    ?? (manifest.privacy_manifest_snapshot === true
      ? manifest.result.ops.flatMap(op => manifest.result!.applied_ops.includes(op.op_id) && op.target_id ? [op.target_id] : [])
      : []);
  renderMemoryToDisk(root, manifest.next_generation, projectionTargets); current = { ...current, stage: "projections_derived", updated_at: now }; writeTransactionManifest(root, current);
  current = { ...current, stage: "complete", updated_at: now }; writeTransactionManifest(root, current); rmSync(transactionWorkspacePath(root, manifest.transaction_id), { recursive: true, force: true }); return manifest.result;
}

export function runGovernanceTransaction(root: string, options: GovernanceTransactionOptions, mutateWorkspace: (workspaceRoot: string) => MemoryPatch): MemoryPatch {
  ensureMemoryDirs(root); const transactionId = safeTransactionId(options.transactionId);
  const lock = acquireGovernanceWriterLock(root, { transactionId, expectedGeneration: options.expectedGeneration, now: options.now });
  try {
    const existing = readTransactionManifest(root, transactionId);
    if (existing?.stage === "complete" && existing.result) return existing.result;
    if (existing) return completeInterruptedTransaction(root, existing, options.now);
    const state = readCanonicalState(root);
    if (state.generation !== lock.observedGeneration) throw new StaleCanonicalGenerationError(lock.observedGeneration, state.generation);
    const next = state.generation + 1;
    let manifest: GovernanceTransactionManifest = { transaction_id: transactionId, stage: "validated", expected_generation: state.generation, next_generation: next, created_at: options.now, updated_at: options.now };
    maybeFault(options, "validated"); const workspace = cloneLiveStore(root, transactionId, options.snapshotPrivacyManifests === true); let durableIntent = false;
    try {
      const beforeCanonical = fingerprint(root, CANONICAL_ENTRIES); const result = mutateWorkspace(workspace); const canonicalChanged = beforeCanonical !== fingerprint(workspace, CANONICAL_ENTRIES);
      // Even an already-redacted target can require historical receipt cleanup.
      // A successful explicit purge must publish its privacy snapshots via
      // durable intent, not the auxiliary-only no-canonical-change shortcut.
      const privacyApplied = options.snapshotPrivacyManifests === true
        && options.privacyPurgeOpIds?.some(id => result.applied_ops.includes(id));
      if (!canonicalChanged && !privacyApplied) { publishEntries(root, workspace, AUXILIARY_ENTRIES); rmSync(transactionDirectory(root, transactionId), { recursive: true, force: true }); return result; }
      writeImmutableAttemptReceipt(workspace, transactionId, result);
      const privacyCommitment = options.snapshotPrivacyManifests ? snapshotCommitment(workspace) : undefined;
      // The persisted privacy receipt redacts operation payloads, but keeps
      // op_id/target_id. Intersect with the original selected purge op IDs
      // and applied IDs, not all requested or all historically purged records.
      const projectionTargets = [...new Set(result.ops.flatMap(op =>
        options.privacyPurgeOpIds?.includes(op.op_id) && result.applied_ops.includes(op.op_id) && op.target_id
          ? [op.target_id] : []))];
      manifest = { ...manifest, stage: "staged", updated_at: options.now, result,
        ...(options.snapshotPrivacyManifests ? { privacy_projection_target_ids: projectionTargets } : {}) }; maybeFault(options, "staged");
      // Last synchronous veto under the writer lock. Recovery must honor durable intent.
      if (options.beforeIntent !== undefined) {
        let admitted = false;
        try { admitted = options.beforeIntent() === true; } catch { /* unavailable approval */ }
        if (!admitted) throw new GovernanceAdmissionChangedError();
      }
      manifest = { ...manifest, stage: "intent_written", updated_at: options.now, privacy_manifest_snapshot: options.snapshotPrivacyManifests === true, privacy_snapshot_commitment: privacyCommitment }; writeTransactionManifest(root, manifest); durableIntent = true; maybeFault(options, "intent_written");
      publishTransactionWorkspace(root, transactionId, privacyCommitment); manifest = { ...manifest, stage: "canonical_published", updated_at: options.now }; writeTransactionManifest(root, manifest); maybeFault(options, "canonical_published");
      writeCanonicalStateAtomic(root, { generation: next, last_transaction_id: transactionId, updated_at: options.now }); manifest = { ...manifest, stage: "generation_published", updated_at: options.now }; writeTransactionManifest(root, manifest); maybeFault(options, "generation_published");
      renderMemoryToDisk(root, next, projectionTargets); manifest = { ...manifest, stage: "projections_derived", updated_at: options.now }; writeTransactionManifest(root, manifest); maybeFault(options, "projections_derived");
      manifest = { ...manifest, stage: "complete", updated_at: options.now, result }; writeTransactionManifest(root, manifest); rmSync(workspace, { recursive: true, force: true }); maybeFault(options, "complete"); return result;
    } catch (error) { if (!durableIntent) rmSync(transactionDirectory(root, transactionId), { recursive: true, force: true }); throw error; }
  } finally { lock.release(); }
}
