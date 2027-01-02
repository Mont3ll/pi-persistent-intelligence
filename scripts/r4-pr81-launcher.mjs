// External operator entrypoint. Never install inside the frozen PR81 consumer.
import {createHash} from "node:crypto";
import {readFileSync,writeFileSync,lstatSync,realpathSync,mkdirSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";

const trust="/home/mel/.pi-r4-pr81-trust";
const gateHash="0fdb3b991fae0739b38293d00cdb04b8568a7a426d0e829b71ee29dbc2f7fc83";
const runtimeHash="11d629cdc05d5af0ed068bed6984836b2d545c94896a982a26fd5e006be26965";
const sha=b=>createHash("sha256").update(b).digest("hex");
function requireTrue(ok){if(!ok)throw Error("launcher_hold");}
function privatePath(path,dir=false){
  const s=lstatSync(path);
  requireTrue(realpathSync(path)===path&&s.uid===process.getuid()&&(s.mode&0o077)===0&&
    (dir?s.isDirectory():s.isFile()&&s.nlink===1&&s.size<=1048576));
}
function read(path){
  privatePath(path);
  return readFileSync(path);
}
const utf8=b=>new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(b);

// The installed CLI supplies these dependencies directly. Offline unit tests
// exercise sequencing with inert stand-ins and no provider or owner files.
export async function dispatchOnce({kind,files,signed,pin,clearance},gate,io){
  requireTrue(kind==="typed"||kind==="canonical");
  const verified=gate.verifyDecision(kind,files.proposal,signed.decision,signed.pem,signed.signature,pin);
  const identity=await gate.preflight(kind,files);
  const now=Date.now();
  const budget=(kind==="typed"?60:206)*30000+120000;
  requireTrue(verified.identity===identity&&clearance.identity===identity&&
    clearance.decisionHash===sha(signed.decision)&&
    clearance.accountChecked===true&&clearance.includedCapacity===true&&
    clearance.purchasesDisabled===true&&clearance.noOverage===true&&
    clearance.registryCustody===true&&clearance.readOnlyAuthApproved===true&&
    Number.isSafeInteger(clearance.checkedAt)&&clearance.checkedAt<=now&&
    now-clearance.checkedAt<=900000&&Number.isSafeInteger(clearance.expiresAt)&&
    clearance.expiresAt>=verified.expiresAt&&verified.expiresAt>now+budget);
  const auth=io.credential(clearance.authFile);
  requireTrue(auth.digest===clearance.authSha256&&Number.isSafeInteger(auth.expires)&&
    auth.expires>now+budget+360000);
  io.claim(identity);
  const result=await gate.runOnce(kind,files,signed,pin,clearance.authFile);
  requireTrue(result.identity===identity&&result.mode==="subscription");
  const receipt={identity,complete:result.complete,sealed:result.sealed,
    reserved:result.reserved,reportedTokens:result.reportedTokens,charges:null};
  io.record(receipt);
  requireTrue(receipt.complete===true&&receipt.sealed===true&&receipt.reserved===(kind==="typed"?60:206));
  return receipt;
}

async function main(args){
  const [action,kind,proposal,inventory,corpus,submission]=args;
  requireTrue((kind==="typed"||kind==="canonical")&&
    ((action==="preflight"&&args.length===5)||(action==="execute-once"&&args.length===6)));
  requireTrue(sha(readFileSync(process.execPath))===runtimeHash);
  const gateURL=new URL("./r4-pr81-owner-gate.mjs",import.meta.url);
  requireTrue(sha(readFileSync(gateURL))===gateHash);
  const gate=await import(gateURL.href);
  const files={proposal,inventory,corpus};
  if(action==="preflight")return {identity:await gate.preflight(kind,files),dispatched:false};
  privatePath(trust,true);
  privatePath(submission,true);
  requireTrue(!submission.startsWith(trust+"/")&&submission!==trust&&!trust.startsWith(submission+"/"));
  const pin=utf8(read(join(trust,"owner.spki.sha256"))).trim();
  requireTrue(/^[0-9a-f]{64}$/.test(pin));
  const clearance=JSON.parse(utf8(read(join(trust,kind+".clearance.json"))));
  const signed={decision:utf8(read(join(submission,"decision.json"))),
    pem:utf8(read(join(submission,"owner.pem"))),signature:read(join(submission,"decision.sig"))};
  let dir;
  const save=(name,data)=>writeFileSync(join(dir,name),data,{mode:0o600,flag:"wx"});
  return dispatchOnce({kind,files,signed,pin,clearance},gate,{
    credential(path){
      const bytes=read(path);
      const entry=JSON.parse(utf8(bytes))["openai-codex"];
      requireTrue(entry.type==="oauth"&&typeof entry.access==="string"&&entry.access.length>0&&
        typeof entry.refresh==="string"&&entry.refresh.length>0);
      return {digest:sha(bytes),expires:entry.expires};
    },
    claim(identity){
      dir=join(trust,identity);
      mkdirSync(dir,{mode:0o700});
      save("decision.json",signed.decision);
      save("decision.sig",signed.signature);
      save("proposal.json",readFileSync(proposal));
      save("audit.json",JSON.stringify({identity,kind,pin,checkedAt:clearance.checkedAt,
        launcherHash:sha(readFileSync(fileURLToPath(import.meta.url))),gateHash,runtimeHash}));
    },
    record(summary){save("receipt.json",JSON.stringify(summary));}
  });
}

if(process.argv[1]&&pathToFileURL(realpathSync(process.argv[1])).href===import.meta.url){
  try{console.log(JSON.stringify(await main(process.argv.slice(2))));}
  catch{console.error("launcher_hold: preserve custody and inspect any existing reservation before further action");process.exitCode=1;}
}
