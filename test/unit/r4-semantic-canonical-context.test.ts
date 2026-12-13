import { describe, expect, test } from "bun:test";
import { validateCanonicalRelations, type CanonicalContextRequest } from "../../src/semantic-canonical-context";
const req: CanonicalContextRequest = Object.freeze({
  version: 1, contextHash: "a".repeat(64), candidate: "Prefer reversible changes.",
  rules: Object.freeze([{ ref: "r1", statement: "Preserve rollback.", scope: "global" as const, layer: "L2" as const,
    appliesWhen: [], doesNotApplyWhen: [], exceptions: [] },
    { ref: "r2", statement: "Use readable headings.", scope: "domain" as const, layer: "L2" as const,
      appliesWhen: [], doesNotApplyWhen: [], exceptions: [] }]), instructions: "Classify all rows.",
});
const result = (relations: unknown, hash = req.contextHash) => JSON.stringify({ version: 1, contextHash: hash, relations });
describe("R4 canonical context strict relation contract", () => {
  test("complete finite response accepts detached labels in any order", () => {
    const value = validateCanonicalRelations(req, result([{ ref: "r2", relation: "unrelated" }, { ref: "r1", relation: "qualifies" }]));
    expect(value).toEqual([{ ref: "r2", relation: "unrelated" }, { ref: "r1", relation: "qualifies" }]);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value?.[0])).toBe(true);
  });
  test("missing, duplicate, extra, unknown and stale comparisons fail closed", () => {
    for (const rows of [
      [{ ref: "r1", relation: "unrelated" }],
      [{ ref: "r1", relation: "unrelated" }, { ref: "r1", relation: "unrelated" }],
      [{ ref: "r1", relation: "unrelated" }, { ref: "r3", relation: "unrelated" }],
      [{ ref: "r1", relation: "unrelated" }, { ref: "r2", relation: "allow" }],
      [{ ref: "r1", relation: "unrelated", operation: "add" }, { ref: "r2", relation: "unrelated" }],
    ]) expect(validateCanonicalRelations(req, result(rows))).toBeNull();
    expect(validateCanonicalRelations(req, result([], "b".repeat(64)))).toBeNull();
  });
  test("rejects object/accessor responses without evaluating properties, prose and oversized data", () => {
    let read = 0;
    expect(validateCanonicalRelations(req, { get version() { read++; return 1; } })).toBeNull();
    expect(read).toBe(0);
    expect(validateCanonicalRelations(req, "raw error sentinel")).toBeNull();
    expect(validateCanonicalRelations(req, " ".repeat(16001))).toBeNull();
  });
});
