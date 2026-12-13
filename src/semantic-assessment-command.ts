import { spawn } from "node:child_process";
import type { SemanticAdapter, SemanticRequest } from "./semantic-assessment";

const MAX_STDOUT_BYTES = 64 * 1024;

/**
 * Optional operator-selected local adapter. This is NOT an OS sandbox:
 * the executable retains ambient filesystem/network privileges.
 * Production capture may invoke this only through explicit model/provider,
 * credential and data-transmission opt-in with guarded semantic mode enabled.
 * This module does not itself authorize canonical writes.
 */
export function commandJsonAdapter<Request>(
  executable: string,
  args: readonly string[] = [],
  timeoutMs = 20_000,
  environment?: Readonly<Record<string, string>>,
  workingDirectory?: string,
): { assess(req: Request): Promise<unknown> } {
  if (!executable || !Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000
    || args.some(arg => typeof arg !== "string")) {
    throw new Error("invalid_semantic_command_configuration");
  }
  // Snapshot explicit environments; existing callers retain their inherited
  // environment behavior. No credential values are emitted in diagnostics.
  const childEnvironment = environment === undefined ? undefined : { ...environment };
  return {
    assess(req: Request): Promise<unknown> {
      return new Promise((resolve, reject) => {
        let done = false;
        let bytes = 0;
        const chunks: Buffer[] = [];
        const child = spawn(executable, [...args], {
          shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
          ...(childEnvironment === undefined ? {} : { env: childEnvironment }),
          ...(workingDirectory === undefined ? {} : { cwd: workingDirectory }),
        });
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const finish = (error?: string, value?: unknown): void => {
          if (done) return;
          done = true;
          if (deadline) clearTimeout(deadline);
          if (error) reject(new Error(error));
          else resolve(value);
        };
        // A hard SIGKILL plus immediate promise rejection: child-process
        // timeout normally starts with SIGTERM, which a model can ignore.
        deadline = setTimeout(() => {
          child.kill("SIGKILL");
          finish("semantic_assessor_deadline_exceeded");
        }, timeoutMs);
        child.on("error", () => finish("semantic_assessor_failed"));
        child.stdout.on("data", (chunk: Buffer) => {
          if (done) return;
          bytes += chunk.length;
          if (bytes > MAX_STDOUT_BYTES) {
            child.kill("SIGKILL");
            finish("semantic_assessor_output_limit");
          } else chunks.push(chunk);
        });
        child.on("close", code => {
          if (done) return;
          if (code !== 0) { finish("semantic_assessor_failed"); return; }
          try { finish(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
          catch { finish("semantic_assessor_invalid_json"); }
        });
        child.stdin.on("error", () => { /* model may terminate before reading */ });
        try { child.stdin.end(JSON.stringify(req)); }
        catch {
          child.kill("SIGKILL");
          finish("semantic_assessor_invalid_request");
        }
      });
    },
  };
}

/** Preserve the existing proposition adapter API and behavior. */
export function commandSemanticAdapter(executable:string,args:readonly string[] = [],timeoutMs=20_000,
  environment?:Readonly<Record<string,string>>,workingDirectory?:string):SemanticAdapter {
  return commandJsonAdapter<SemanticRequest>(executable,args,timeoutMs,environment,workingDirectory);
}
