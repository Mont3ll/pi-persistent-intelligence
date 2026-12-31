import { test, expect } from "bun:test";
import { cpSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factStoreIdentity } from "../../src/semantic-fact-store";

test("fact store identity follows aliases but distinguishes copies and replacement directories", () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-fact-store-"));
  try {
    const root = join(tmp, "store"), alias = join(tmp, "alias"), copy = join(tmp, "copy");
    mkdirSync(root);
    writeFileSync(join(root, "marker"), "same");
    const original = factStoreIdentity(root);
    expect(original).toBeDefined();
    symlinkSync(root, alias, "dir");
    expect(factStoreIdentity(alias)).toBe(original);
    cpSync(root, copy, { recursive: true });
    expect(factStoreIdentity(copy)).not.toBe(original);
    renameSync(root, join(tmp, "saved"));
    expect(factStoreIdentity(root)).toBeUndefined();
    renameSync(copy, root);
    expect(factStoreIdentity(root)).not.toBe(original);
    expect(factStoreIdentity(join(root, "marker"))).toBeUndefined();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
