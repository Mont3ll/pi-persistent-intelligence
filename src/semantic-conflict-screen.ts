import { normalizedPreferenceKey } from "./capture-recurrence";
import type { CaptureCandidate, MemoryRecord } from "./types";

/** A deliberately conservative lexical *review trigger*, never a semantic
 * equivalence/contradiction assertion. Reuses the existing normalization
 * only for a negative gate; negation removal must never grant authority.
 * General paraphrase, domain and exception intelligence remain separate. */
const NON_TOPIC = new Set(["the", "and", "for", "this", "that", "with", "from",
  "all", "across", "project", "projects", "repository", "repositories", "repo",
  "global", "every", "our", "your", "should", "must", "going", "forward"]);
function terms(text: string): Set<string> {
  return new Set(normalizedPreferenceKey(text, "project_convention").split(":")[1]!
    .split(" ").filter(t => t.length >= 3 && !NON_TOPIC.has(t)));
}
export function hasSemanticOverlapHold(candidate: CaptureCandidate, records: readonly MemoryRecord[]): boolean {
  const target = candidate.scope_targets?.length === 1 ? candidate.scope_targets[0] : undefined;
  if (target?.type !== "project" || !target.project) return false;
  const a = terms(candidate.text);
  if (a.size < 3) return false;
  return records.some(record => {
    if (record.status !== "active"
      || (record.profile_id && record.profile_id !== (candidate.profile_id ?? "legacy-default"))
      || (record.resource_id && record.resource_id !== (candidate.resource_id ?? "curation"))
      || !(record.scope.type === "global"
        || (record.scope.type === "project" && record.scope.project === target.project))) return false;
    const b = terms(record.statement);
    const intersection = [...a].filter(term => b.has(term)).length;
    return intersection >= 3 && intersection / Math.min(a.size, b.size) >= 0.8
      && intersection / Math.max(a.size, b.size) >= 0.5;
  });
}
