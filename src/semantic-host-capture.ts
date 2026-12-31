import { observedReviewCommand } from "./semantic-review-command";
import type { SemanticAdapter } from "./semantic-assessment";
import { commandSemanticAdapter } from "./semantic-assessment-command";
import { isAbsolute,join } from "node:path";
import { realpathSync,mkdtempSync,mkdirSync,rmSync } from "node:fs";
import {tmpdir} from "node:os";
import { createHash } from "node:crypto";

interface PersistedUserEntry {
  type: string;
  id?: unknown;
  message?: { role?: unknown; content?: unknown; timestamp?: unknown; customType?: unknown };
}
export interface SemanticSessionManager {
  getSessionId?: () => unknown;
  getEntries?: () => readonly PersistedUserEntry[];
}

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b): b is { type: "text"; text: string } =>
    b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map(b => b.text).join("\n");
}

/**
 * Never fabricate the authoritative Pi v3 message-entry ID from runtime
 * timestamps, array positions or user text. Only an existing persistent
 * SessionManager entry can serve as a semantic auto source identity.
 * A duplicated text without a unique event match holds for later review.
 */
export function resolvePersistedSemanticUserTurn(
  manager: SemanticSessionManager | undefined,
  runtimeMessage: { id?: unknown; messageId?: unknown; timestamp?: unknown; content?: unknown },
): { turnId: string; text: string } | null {
  if (!manager?.getEntries) return null;
  const target = userText(runtimeMessage.content);
  if (!target.trim()) return null;
  let entries: readonly PersistedUserEntry[];
  try { entries = manager.getEntries(); }
  catch { return null; }
  if (!Array.isArray(entries)) return null;
  const matches = entries.filter(entry =>
    entry.type === "message" && typeof entry.id === "string"
    && entry.message?.role === "user" && !entry.message.customType
    && userText(entry.message.content) === target);
  const runtimeId = runtimeMessage.id ?? runtimeMessage.messageId;
  const byId = matches.filter(entry => entry.id === runtimeId);
  if (typeof runtimeId === "string" && byId.length === 1)
    return { turnId: byId[0]!.id as string, text: userText(byId[0]!.message?.content) };
  const byTime = matches.filter(entry =>
    typeof runtimeMessage.timestamp === "number"
    && entry.message?.timestamp === runtimeMessage.timestamp);
  if (byTime.length === 1)
    return { turnId: byTime[0]!.id as string, text: userText(byTime[0]!.message?.content) };
  return matches.length === 1
    ? { turnId: matches[0]!.id as string, text: userText(matches[0]!.message?.content) }
    : null;
}

/**
 * Model calls require BOTH explicit local feature selection and individual
 * provider/model/credential/data-transmission opt-in. These environment
 * variables are never read or passed to a model when the feature is off.
 * The child executable is not an OS sandbox; genuine private-data approval
 * and isolation remain release-blocking.
 */
export function configuredSemanticAutoAdapter(): SemanticAdapter | null {
  const bin = process.env.PI_R4_MODEL_BIN?.trim();
  const argsJson = process.env.PI_R4_MODEL_ARGS;
  if (process.env.PI_R4_DATA_TRANSMISSION_APPROVED !== "yes"
    || !process.env.PI_R4_PI_PROVIDER?.trim()
    || !process.env.PI_R4_PI_MODEL?.trim()
    || !process.env.PI_R4_PI_API_KEY?.trim()
    || !bin || !argsJson) return null;
  try {
    const args: unknown = JSON.parse(argsJson);
    if (!Array.isArray(args) || args.length === 0
      || args.length > 8 || !args.every(arg => typeof arg === "string"
        && arg.length <= 1024)) return null;
    return commandSemanticAdapter(bin, args, 20_000);
  } catch { return null; }
}

/** Separate explicit operator approval for PRIVATE host review, not inherited
 * from synthetic subscription manifests. No automatic SDK/auth discovery.
 * The chosen executable is trusted operator code, not an OS sandbox. */
export function configuredTypedReviewAdapter(root:string,projectId:string): {adapter:SemanticAdapter;stillApproved:()=>boolean}|null {
  const keys=["PI_R4_TYPED_REVIEW_APPROVED","PI_R4_TYPED_PROJECT_ID","PI_R4_TYPED_ROOT","PI_R4_TYPED_DESTINATION","PI_R4_TYPED_RETENTION","PI_R4_DATA_TRANSMISSION_APPROVED","PI_R4_MODEL_BIN","PI_R4_MODEL_ARGS","PI_R4_PI_PROVIDER","PI_R4_PI_MODEL","PI_R4_PI_API_KEY"] as const;
  const values=keys.map(k=>process.env[k]??"");
  const [approval,project,approvedRoot,destination,retention,transmission,bin,raw,provider,model,key]=values;
  if(approval!=="yes"||project!==projectId||!approvedRoot||!isAbsolute(approvedRoot)||!destination?.trim()||!retention?.trim()||transmission!=="yes"||!bin||!isAbsolute(bin)||!raw||!provider?.trim()||!model?.trim()||!key?.trim())return null;
  try{
    if(realpathSync(root)!==approvedRoot)return null;
    const args:unknown=JSON.parse(raw);
    if(!Array.isArray(args)||args.length>8||!args.every(a=>typeof a==="string"&&a.length<=1024))return null;
    const signature=createHash("sha256").update(JSON.stringify(values)).digest("hex");
    const stillApproved=()=>{try{return realpathSync(root)===approvedRoot&&createHash("sha256").update(JSON.stringify(keys.map(k=>process.env[k]??""))).digest("hex")===signature;}catch{return false;}};
    // Explicit environment; no ambient OAuth, NODE_PATH, preload or proxy.
    const adapter=observedReviewCommand(stillApproved,async(run)=>{
      const dir=mkdtempSync(join(tmpdir(),"pi-typed-review-child-"));
      try{
        const home=join(dir,"home"),tmp=join(dir,"tmp");mkdirSync(home,{mode:0o700});mkdirSync(tmp,{mode:0o700});
        const command=commandSemanticAdapter(bin,args,20000,{PATH:"/usr/bin:/bin",HOME:home,TMPDIR:tmp,
          PI_R4_PI_PROVIDER:provider,PI_R4_PI_MODEL:model,PI_R4_PI_API_KEY:key,PI_R4_TYPED_DESTINATION:destination,PI_R4_TYPED_RETENTION:retention},dir);
        return await run(command);
      }finally{rmSync(dir,{recursive:true,force:true});}
    });
    return {adapter,stillApproved};
  }catch{return null;}
}
