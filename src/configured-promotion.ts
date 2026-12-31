import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { commandExchange } from "./semantic-promotion-command";
import { configuredBinding, type SyntheticTransport } from "./semantic-promotion-transport";
import { factStoreIdentity } from "./semantic-fact-store";
import { bindSyntheticSessionPolicy, promotionPreflight } from "./semantic-review-queue";

const keys = [
  "PROMOTION_COMMAND", "PROMOTION_APPROVED", "PROMOTION_POLICY", "PROMOTION_BIN",
  "PROMOTION_ARGS", "PROMOTION_BIN_SHA256", "TYPED_PROJECT_ID", "TYPED_ROOT",
  "PI_PROVIDER", "PI_MODEL", "PI_API_KEY", "TYPED_DESTINATION", "TYPED_RETENTION",
  "DATA_TRANSMISSION_APPROVED", "TYPED_REVIEW_APPROVED", "CANONICAL_CONTEXT_APPROVED"
] as const;
const snapshot = () => keys.map(k => process.env["PI_R4_" + k] ?? "");
const hash = (value:string | Buffer) => createHash("sha256").update(value).digest("hex");

// Only the explicit operator-selected command participates. Never discover a
// default provider, reuse benchmark credentials or use the offline fixture flag.
export function configuredPromotion(root:string, projectId:string): SyntheticTransport | undefined {
  try {
    const values = snapshot();
    const [mode, approval, raw, bin, argv, pin, project, approvedRoot,
      provider, model, key, destination, retention, transmit, review, canonical] = values;
    if (mode !== "enabled" || approval !== "yes" || transmit !== "yes" ||
        !projectId || project !== projectId || realpathSync(root) !== approvedRoot ||
        !isAbsolute(bin) || !/^[a-f0-9]{64}$/.test(pin) ||
        ![provider,model,key,destination,retention].every(v => v.trim()) ||
        raw.length > 8192 || argv.length > 10000) return;
    const {lane, cap} = JSON.parse(raw);
    if ((lane !== "fact" && lane !== "instruction") || (lane === "fact" && review !== "yes")) return;
    const args:unknown = JSON.parse(argv);
    if (!Array.isArray(args) || args.length > 8 ||
        args.some(v => typeof v !== "string" || v.length > 1024 || v.includes("\0"))) return;
    const store = factStoreIdentity(root);
    if (!store) return;
    const target = {provider,model,destination,retention};
    const binding = hash(JSON.stringify([store, projectId, lane, target, bin, pin, args]));
    const signature = hash(JSON.stringify(values));
    const binaryMatches = () => {
      const info = statSync(bin);
      return info.isFile() && info.size <= 256 * 1024 * 1024 && realpathSync(bin) === bin &&
        hash(readFileSync(bin)) === pin;
    };
    if (!binaryMatches()) return;
    let closed = false;
    const worker = {
      root, projectId, lane, maxAssessments:cap, [configuredBinding]:binding,
      approved: ():boolean => {
        if (closed) return false;
        try {
          if (hash(JSON.stringify(snapshot())) === signature && realpathSync(root) === approvedRoot &&
              factStoreIdentity(root) === store && policy()) return true;
        } catch { /* unavailable approval */ }
        closed = true;
        return false;
      }
    };
    // Review exhaustion may coexist with an already staged promotion.
    // Each side still enforces its own persistent cap at reservation time.
    const preflight = promotionPreflight(root,projectId);
    if (preflight.reason !== "configuration_matches" && preflight.reason !== "budget_exhausted") return;
    const policy = bindSyntheticSessionPolicy(worker);
    if (!worker.approved()) return;
    const exchange = commandExchange(bin, args, stage => {
      if (!binaryMatches() || !worker.approved() || (stage === "canonical" && canonical !== "yes")) {
        closed = true;
        throw Error("promotion_command_changed");
      }
      return { PI_R4_PROMOTION_STAGE:stage, PI_R4_PI_PROVIDER:provider, PI_R4_PI_MODEL:model,
        PI_R4_PI_API_KEY:key, PI_R4_TYPED_DESTINATION:destination, PI_R4_TYPED_RETENTION:retention };
    });
    return {worker, target, timeoutMs:20000, exchange, approveCanonicalContext:()=>canonical === "yes"};
  } catch { return; }
}
