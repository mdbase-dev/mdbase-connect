// Test-only throwaway Ed25519 keys: never committed or written to disk.
// Synthetic proof stubs model byte custody AFTER Ops verification; these tests
// do not claim Sigstore/publisher/CI authentication or release qualification.
import assert from "node:assert/strict";
import {createHash, generateKeyPairSync, sign} from "node:crypto";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

export const sdk=fileURLToPath(new URL("..",import.meta.url));
const verifier=resolve(process.env.MDBN_TRUST_VERIFIER ?? join(sdk,"../../target/debug/mdbn-trust"));
const sha=b=>createHash("sha256").update(b).digest();
export const hex=b=>sha(b).toString("hex");
const sorted=v=>Array.isArray(v)?v.map(sorted):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
export const json=v=>JSON.stringify(sorted(v));
const cborBuild=await build({entryPoints:[join(sdk,"src/cbor.ts")],bundle:true,platform:"node",format:"esm",write:false});
const {encode}=await import("data:text/javascript;base64,"+Buffer.from(cborBuild.outputFiles[0].text).toString("base64"));
const publicBytes=key=>key.export({format:"der",type:"spki"}).subarray(-32);

export function fixture(environment="production") {
  assert(existsSync(verifier),"Build the real mdbn-trust verifier first (or set MDBN_TRUST_VERIFIER)");
  const dir=mkdtempSync(join(sdk,".production-application-test-"));
  const root=generateKeyPairSync("ed25519"),policy=generateKeyPairSync("ed25519");
  const rootPk=publicBytes(root.publicKey),policyPk=publicBytes(policy.publicKey);
  const rootId=sha(rootPk).subarray(0,16),policyId=sha(policyPk).subarray(0,16);
  const now=Date.now()-1000,before=now-60_000,after=now+3_600_000;
  const tag=Buffer.from("mdbase/v1/cp-cert");
  const digest=sha(Buffer.concat([Buffer.from([tag.length]),tag,encode(new Map([[0,policyPk],[1,before],[2,after],[3,rootId]]))]));
  const payload={schema_version:1,environment,control_plane_origin:environment==="production"?"https://connect.mdbase.dev":environment==="staging"?"https://connect-staging.mdbase.dev":"https://connect-lab.mdbase.dev",log_origin:"https://log.example.test",issued_at:now,
    source:{repository:"mdbase-dev/mdbase-connect",commit:"a".repeat(40),version:"0.0.0-synthetic"},
    roots:[{key_id:rootId.toString("hex"),public_key:rootPk.toString("hex")}],
    policy_keys:[{key_id:policyId.toString("hex"),certificate:{policy_public_key:policyPk.toString("hex"),not_before:before,not_after:after,root_key_id:rootId.toString("hex"),signature:sign(null,digest,root.privateKey).toString("hex")}}]};
  const runtime=Buffer.from([0,97,115,109,1,0,0,0]);
  const pins=JSON.parse(readFileSync(join(sdk,"src/application/asset-pins.json"),"utf8"));
  pins.runtime={sha256:hex(runtime),bytes:runtime.length,maxBytes:runtime.length};
  const context={schema_version:1,kind:"mdbase-next-build-trust-context",
    context:{environment,control_plane_origin:payload.control_plane_origin,log_origin:payload.log_origin,sha256:hex(Buffer.from(json(payload))),source:payload.source},
    provenance:{asset_path:`next-trust/${environment}.json`,asset_length:Buffer.byteLength(json(payload)),proof_sha256:{},
      image_publication:{run_id:1,run_attempt:1},trust_publication:{run_id:2,run_attempt:1,publisher_commit:"c".repeat(40)},publisher_qualification:{run_id:3,run_attempt:1}}};
  const receipt={schema:"mdbn-sdk/application-build/1",contextSha256:"",verifierSha256:hex(readFileSync(verifier)),verifierSourceCommit:"b".repeat(40)};
  mkdirSync(join(dir,"src/application"),{recursive:true});mkdirSync(join(dir,"dist/application"),{recursive:true});
  mkdirSync(join(dir,"handoff/next-trust"),{recursive:true});
  writeFileSync(join(dir,"src/application/asset-pins.json"),JSON.stringify(pins));
  writeFileSync(join(dir,"package.json"),'{"type":"module"}');
  writeFileSync(join(dir,"package-lock.json"),readFileSync(join(sdk,"package-lock.json")));
  symlinkSync(join(sdk,"node_modules"),join(dir,"node_modules"),"dir");
  writeFileSync(join(dir,"dist/application/packaged-trust.js"),"original refusal");
  writeFileSync(join(dir,"runtime.wasm"),runtime);
  const input=join(dir,"input.json"),contextFile=join(dir,`handoff/next-trust/${environment}-context.json`),asset=join(dir,"handoff",context.provenance.asset_path);
  writeFileSync(input,JSON.stringify({context:contextFile,native:"runtime.wasm",verifier,receipt:"receipt.json"}));
  const save=()=>{
    const c=context.context,p=context.provenance;
    const image=Buffer.from(json({...c.source,publication:{runId:p.image_publication.run_id,runAttempt:p.image_publication.run_attempt}}));
    const inventory={schemaVersion:1,kind:"mdbase-release-trust-bundle",...c.source,
      imageBundle:{path:"image-release-bundle.json",length:image.length,sha256:hex(image),publicationRunId:p.image_publication.run_id,publicationRunAttempt:p.image_publication.run_attempt},
      publication:{workflow:"publish-images.yml",runId:p.trust_publication.run_id,runAttempt:p.trust_publication.run_attempt,publisherCommit:p.trust_publication.publisher_commit},
      qualification:{workflow:"server-ci.yml",runId:p.publisher_qualification.run_id,runAttempt:p.publisher_qualification.run_attempt},
      trustAssets:[{path:p.asset_path,length:p.asset_length,sha256:c.sha256,environment:c.environment,controlPlaneOrigin:c.control_plane_origin,logOrigin:c.log_origin,source:c.source}]};
    const proofs={"release-trust-bundle.json":Buffer.from(json(inventory)),"image-release-bundle.json":image,
      "release-trust-bundle.sigstore.json":Buffer.from('{"testOnly":"trust proof stub"}'),"image-release-bundle.sigstore.json":Buffer.from('{"testOnly":"image proof stub"}')};
    for(const [name,bytes] of Object.entries(proofs)){writeFileSync(join(dir,"handoff",name),bytes);p.proof_sha256[name]=hex(bytes);}
    const bytes=Buffer.from(JSON.stringify(sorted(context),null,2)+"\n");receipt.contextSha256=hex(bytes);
    writeFileSync(contextFile,bytes);writeFileSync(asset,json(payload));writeFileSync(join(dir,"receipt.json"),json(receipt));
  };
  save();
  const expireCertificate=()=>{
    const certificate=payload.policy_keys[0].certificate;
    certificate.not_before=now-180_000;certificate.not_after=now-120_000;
    const expired=sha(Buffer.concat([Buffer.from([tag.length]),tag,encode(new Map([[0,policyPk],[1,certificate.not_before],[2,certificate.not_after],[3,rootId]]))]));
    certificate.signature=sign(null,expired,root.privateKey).toString("hex");
    context.context.sha256=hex(Buffer.from(json(payload)));context.provenance.asset_length=Buffer.byteLength(json(payload));save();
  };
  return {dir,input,asset,contextFile,payload,context,receipt,pins,save,expireCertificate,cleanup:()=>rmSync(dir,{recursive:true,force:true})};
}
