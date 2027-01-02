import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign,createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {verifyDecision} from "../scripts/r4-pr81-owner-gate.mjs";

// Ephemeral in-memory test keys only. No enrolled trust, credentials, reservation or worker.
const sha=b=>createHash("sha256").update(b).digest("hex");
for(const kind of ["typed","canonical"])test(kind+" offline decision validation",()=>{
  const file=join(process.argv[2],"PR81_"+kind.toUpperCase()+"_CAMPAIGN_PREPARATION.json");
  const bytes=readFileSync(file);
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const pem=publicKey.export({type:"spki",format:"pem"});
  const pin=sha(publicKey.export({type:"spki",format:"der"}));
  const base={purpose:"pi-r4-pr81-historical-once-v1",kind,proposalHash:sha(bytes),
    identity:JSON.parse(bytes).identity,accountConfirmed:true,allowanceConfirmed:true,noOverage:true,
    syntheticRetentionAccepted:true,revisionUnattestedAccepted:true,issuedAt:Date.now()-500,expiresAt:Date.now()+30000};
  const message=JSON.stringify(base);
  const signature=sign(null,Buffer.from(message),privateKey);
  const check=(d,s=signature,k=pin)=>verifyDecision(kind,file,d,pem,s,k);
  assert.equal(check(message).identity,base.identity);
  assert.throws(()=>check(message,signature,"0".repeat(64)));
  assert.throws(()=>check(message,Buffer.alloc(64)));
  assert.throws(()=>check(message+" "));
  for(const change of [{expiresAt:1},{issuedAt:Date.now()+60000},{identity:"wrong"},
    {kind:"other"},{allowanceConfirmed:false},{noOverage:false},{accountConfirmed:false},
    {revisionUnattestedAccepted:false},{syntheticRetentionAccepted:false},{extra:true}]){
    const d=JSON.stringify({...base,...change});
    assert.throws(()=>check(d,sign(null,Buffer.from(d),privateKey)));
  }
});
