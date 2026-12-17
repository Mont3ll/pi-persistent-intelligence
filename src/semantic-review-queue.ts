import {createHash} from "node:crypto";
import {closeSync,existsSync,lstatSync,mkdirSync,openSync,realpathSync} from "node:fs";
import {join} from "node:path";
import {loadConfig} from "./config";
import {ensureMemoryDirs} from "./paths";
import {scanSecrets,shouldBlockPersistence} from "./secret-scanner";
import {readEvidenceRecords} from "./evidence";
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
export function enqueueTypedReview(root:string,original:OriginalTurn,projectId:string,now:string):"queued"|"existing"|"held"|"full"{
 if(!typedReviewEnabled(root)||!safeId(original.sessionId)||original.sessionId==="current-session"||original.sessionId==="unknown"
  ||!safeId(original.turnId)||!safeId(projectId)||!original.text.trim()||original.text.length>32000
  ||isSyntheticCaptureContext(original.text)||scanSecrets(original.text).findings.length!==0
  ||sourceBlocked(root,original))return "held";
 const sourceHash=digest(original.text),id=jobId(original.sessionId,original.turnId,sourceHash,projectId);
 return withDb<"queued"|"existing"|"held"|"full">(root,db=>tx(db,()=>{
  const old=rows(db,"SELECT * FROM jobs WHERE sessionId=? AND turnId=? AND projectId=?",original.sessionId,original.turnId,projectId)[0];
  if(old)return old.id===id?"existing":"held";
  if((db.query("SELECT COUNT(*) AS n FROM jobs").get() as {n:number}).n>=10000)return "full";
  db.query("INSERT INTO jobs(id,sessionId,turnId,sourceHash,projectId,state,reason,createdAt) VALUES(?,?,?,?,?,'pending','awaiting_source',?)")
   .run(id,original.sessionId,original.turnId,sourceHash,projectId,now);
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
 const {root,projectId,adapter,stillApproved}=options;
 if(!limit(root)||!stillApproved())return "disabled";
 const pending=withDb(root,db=>rows(db,"SELECT * FROM jobs WHERE state='pending' AND projectId=? ORDER BY checks,createdAt,id LIMIT 32",projectId),false)??[];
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
   try{raw=await adapter.assess(req);}catch{finish("failed","assessor_unavailable");return "failed";}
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
