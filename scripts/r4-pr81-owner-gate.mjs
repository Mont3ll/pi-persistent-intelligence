// External to the frozen PR81 consumer. No CLI, signing, credential discovery or automatic execution.
import {createHash,createPublicKey,verify} from "node:crypto";
import {readFileSync,lstatSync,readdirSync,readlinkSync,realpathSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
const hash=b=>createHash("sha256").update(b).digest("hex");
const encode=JSON.stringify;
const root="/home/mel/pi-r4-pr81-evaluation-f5d4101/consumer";
const inventory="9056885c4aec639ed636cb55d086adf8056da25adad03e01ba933ca69c381574";
const pins={
  typed:"3e8e245c71bf33b12f05ea9ef23f6af6d7f1e934753674c73f785e61b1409584",
  canonical:"21e5184af32877fc1ee4285a0437240c193765e0a51328e3c51bb38d1aef3bd1"
};
function check(ok){if(!ok)throw Error("campaign_precondition_failed");}

export function checkInventory(file){
  const bytes=readFileSync(file);
  check(hash(bytes)===inventory);
  const rows=bytes.toString().trimEnd().split("\n").map(x=>JSON.parse(x));
  const pending=new Map(),roots=new Set([root]);
  for(const r of rows){
    const nix=r.scope==="runtime-nix-closure";
    if(nix)roots.add(r.path.split("/").slice(0,4).join("/"));
    const path=nix?r.path:join(root,r.path);
    check(!pending.has(path));
    pending.set(path,r);
  }
  function visit(dir){
    for(const name of readdirSync(dir)){
      const path=join(dir,name),r=pending.get(path),st=lstatSync(path);
      check(r&&pending.delete(path)&&(st.mode&0o7777)===Number(r.mode));
      if(r.type==="directory"){check(st.isDirectory());visit(path);}
      else if(r.type==="symlink")check(st.isSymbolicLink()&&readlinkSync(path)===r.target&&realpathSync(path)===r.resolved);
      else check(r.type==="file"&&st.isFile()&&st.size===r.bytes&&hash(readFileSync(path))===r.sha256);
    }
  }
  for(const dir of roots){check(realpathSync(dir)===dir);visit(dir);}
  check(pending.size===0);
  return rows.length;
}

function proposal(kind,file){
  const bytes=readFileSync(file);
  check(Object.hasOwn(pins,kind)&&hash(bytes)===pins[kind]);
  const p=JSON.parse(bytes.toString());
  check(hash(encode(p.manifest))===p.identity&&p.limits.dependencyManifest===inventory);
  return p;
}

// Trusted launcher supplies the independently enrolled SPKI fingerprint.
// Never derive the trusted pin from the submitted approval bundle.
export function verifyDecision(kind,file,decision,pem,signature,trustedPin){
  const p=proposal(kind,file);
  const key=createPublicKey(pem);
  check(key.asymmetricKeyType==="ed25519"&&hash(key.export({type:"spki",format:"der"}))===trustedPin);
  const {issuedAt,expiresAt}=JSON.parse(decision);
  const expected={purpose:"pi-r4-pr81-historical-once-v1",kind,proposalHash:pins[kind],
    identity:p.identity,accountConfirmed:true,allowanceConfirmed:true,noOverage:true,
    syntheticRetentionAccepted:true,revisionUnattestedAccepted:true,issuedAt,expiresAt};
  check(typeof decision==="string"&&decision===encode(expected)&&Buffer.isBuffer(signature)&&
    verify(null,Buffer.from(decision),key,signature));
  const now=Date.now();
  check(Number.isSafeInteger(issuedAt)&&Number.isSafeInteger(expiresAt)&&issuedAt<=now&&now<expiresAt);
  return {identity:p.identity,expiresAt};
}

async function prepared(kind,files){
  const p=proposal(kind,files.proposal);
  check(realpathSync(process.execPath)===p.manifest.runtime&&hash(readFileSync(process.execPath))===p.manifest.runtimeHash);
  checkInventory(files.inventory);
  const src=pathToFileURL(join(root,"node_modules/pi-persistent-intelligence/src")+"/").href;
  const api=await import(src+"semantic-campaign.ts");
  const history=await import(src+"semantic-historical-regression.ts");
  const raw=readFileSync(files.corpus,"utf8");
  const h=history.prepareHistoricalRegression(kind,raw,p.corpusHash);
  check(h.scoringManifest===p.limits.scoringManifest&&h.reference.plan===p.plan);
  const registry=p.limits.registry;
  const st=lstatSync(registry);
  check(st.isDirectory()&&st.uid===process.getuid()&&(st.mode&0o7777)===0o700&&
    realpathSync(registry)===registry&&!readdirSync(registry).length);
  const actual=api.campaignManifest(h.cases,p.limits);
  check(actual.identity===p.identity&&encode(actual.manifest)===encode(p.manifest));
  return {api,p,cases:h.cases};
}

export async function preflight(kind,files){
  return (await prepared(kind,files)).p.identity;
}

// Call only from a separately reviewed trusted launcher after independent account,
// no-overage, credential lifetime and registry custody checks. No retry.
export async function runOnce(kind,paths,signed,trustedPin,authFile){
  const files={proposal:paths.proposal,inventory:paths.inventory,corpus:paths.corpus};
  const {api,p,cases}=await prepared(kind,files);
  const verified=verifyDecision(kind,files.proposal,signed.decision,signed.pem,signed.signature,trustedPin);
  check(verified.identity===p.identity);
  try{
    return api.executeCampaign(cases,p.limits,{...verified,mode:"subscription",
      reviewedSynthetic:true,includedOnly:true,allowanceConfirmed:true},authFile);
  }finally{checkInventory(files.inventory);}
}
