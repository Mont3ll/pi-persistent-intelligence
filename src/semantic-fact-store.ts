import { realpathSync, statSync } from "node:fs";

export function factStoreIdentity(root: string): string | undefined {
  try {
    const path = realpathSync(root);
    const info = statSync(path, { bigint: true });
    if (info.isDirectory()) return JSON.stringify([path, String(info.dev), String(info.ino)]);
  } catch { return undefined; }
}
