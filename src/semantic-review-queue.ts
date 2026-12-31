import { configuredBinding } from "./semantic-promotion-transport";
import {observeExchange} from "./semantic-exchange-accounting";
import {createHash} from "node:crypto";
import {closeSync,existsSync,lstatSync,mkdirSync,openSync,realpathSync} from "node:fs";
import {join} from "node:path";
import {loadConfig} from "./config";
import {ensureMemoryDirs} from "./paths";
import {scanSecrets,shouldBlockPersistence} from "./secret-scanner";
import {onEvidenceRedacted,readEvidenceRecords} from "./evidence";
import {resolveQueuedSemanticTurn,createTranscriptDiscoveryIndex,type TranscriptProofOptions} from "./transcript-proof";
import {inspectTypedSemanticProposal,semanticRequest,type OriginalTurn,type SemanticAdapter} from "./semantic-assessment";
import {planTypedSemanticCapture} from "./semantic-typed-capture";
import {materializeSemanticCaptureCandidates} from "./semantic-capture-materialize";
import {isSyntheticCaptureContext} from "./capture-intent";

let Database:typeof import("bun:sqlite").Database|null=null;
try{Database=(await import("bun:sqlite")).Database;}catch{/* unsupported runtime */}
type Db=InstanceType<typeof import("bun:sqlite").Database>;
type State="pending"|"started"|"complete"|"held"|"failed";
type Job={id:string;sessionId:string;turnId:string;sourceHash:string;projectId:string;state:State;reason:string;createdAt:string;attempts:number;ownerPid:number;checks:number;created:number;held:number;rejected:number};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const jobId=(sessionId:string,turnId:string,sourceHash:string,projectId:string)=>digest(JSON.stringify(["typed-queue-v1",sessionId,turnId,sourceHash,projectId]));
const safeId=(s:string)=>typeof s==="string"&&s.length>0&&s.length<=512&&/^[A-Za-z0-9_.:@/+-]+$/.test(s)&&!shouldBlockPersistence(scanSecrets(s));
export function typedReviewEnabled(root:string):boolean{return loadConfig(root).capture.semanticReview==="queued-typed";}
function limit(root:string):number {
 const cfg=loadConfig(root);
 return cfg.capture.semanticReview==="queued-typed"&&cfg.curator.semanticAuto==="off"?(cfg.capture.semanticReviewMaxAttempts??0):0;
}
function privateNode(path:string,directory:boolean){
 const s=lstatSync(path);
 if((directory?!s.isDirectory():!s.isFile())||s.isSymbolicLink()||(s.mode&0o077)!==0
  ||(typeof process.getuid==="function"&&s.uid!==process.getuid())||(!directory&&s.nlink!==1))throw Error("semantic_queue_unsafe_storage");
}
function queuePath(root:string){return join(ensureMemoryDirs(root).runtime.dir,"semantic-review-v1");}
function withDb<T>(root:string,fn:(db:Db)=>T,create=true):T|null{
 if(!Database)throw Error("semantic_queue_runtime_unavailable");
 const dir=queuePath(root),file=join(dir,"queue.sqlite");
 if(!existsSync(dir)){
  if(!create)return null;
  try{mkdirSync(dir,{mode:0o700});}catch(e){if(!existsSync(dir))throw e;}
 }
 privateNode(dir,true);
 if(realpathSync(dir)!==join(realpathSync(ensureMemoryDirs(root).runtime.dir),"semantic-review-v1"))throw Error("semantic_queue_unsafe_storage");
 if(!existsSync(file)){
  if(!create)return null;
  try{closeSync(openSync(file,"wx",0o600));}catch(e){if(!existsSync(file))throw e;}
 }
 privateNode(file,false);
 const journal=file+"-journal";
 if(existsSync(journal))privateNode(journal,false);
 // No WAL or shared-memory sidecars. Reject unexpected preexisting files.
 if(existsSync(file+"-wal")||existsSync(file+"-shm"))throw Error("semantic_queue_unsafe_storage");
 const db=new Database(file);
 try{
  db.exec("PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
  db.exec(`CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY,sessionId TEXT NOT NULL,turnId TEXT NOT NULL,sourceHash TEXT NOT NULL,
    projectId TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','started','complete','held','failed')),
    reason TEXT NOT NULL,createdAt TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
    ownerPid INTEGER NOT NULL DEFAULT 0,checks INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL DEFAULT 0,held INTEGER NOT NULL DEFAULT 0,rejected INTEGER NOT NULL DEFAULT 0,
    UNIQUE(sessionId,turnId,projectId));`);
  return fn(db);
 }finally{db.close();}
}
function tx<T>(db:Db,fn:()=>T):T{
 db.exec("BEGIN IMMEDIATE");
 try{const v=fn();db.exec("COMMIT");return v;}catch(e){db.exec("ROLLBACK");throw e;}
}
function rows(db:Db,sql:string,...args:string[]):Job[]{return db.query(sql).all(...args) as Job[];}
function used(db:Db):number{return (db.query("SELECT COALESCE(SUM(attempts),0) AS n FROM jobs").get() as {n:number}).n;}
function sourceBlocked(root:string,job:Pick<Job,"sessionId"|"turnId">):boolean {
 return readEvidenceRecords(root).some(e=>e.source_session_id===job.sessionId&&e.source_turn_id===job.turnId
  &&(e.redaction_status==="deleted"||e.redaction_status==="redacted"));
}
/** Queue stores only source identity/hash and counts, never raw text, request,
 * model response, transcript path or credentials. Reopen trusted transcript
 * at dispatch and immediately before materialization. */
function bindJob(db:Db, id:string, target?:string) {
  if (!target) return;
  db.exec("CREATE TABLE IF NOT EXISTS command_bindings(job TEXT PRIMARY KEY, target TEXT NOT NULL)");
  db.query("INSERT INTO command_bindings VALUES(?,?)").run(id,target);
}
function bindingSql(db:Db) {
  return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='command_bindings'").get()
    ? "COALESCE((SELECT target FROM command_bindings WHERE job=id),'')" : "''";
}
export function enqueueTypedReview(root:string,original:OriginalTurn,projectId:string,now:string,target?:string):"queued"|"existing"|"held"|"full"{
 if(!typedReviewEnabled(root)||!safeId(original.sessionId)||original.sessionId==="current-session"||original.sessionId==="unknown"
  ||!safeId(original.turnId)||!safeId(projectId)||!original.text.trim()||original.text.length>32000
  ||isSyntheticCaptureContext(original.text)||scanSecrets(original.text).findings.length!==0
  ||sourceBlocked(root,original))return "held";
 const sourceHash=digest(original.text),id=jobId(original.sessionId,original.turnId,sourceHash,projectId);
 return withDb<"queued"|"existing"|"held"|"full">(root,db=>tx(db,()=>{
  const old=rows(db,"SELECT * FROM jobs WHERE sessionId=? AND turnId=? AND projectId=?",original.sessionId,original.turnId,projectId)[0];
  if(old)return old.id===id && db.query("SELECT 1 FROM jobs WHERE id=? AND "+bindingSql(db)+"=?").get(id,target??"")?"existing":"held";
  if((db.query("SELECT COUNT(*) AS n FROM jobs").get() as {n:number}).n>=10000)return "full";
  db.query("INSERT INTO jobs(id,sessionId,turnId,sourceHash,projectId,state,reason,createdAt) VALUES(?,?,?,?,?,'pending','awaiting_source',?)")
   .run(id,original.sessionId,original.turnId,sourceHash,projectId,now);
  bindJob(db,id,target);
  return "queued";
 }))??"held";
}
export function typedReviewStatus(root:string,offset=0){
 if(!Number.isSafeInteger(offset)||offset<0||offset>10000)throw Error("invalid_queue_offset");
 return withDb(root,db=>({
  limit:limit(root),reserved:used(db),
  counts:db.query("SELECT state,COUNT(*) AS count FROM jobs GROUP BY state").all(),
  jobs:db.query("SELECT id,state,reason,attempts,created,held,rejected FROM jobs ORDER BY CASE state WHEN 'started' THEN 0 WHEN 'pending' THEN 1 WHEN 'failed' THEN 2 WHEN 'held' THEN 3 ELSE 4 END,createdAt,id LIMIT 100 OFFSET ?").all(offset),
 }),false)??{limit:limit(root),reserved:0,counts:[],jobs:[]};
}
/** Explicit reconciliation, never a resend or budget refund. The caller
 * must stop prior workers; the finalization transaction also checks state. */
export function acknowledgeInterruptedTypedReview(root:string,id:string):boolean{
 if(!/^[a-f0-9]{64}$/.test(id))return false;
 return withDb(root,db=>tx(db,()=>{
  const job=rows(db,"SELECT * FROM jobs WHERE id=? AND state='started'",id)[0];
  if(!job||!Number.isSafeInteger(job.ownerPid)||job.ownerPid<=0)return false;
  try{process.kill(job.ownerPid,0);return false;}catch(e){if((e as NodeJS.ErrnoException).code!=="ESRCH")return false;}
  return db.query("UPDATE jobs SET state='held',reason='owner_acknowledged_interruption' WHERE id=? AND state='started'").run(id).changes===1;
 }),false)??false;
}
export function discardPendingTypedReview(root:string,id:string):boolean{
 if(!/^[a-f0-9]{64}$/.test(id))return false;
 return withDb(root,db=>tx(db,()=>db.query("UPDATE jobs SET state='held',reason='owner_discarded' WHERE id=? AND state='pending'").run(id).changes===1),false)??false;
}
type DrainOptions={root:string;projectId:string;now:()=>string;adapter:SemanticAdapter;stillApproved:()=>boolean;trustedTranscriptOptions?:TranscriptProofOptions};
/** At most one dispatch per invocation; one outstanding claim per store
 * (including abandoned/crashed claims). No automatic reclaim or retry. */
export async function drainTypedReview(options:DrainOptions):Promise<string>{
 return processReview(options);
}

async function processReview(options:DrainOptions, bridge?:{worker:PromotionWorker; admission:string}):Promise<string>{
 const {root,projectId,adapter,stillApproved}=options;
 if(!limit(root)||!stillApproved())return "disabled";
 const pending=withDb(root,db=>rows(db,"SELECT * FROM jobs WHERE state='pending' AND projectId=? AND "+bindingSql(db)+"=? ORDER BY checks,createdAt,id LIMIT 32",projectId,bridge?.worker[configuredBinding]??""),false)??[];
 if(!pending.length)return "idle";
 const indexed={...options.trustedTranscriptOptions,discoveryIndex:createTranscriptDiscoveryIndex(options.trustedTranscriptOptions)};
 for(const job of pending){
  if(!safeId(job.sessionId)||!safeId(job.turnId)||!safeId(job.projectId)||!/^[a-f0-9]{64}$/.test(job.sourceHash)
    ||job.id!==jobId(job.sessionId,job.turnId,job.sourceHash,job.projectId)||job.projectId!==projectId)throw Error("semantic_queue_identity_invalid");
  if(sourceBlocked(root,job)){
   withDb(root,db=>db.query("UPDATE jobs SET state='held',reason='source_redacted' WHERE id=? AND state='pending'").run(job.id),false);
   continue;
  }
  const original=resolveQueuedSemanticTurn(job,indexed);
  if(!original||isSyntheticCaptureContext(original.text)){
   withDb(root,db=>db.query("UPDATE jobs SET checks=checks+1,reason='awaiting_source' WHERE id=? AND state='pending'").run(job.id),false);
   continue;
  }
  if(scanSecrets(original.text).findings.length!==0){
   withDb(root,db=>db.query("UPDATE jobs SET state='held',reason='sensitive_source' WHERE id=? AND state='pending'").run(job.id),false);continue;
  }
  const req=semanticRequest(original,"quotes-typed-v1");
  if(Buffer.byteLength(JSON.stringify(req))>36000){
   withDb(root,db=>db.query("UPDATE jobs SET state='held',reason='request_too_large' WHERE id=? AND state='pending'").run(job.id),false);continue;
  }
  if(!stillApproved())return "disabled";
  const claimed=withDb(root,db=>tx(db,()=>{
   const budget=limit(root);
   if(!budget||used(db)>=budget||!stillApproved()||db.query("SELECT id FROM jobs WHERE state='started' LIMIT 1").get())return false;
   return db.query("UPDATE jobs SET state='started',reason='assessment_reserved',attempts=attempts+1,ownerPid=? WHERE id=? AND state='pending' AND sessionId=? AND turnId=? AND sourceHash=? AND projectId=?").run(process.pid,job.id,job.sessionId,job.turnId,job.sourceHash,job.projectId).changes===1;
  }),false);
  if(!claimed)return "busy_or_budget";
  const finish=(state:State,reason:string)=>withDb(root,db=>tx(db,()=>db.query("UPDATE jobs SET state=?,reason=? WHERE id=? AND state='started'").run(state,reason,job.id)),false);
  try{
   const dispatchSource=resolveQueuedSemanticTurn(job,options.trustedTranscriptOptions);
   if(!dispatchSource||dispatchSource.text!==original.text||scanSecrets(dispatchSource.text).findings.length!==0
     ||!stillApproved()||!limit(root)||sourceBlocked(root,job)||withDb(root,db=>used(db)>limit(root),false)!==false){finish("held","admission_changed");return "held";}
   let raw:unknown;
   try{raw=await measured(root,job.id,"review",()=>adapter.assess(req));}catch{finish("failed","assessor_unavailable");return "failed";}
   const inspected=inspectTypedSemanticProposal(req,raw),review=inspected.review;
   if(review.status!=="proposal_only"){
    finish("held",inspected.diagnostic==="accepted"?"assessment_held":"assessment_"+inspected.diagnostic);
    return "held";
   }
   const fresh=resolveQueuedSemanticTurn(job,options.trustedTranscriptOptions);
   if(!fresh||fresh.text!==original.text||scanSecrets(fresh.text).findings.length!==0||!stillApproved()||!limit(root)||sourceBlocked(root,job)){finish("held","admission_changed");return "held";}
   const plan=planTypedSemanticCapture(fresh,review,projectId);
   // SQLite claim/finalization serialized against owner acknowledgement.
   // Existing materializer takes the governance writer lock. The two stores
   // are not a single transaction; crash after accrual leaves started held.
   return withDb(root,db=>tx(db,()=>{
    if(!rows(db,"SELECT * FROM jobs WHERE id=? AND state='started'",job.id).length)return "held";
    if(!stillApproved()||!limit(root)||used(db)>limit(root)||sourceBlocked(root,job)){
     db.query("UPDATE jobs SET state='held',reason='admission_changed' WHERE id=?").run(job.id);return "held";
    }
    const result=materializeSemanticCaptureCandidates(root,fresh,plan,projectId,options.now());
    const state=result.rejected||plan.outcome!=="proposed"?"held":"complete";
    db.query("UPDATE jobs SET state=?,reason=?,created=?,held=?,rejected=? WHERE id=?")
     .run(state,state==="complete"?"review_processed":"materialization_held",result.created,result.held,result.rejected,job.id);
    // Commit review completion and eligible promotion enqueue in one SQLite transaction.
    // The JSONL inbox publication above remains a separate durability boundary.
    if(bridge && state==="complete" && result.created===1 && !result.held){
      const id=semanticCandidateId(job.sessionId,job.turnId,job.sourceHash,0,fresh.text.length,projectId);
      bridge.admission=admitPromotion(bridge.worker,id,db);
      if(["budget_mismatch","full","disabled","held"].includes(bridge.admission)){
        db.query("UPDATE jobs SET reason=? WHERE id=?").run("promotion_"+bridge.admission,job.id);
      }
    }
    return state;
   }),false)??"held";
  }catch{
   // If publication partially succeeded, preserve it and do not re-assess.
   finish("failed","processing_failed_reconcile");return "failed";
  }
 }
 // The initial snapshot may now contain only terminal holds, or jobs
 // changed by another drain/owner. Report the resulting states of this
 // bounded batch, not the original count or the entire store backlog.
 const scanned=withDb(root,db=>rows(db,
  "SELECT * FROM jobs WHERE projectId=? AND id IN ("+pending.map(()=>"?").join(",")+")",
  projectId,...pending.map(job=>job.id)),false)??[];
 const held=scanned.some(job=>job.state==="held");
 const awaiting=scanned.some(job=>job.state==="pending"&&job.reason==="awaiting_source");
 if(held&&awaiting)return "held_and_awaiting_source";
 if(held)return "held";
 if(awaiting)return "awaiting_source";
 if(scanned.some(job=>job.state==="started"||job.state==="pending"))return "busy_or_budget";
 return "idle";
}

import { listCandidates } from "./inbox";
import { factStoreIdentity } from "./semantic-fact-store";
import { semanticCandidateCoversWholeTurn, semanticCandidateId, semanticTurnHasReviewEvidence } from "./semantic-source-binding";
import type { CanonicalContextAdapter } from "./semantic-canonical-context";

// Isolated, explicitly invoked experimental worker. Nothing in the host opts in.
type PromotionLane = "fact" | "instruction";
type PromotionJob = Pick<Job,"sessionId"|"turnId"|"projectId"|"sourceHash"|"ownerPid"|"id"> &
  { lane: PromotionLane; candidateId: string; store: string; attempts: number };
export interface PromotionWorker {
  root: string;
  projectId: string;
  lane: PromotionLane;
  experimentalSyntheticOnly?: true;
  [configuredBinding]?: string;
  maxAssessments: number;
  approved: () => boolean;
  primary: SemanticAdapter;
  confirmation: SemanticAdapter;
  canonical: CanonicalContextAdapter;
  guarded?: SemanticAdapter;
  trustedTranscriptOptions?: TranscriptProofOptions;
}

function ensurePromotionTables(db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS promotions(
      id TEXT PRIMARY KEY, store TEXT NOT NULL, projectId TEXT NOT NULL,
      sessionId TEXT NOT NULL, turnId TEXT NOT NULL, sourceHash TEXT NOT NULL,
      candidateId TEXT NOT NULL, lane TEXT NOT NULL, state TEXT NOT NULL,
      reason TEXT NOT NULL, ownerPid INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, createdAt TEXT NOT NULL, finishedAt TEXT,
      UNIQUE(projectId,sessionId,turnId));
      CREATE TABLE IF NOT EXISTS promotion_calls(
      job TEXT NOT NULL, stage TEXT NOT NULL, reservedAt TEXT NOT NULL, PRIMARY KEY(job,stage));
      CREATE TABLE IF NOT EXISTS promotion_budget(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), cap INTEGER NOT NULL);`);
}
function promotionTx<T>(root: string, fn: (db: Db) => T): T {
  const value = withDb(root, db => tx(db, () => {
    ensurePromotionTables(db);
    return fn(db);
  }));
  if (value === null) throw Error("promotion_store_unavailable");
  return value;
}
function promotionUsage(db: Db) {
  return (db.query("SELECT count(*) AS n FROM promotion_calls").get() as {n:number}).n;
}
function promotionCap(db: Db) {
  return (db.query("SELECT cap FROM promotion_budget WHERE singleton=1").get() as {cap:number}|null)?.cap ?? 0;
}
function eligibleMode(root: string, lane: PromotionLane) {
  const cfg = loadConfig(root);
  return lane === "fact" ? cfg.capture.semanticReview === "queued-typed"
    && cfg.curator.semanticAuto === "off" && cfg.curator.autoCurate === "all-eligible"
    && cfg.curator.minEvidenceCount === 1
    : lane === "instruction" && cfg.capture.semanticReview !== "queued-typed"
      && cfg.curator.semanticAuto === "guarded-project" && cfg.curator.autoCurate !== "off";
}
function permitted(w: PromotionWorker) {
  return (w.experimentalSyntheticOnly === true || /^[a-f0-9]{64}$/.test(w[configuredBinding] ?? "")) && safeId(w.projectId)
    && Number.isSafeInteger(w.maxAssessments) && w.maxAssessments > 0 && w.maxAssessments <= 10000
    && w.primary !== w.confirmation && typeof w.primary?.assess === "function"
    && typeof w.confirmation?.assess === "function" && typeof w.canonical?.assess === "function"
    && (w.lane === "fact" || typeof w.guarded?.assess === "function")
    && typeof w.approved === "function" && w.approved() === true && eligibleMode(w.root,w.lane);
}

export function enqueuePromotion(w: PromotionWorker, input: string | OriginalTurn) {
  return admitPromotion(w,input);
}

function admitPromotion(w: PromotionWorker, input: string | OriginalTurn, reviewDb?: Db): string {
  if (!permitted(w)) return "disabled";
  const {root,projectId,lane} = w;
  const store = factStoreIdentity(root);
  if (!store) return "held";
  let turn: OriginalTurn;
  if (lane === "fact") {
    const matches = listCandidates(root).filter(c => c.id === input);
    const c = matches[0];
    if (matches.length !== 1 || !c || c.status !== "new" || c.memory_kind !== "fact"
      || c.capture_source?.version !== 2 || c.scope_targets?.[0]?.project !== projectId
      || !semanticCandidateCoversWholeTurn(c)) return "held";
    turn = {sessionId:c.capture_source.session_id,turnId:c.capture_source.turn_id,text:c.text};
  } else {
    if (!input || typeof input === "string") return "held";
    turn = {...input};
  }
  const {sessionId,turnId,text} = turn;
  if (!safeId(sessionId) || !safeId(turnId) || !text?.trim() || text.length > 300
    || isSyntheticCaptureContext(text) || scanSecrets(text).findings.length || sourceBlocked(root,turn)) return "held";
  const sourceHash = digest(text);
  const candidateId = semanticCandidateId(sessionId,turnId,sourceHash,0,text.length,projectId);
  if (lane === "fact" ? candidateId !== input :
    semanticTurnHasReviewEvidence(readEvidenceRecords(root),sessionId,turnId,sourceHash)) return "held";
  const id = digest(JSON.stringify(["promotion-v1",store,projectId,sessionId,turnId,sourceHash,lane]));
  const insert = (db: Db) => {
    const prior = db.query("SELECT id FROM promotions WHERE projectId=? AND sessionId=? AND turnId=?")
      .get(projectId,sessionId,turnId) as {id:string}|null;
    if (prior) return prior.id === id && db.query("SELECT 1 FROM promotions WHERE id=? AND "+bindingSql(db)+"=?").get(id,w[configuredBinding]??"") ? "existing" : "held";
    if (lane === "fact" && !db.query("SELECT 1 FROM jobs WHERE id=? AND state='complete' AND "+bindingSql(db)+"=?")
      .get(jobId(sessionId,turnId,sourceHash,projectId),w[configuredBinding]??"")) return "held";
    if ((db.query("SELECT count(*) AS n FROM promotions").get() as {n:number}).n >= 10000) return "full";
    db.query("INSERT OR IGNORE INTO promotion_budget VALUES(1,?)").run(w.maxAssessments);
    if (promotionCap(db) !== w.maxAssessments) return "budget_mismatch";
    db.query("INSERT INTO promotions(id,store,projectId,sessionId,turnId,sourceHash,candidateId,lane,state,reason,createdAt) VALUES(?,?,?,?,?,?,?,?,'pending','queued',?)")
      .run(id,store,projectId,sessionId,turnId,sourceHash,candidateId,lane,new Date().toISOString());
    bindJob(db,id,w[configuredBinding]);
    return "queued";
  };
  if (!reviewDb) return promotionTx(root,insert);
  ensurePromotionTables(reviewDb);
  return insert(reviewDb);
}

export function promotionStatus(root: string, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) throw Error("invalid_offset");
  const present = withDb(root, db => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='promotions'").get(),false);
  if (!present) return {cap:0,reserved:0,jobs:[]};
  return promotionTx(root, db => ({
    cap: promotionCap(db), reserved: promotionUsage(db),
    jobs: db.query("SELECT id,candidateId,lane,state,reason,attempts,createdAt,finishedAt FROM promotions ORDER BY rowid DESC LIMIT 100 OFFSET ?").all(offset),
  }));
}

/** Reconcile durable pending work against privacy tombstones. Started work
 * retains its reservation and uses the existing pre-apply source checks. */
export function holdRedactedSources(root: string): number {
  return withDb(root, db => {
    const blocked = new Set<string>();
    for (const e of readEvidenceRecords(root)) {
      if ((e.redaction_status === "deleted" || e.redaction_status === "redacted") &&
          e.source_session_id && e.source_turn_id)
        blocked.add(JSON.stringify([e.source_session_id, e.source_turn_id]));
    }
    if (!blocked.size) return 0;
    return tx(db, () => {
      let count = 0;
      for (const table of ["jobs","promotions"]) {
        if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
        const pending = db.query("SELECT id,sessionId,turnId FROM "+table+" WHERE state='pending'").all() as
          Array<Pick<Job,"id"|"sessionId"|"turnId">>;
        for (const row of pending) {
          if (!blocked.has(JSON.stringify([row.sessionId,row.turnId]))) continue;
          count += db.query("UPDATE "+table+" SET state='held',reason='source_redacted' WHERE id=? AND state='pending'").run(row.id).changes;
        }
      }
      return count;
    });
  },false) ?? 0;
}

export function discardPendingPromotion(root:string,id:string) {
  return withDb(root,db=>tx(db,()=>{
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='promotions'").get()) return false;
    return db.query("UPDATE promotions SET state='held',reason='owner_discarded',finishedAt=? WHERE id=? AND state='pending'")
      .run(new Date().toISOString(),id).changes===1;
  }),false) ?? false;
}

export function acknowledgePromotion(root: string, id: string, workersStopped: boolean) {
  if (workersStopped !== true) return false;
  return promotionTx(root, db => {
    const job = db.query("SELECT ownerPid FROM promotions WHERE id=? AND state='started'").get(id) as {ownerPid:number}|null;
    if (!job || !Number.isSafeInteger(job.ownerPid) || job.ownerPid <= 0) return false;
    try { process.kill(job.ownerPid,0); return false; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") return false; }
    return db.query("UPDATE promotions SET state='held',reason='interrupted_reconcile',finishedAt=? WHERE id=? AND state='started'")
      .run(new Date().toISOString(),id).changes === 1;
  });
}

export async function drainPromotion(options: PromotionWorker): Promise<string> {
  const w = Object.freeze({...options});
  if (!permitted(w)) return "disabled";
  const {root,projectId,lane} = w;
  const store = factStoreIdentity(root);
  if (!store) return "held";
  const claim = promotionTx(root, db => {
    if (promotionCap(db) !== w.maxAssessments) return "budget_mismatch";
    if (db.query("SELECT 1 FROM promotions WHERE state='started'").get()) return "busy";
    const row = db.query("SELECT * FROM promotions WHERE projectId=? AND lane=? AND state='pending' AND "+bindingSql(db)+"=? ORDER BY rowid LIMIT 1")
      .get(projectId,lane,w[configuredBinding]??"") as PromotionJob|null;
    if (!row) return "idle";
    if (row.store !== store) return "store_changed";
    if (promotionUsage(db) >= promotionCap(db)) return "budget_exhausted";
    db.query("UPDATE promotions SET state='started',reason='claimed',ownerPid=? WHERE id=?").run(process.pid,row.id);
    return row;
  });
  if (typeof claim === "string") return claim;
  const job: PromotionJob = claim;
  const current = () => permitted(w) && factStoreIdentity(root) === store && !sourceBlocked(root,job)
    && promotionTx(root, db => promotionCap(db) === w.maxAssessments &&
      !!db.query("SELECT 1 FROM promotions WHERE id=? AND state='started' AND ownerPid=?").get(job.id,process.pid));
  const finish = (state: string,reason: string) => {
    if (factStoreIdentity(root) !== store) return "reconcile";
    return promotionTx(root, db => db.query("UPDATE promotions SET state=?,reason=?,finishedAt=? WHERE id=? AND state='started' AND ownerPid=?")
      .run(state,reason,new Date().toISOString(),job.id,process.pid).changes === 1 ? state : "reconcile");
  };
  let denied = "";
  function reserve(stage: string) {
    if (!current()) denied = "admission_changed";
    else if (!promotionTx(root, db => {
      if (promotionUsage(db) >= promotionCap(db) || promotionCap(db) !== w.maxAssessments) return false;
      if (!db.query("SELECT 1 FROM promotions WHERE id=? AND state='started' AND ownerPid=?").get(job.id,process.pid)) return false;
      db.query("INSERT INTO promotion_calls VALUES(?,?,?)").run(job.id,stage,new Date().toISOString());
      db.query("UPDATE promotions SET attempts=attempts+1 WHERE id=?").run(job.id);
      return true;
    })) denied = "budget_exhausted";
    if (denied) throw Error(denied);
  }
  const meter = (adapter: SemanticAdapter, stage: string): SemanticAdapter => ({
    async assess(req) { reserve(stage); return measured(root,job.id,stage,()=>adapter.assess(req)); },
  });
  const canonical: CanonicalContextAdapter = {
    async assess(req,signal) { reserve("canonical"); return measured(root,job.id,"canonical",()=>w.canonical.assess(req,signal)); },
  };
  try {
    const turn = resolveQueuedSemanticTurn(job,w.trustedTranscriptOptions);
    if (!turn || !current() || scanSecrets(turn.text).findings.length ||
      semanticCandidateId(job.sessionId,job.turnId,job.sourceHash,0,turn.text.length,projectId) !== job.candidateId)
      return finish("held","source_or_admission_changed");
    const common = {root,projectId,now:new Date().toISOString(),trustedTranscriptOptions:w.trustedTranscriptOptions};
    const primary = meter(w.primary,"primary"), confirmation = meter(w.confirmation,"confirmation");
    let result: {applied_ops:number; reason:string};
    if (lane === "fact") {
      const {promoteHybridProjectFact} = await import("./semantic-fact-promote");
      result = await promoteHybridProjectFact({...common,candidateId:job.candidateId,primary,confirmation,canonical,approveProjectFact:current});
    } else {
      if (!w.guarded || semanticTurnHasReviewEvidence(readEvidenceRecords(root),job.sessionId,job.turnId,job.sourceHash))
        return finish("held","review_required");
      const {promoteHybridProjectInstruction} = await import("./semantic-auto-promote");
      let n = 0;
      const adapter: SemanticAdapter = { async assess(req) {
        if (++n > 2) throw Error("guarded_limit");
        reserve("guarded_" + n);
        return measured(root,job.id,"guarded_"+n,()=>w.guarded!.assess(req));
      }};
      result = await promoteHybridProjectInstruction({...common,original:turn,typedPrimary:primary,
        typedConfirmation:confirmation,canonicalContextAdapter:canonical,adapter,stillApproved:current});
    }
    return finish(result.applied_ops === 1 ? "applied" : "held",denied || result.reason);
  } catch { return finish("failed","processing_failed_reconcile"); }
}

// Explicit injection for isolated synthetic lifecycle runs only. No provider discovery.
export type SyntheticHostPromotion = {
  worker: PromotionWorker;
  review?: SemanticAdapter;
};

export function enqueueSyntheticHostTurn(host: SyntheticHostPromotion, turn: OriginalTurn, now: string) {
  const w=host.worker;
  if (!permitted(w)) return "disabled";
  if (w.lane==="instruction") return enqueuePromotion(w,turn);
  if (!host.review || !typedReviewEnabled(w.root)) return "disabled";
  return enqueueTypedReview(w.root,turn,w.projectId,now,w[configuredBinding]);
}

/** One review and its durable enqueue only. Dispatch always follows commit. */
export async function stageSyntheticFactReview(host: SyntheticHostPromotion, now: () => string) {
  const w = Object.freeze({...host.worker});
  if (w.lane !== "fact" || !host.review || !permitted(w))
    return {review:"disabled", admission:"none"};
  const bridge = {worker:w, admission:"none"};
  const review = await processReview({
    root:w.root, projectId:w.projectId, now, adapter:host.review,
    trustedTranscriptOptions:w.trustedTranscriptOptions,
    stillApproved:()=>permitted(w),
  },bridge);
  return {review, admission:review==="complete" ? bridge.admission : "none"};
}

export async function runSyntheticPromotionCheckpoint(
  host: SyntheticHostPromotion, now: () => string,
) {
  const w = host.worker;
  if (!permitted(w)) return "disabled";
  let review = "off", admission = "none";
  if (w.lane === "fact") {
    if (!host.review) return "disabled";
    ({review,admission}=await stageSyntheticFactReview(host,now));
  }
  if (!permitted(w)) return "disabled";
  const promotion = promotionStatus(w.root).cap ? await drainPromotion(w) : "idle";
  return "review="+review+" admission="+admission+" promotion="+promotion;
}

import { bindSyntheticPolicy, inspectPromotionPolicy } from "./semantic-promotion-policy";

function declaredSettings(){
  return {provider:process.env.PI_R4_PI_PROVIDER,model:process.env.PI_R4_PI_MODEL,
    destination:process.env.PI_R4_TYPED_DESTINATION,retention:process.env.PI_R4_TYPED_RETENTION};
}

// Never open a second queue connection during admission. Reservations stay in
// the existing SQLite transactions, including the last permitted assessment.
export function bindSyntheticSessionPolicy(w:Pick<PromotionWorker,"root"|"projectId"|"lane"|"maxAssessments">){
  return bindSyntheticPolicy(()=>{
    const store=factStoreIdentity(w.root);
    return {raw:process.env.PI_R4_PROMOTION_POLICY,store:store?digest(store):"",
      project:w.projectId,settings:declaredSettings(),lane:w.lane,cap:w.maxAssessments,
      reviewLimit:w.lane==="fact"?limit(w.root):0};
  });
}

/** Inspect existing counters without creating a queue or migrating its schema. */
export function promotionPreflight(root:string, project:string) {
  const store=factStoreIdentity(root);
  const env=process.env;
  return inspectPromotionPolicy(env.PI_R4_PROMOTION_POLICY,store ? digest(store) : "",project,declaredSettings(),lane=>{
    const eligible=eligibleMode(root,lane);
    const reviewLimit=lane==="fact"?limit(root):0;
    const dir=queuePath(root), file=join(dir,"queue.sqlite");
    if(!Database)throw Error("queue_unavailable");
    if(!existsSync(dir))return {eligible,reviewLimit,cap:0,reserved:0,reviewReserved:0};
    privateNode(dir,true);
    if(realpathSync(dir)!==join(realpathSync(root),"runtime","semantic-review-v1"))throw Error("queue_path");
    privateNode(file,false);
    if(["-wal","-shm","-journal"].some(ext=>existsSync(file+ext)))throw Error("queue_busy");
    const db=new Database(file,{readonly:true});
    try{
      db.exec("BEGIN");
      const tables=(db.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('promotions','promotion_budget','promotion_calls')").all()).length;
      if(tables!==0 && tables!==3)throw Error("queue_schema");
      return {eligible,reviewLimit,cap:tables?promotionCap(db):0,reserved:tables?promotionUsage(db):0,reviewReserved:used(db)};
    }finally{db.close();}
  });
}

// Reservations remain authoritative. No inference of dispatch from an attempt.
function measured<T>(root:string,id:string,stage:string,invoke:()=>Promise<T>){
  const store=factStoreIdentity(root);
  return observeExchange(event=>{
    if(!store || factStoreIdentity(root)!==store)throw Error("exchange_store_changed");
    const changed=withDb(root,db=>tx(db,()=>{
      db.exec(`CREATE TABLE IF NOT EXISTS exchange_events(
        job TEXT NOT NULL,stage TEXT NOT NULL,outcome TEXT NOT NULL,PRIMARY KEY(job,stage))`);
      if(event==="intent" || event==="denied"){
        if(event==="denied" && db.query("UPDATE exchange_events SET outcome='denied' WHERE job=? AND stage=? AND outcome='intent'").run(id,stage).changes===1)return true;
        const active=stage==="review"
          ? db.query("SELECT 1 FROM jobs WHERE id=? AND state='started' AND ownerPid=? AND attempts=1").get(id,process.pid)
          : db.query("SELECT 1 FROM promotions p JOIN promotion_calls c ON c.job=p.id WHERE p.id=? AND c.stage=? AND p.state='started' AND p.ownerPid=?").get(id,stage,process.pid);
        if(!active)return false;
        return db.query("INSERT INTO exchange_events VALUES(?,?,?)").run(id,stage,event).changes===1;
      }
      return db.query("UPDATE exchange_events SET outcome=? WHERE job=? AND stage=? AND outcome='intent'")
        .run(event,id,stage).changes===1;
    }),false);
    if(!changed)throw Error("exchange_accounting_unavailable");
  },invoke);
}

export function exchangeStatus(root:string){
  const empty=()=>({reviewReserved:0,promotionReserved:0,unobserved:0,byStage:[] as Array<{stage:string;outcome:string;count:number}>});
  return withDb(root,db=>tx(db,()=>{
    const result=empty();
    const table=(name:string)=>!!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    result.reviewReserved=used(db);
    result.promotionReserved=table("promotion_calls")?promotionUsage(db):0;
    if(table("exchange_events")){
      result.byStage=db.query("SELECT stage,outcome,count(*) AS count FROM exchange_events GROUP BY stage,outcome ORDER BY stage,outcome").all() as typeof result.byStage;
      if(result.byStage.some(row=>!["review","primary","confirmation","guarded_1","guarded_2","canonical"].includes(row.stage)
        || !["intent","denied","returned","discarded","failed"].includes(row.outcome)))throw Error("invalid_exchange_status");
    }
    result.unobserved=result.reviewReserved+result.promotionReserved-result.byStage.reduce((sum,row)=>sum+row.count,0);
    if(result.unobserved<0)throw Error("invalid_exchange_status");
    return result;
  }),false)??empty();
}

// Register after initialization so evidence-only tools need no SQLite import.
onEvidenceRedacted(holdRedactedSources);
