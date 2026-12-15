import { writeFileSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readCanonicalGeneration, markProjectionGeneration } from "./governance-generation";
import { ensureMemoryDirs } from "./paths";
import { loadAllRecords, slugifyProject } from "./store";
import type { MemoryRecord } from "./types";
import { hasSemanticFactRecordLineage } from "./semantic-source-binding";

function renderRecord(record: MemoryRecord): string {
  const tags = record.tags.map((tag) => `#${tag}`).join(" ");
  const evidence = record.evidence.map((item) => `- ${item.ref} — ${item.note}`).join("\n");
  const supersession = [
    record.supersedes.length ? `**Supersedes**: ${record.supersedes.join(", ")}` : "",
    record.superseded_by.length ? `**Superseded by**: ${record.superseded_by.join(", ")}` : "",
    record.vault_ref ? `**Vault ref**: ${record.vault_ref}` : "",
  ].filter(Boolean).join("\n");

  return [
    `### ${record.id}`,
    "",
    `**Status**: ${record.status}`,
    ...(hasSemanticFactRecordLineage(record) ? ["**Kind**: Fact (context only; not directive policy)"] : []),
    `**Confidence**: ${record.confidence.toFixed(2)}`,
    `**Stability**: ${record.stability}`,
    `**Tags**: ${tags}`,
    `**Scope**: ${record.scope.type}${record.scope.project ? `:${record.scope.project}` : ""}`,
    `**Next review**: ${record.review.next_review}`,
    "",
    record.statement,
    "",
    "**Evidence**",
    evidence,
    "",
    "**Change condition**",
    record.review.change_condition,
    supersession ? `\n${supersession}` : "",
  ].filter((part) => part !== "").join("\n");
}

function renderRecordGroup(records: MemoryRecord[], emptyMessage: string): string {
  return records.length ? records.map(renderRecord).join("\n\n") : emptyMessage;
}

export function renderMemoryMarkdown(records: MemoryRecord[], generation?: number): string {
  const current = records.filter((record) => record.status === "active");
  const contested = records.filter((record) => record.status === "contested");
  const history = records.filter((record) =>
    record.status !== "active"
    && record.status !== "contested"
    && record.status !== "deleted"
  );
  const currentL1 = current.filter((record) => record.layer === "L1");
  const currentL2 = current.filter((record) => record.layer === "L2");

  const sections = [
    "# Long-Term Memory",
    "",
    "> Generated from canonical JSONL. Do not edit directly.",
    ...(generation === undefined ? [] : ["", `> Canonical generation: ${generation}`]),
    "",
    "## L1 — Identity",
    "",
    renderRecordGroup(currentL1, "_No L1 records._"),
    "",
    "## L2 — Playbooks",
    "",
    renderRecordGroup(currentL2.filter(record => !hasSemanticFactRecordLineage(record)), "_No L2 records._"),
    ...(currentL2.some(hasSemanticFactRecordLineage) ? [
      "", "## L2 — Factual context", "",
      "> User-attributed beliefs; not directive policy.", "",
      renderRecordGroup(currentL2.filter(hasSemanticFactRecordLineage), "_No factual records._"),
    ] : []),
    "",
    "## Contested — Review Required",
    "",
    "> Contested memory is not current truth and must be reviewed before use.",
    "",
    renderRecordGroup(contested, "_No contested records._"),
    "",
    "## History",
    "",
    "> Deprecated, superseded, and promoted memory is retained here for audit and temporal context. Deleted records remain only in canonical/tombstone audit state and are not projected here.",
    "",
    renderRecordGroup(history, "_No historical records._"),
    "",
  ];
  return sections.join("\n");
}

export function renderMemoryToDisk(root: string, generation = readCanonicalGeneration(root)): string {
  const paths = ensureMemoryDirs(root);
  const records = loadAllRecords(root);
  const markdown = renderMemoryMarkdown(records, generation);
  writeFileSync(paths.rendered.memory, markdown, "utf-8");

  const byProject = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    if (record.scope.type !== "project" || !record.scope.project) continue;
    const existing = byProject.get(record.scope.project) ?? [];
    existing.push(record);
    byProject.set(record.scope.project, existing);
  }
  // Project projections are generated files. Remove stale generated views
  // when their last record leaves the project (e.g. privacy purge clears scope).
  // Never remove unrelated files or follow symlinks in this directory.
  const expected = new Set([...byProject.keys()].map(project => `${slugifyProject(project)}.md`));
  for (const entry of readdirSync(paths.rendered.projects, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || expected.has(entry.name)) continue;
    const file = join(paths.rendered.projects, entry.name);
    if (readFileSync(file, "utf8").startsWith("# Long-Term Memory\n\n> Generated from canonical JSONL. Do not edit directly.")) unlinkSync(file);
  }
  for (const [project, projectRecords] of byProject) {
    writeFileSync(join(paths.rendered.projects, `${slugifyProject(project)}.md`), renderMemoryMarkdown(projectRecords, generation), "utf-8");
  }
  markProjectionGeneration(root, "rendered", generation);
  return markdown;
}
