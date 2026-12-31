import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { SyntheticTransport } from "./semantic-promotion-transport";

export type OfflineCommand = Omit<SyntheticTransport, "exchange"> & {
  executable: string;
  args: readonly string[];
  offlineFixtureOnly: true;
};

// Trusted synthetic host only. Network isolation is the verifier's responsibility.
// transportHost owns the deadline, consent gates, accounting and response decoding.
export function offlineCommandTransport(input: OfflineCommand): SyntheticTransport {
  const { executable, timeoutMs, approveCanonicalContext } = input;
  if (input.offlineFixtureOnly !== true || input.worker.experimentalSyntheticOnly !== true ||
      !isAbsolute(executable) || !Array.isArray(input.args) || input.args.length > 8 ||
      input.args.some(arg => typeof arg !== "string" || arg.length > 1024) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 20000)
    throw Error("invalid_offline_command");
  const args = [...input.args];
  const target = Object.freeze({...input.target});
  const worker = Object.freeze({...input.worker});
  return { worker, target, timeoutMs, approveCanonicalContext,
    exchange: commandExchange(executable, args, stage => ({PI_R4_OFFLINE_STAGE: stage}))
  };
}

export function commandExchange(executable: string, args: readonly string[],
  environment: (stage:string) => Record<string,string>): SyntheticTransport["exchange"] {
  return async (stage, json, signal) => {
      if (signal.aborted || Buffer.byteLength(json) > (stage === "canonical" ? 48000 : 36000))
        throw Error("offline_command_unavailable");
      const dir = mkdtempSync(join(tmpdir(), "pi-promotion-"));
      try {
        const HOME = join(dir, "home"), TMPDIR = join(dir, "tmp");
        mkdirSync(HOME, {mode: 0o700});
        mkdirSync(TMPDIR, {mode: 0o700});
        return await new Promise<string>((resolve, reject) => {
          const child = spawn(executable, [...args], {
            cwd: dir, shell: false, stdio: ["pipe", "pipe", "ignore"],
            env: { PATH: "/usr/bin:/bin", HOME, TMPDIR, ...environment(stage) }
          });
          let failed = false, bytes = 0;
          const chunks: Buffer[] = [];
          const stop = () => {
            if (failed) return;
            failed = true;
            try { child.kill("SIGKILL"); } catch { /* await close */ }
          };
          child.on("error", () => { failed = true; });
          child.stdin!.on("error", stop);
          child.stdout!.on("error", stop);
          child.stdout!.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 16000) stop();
            else if (!failed) chunks.push(chunk);
          });
          child.once("close", code => {
            signal.removeEventListener("abort", stop);
            if (failed || signal.aborted || code !== 0) reject(Error("offline_command_failed"));
            else {
              try { resolve(new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(Buffer.concat(chunks))); }
              catch { reject(Error("offline_command_invalid_encoding")); }
            }
          });
          signal.addEventListener("abort", stop, {once:true});
          if (signal.aborted) stop();
          else try { child.stdin!.end(json); } catch { stop(); }
        });
      } finally {
        rmSync(dir, {recursive:true, force:true});
      }
  };
}
