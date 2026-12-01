// Test-only throwaway Ed25519 keys: never committed or written to disk.
// Synthetic proof stubs model byte custody AFTER Ops verification; these tests
// do not claim Sigstore/publisher/CI authentication or release qualification.
import assert from "node:assert/strict";
import {test} from "node:test";
import {existsSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";
import {buildApplicationAssets} from "./build-application-assets.mjs";
import {readReleaseBuild} from "../../../scripts/lib/read-release-trust.mjs";

import {fixture, hex, json, sdk} from "./application-release-fixture.mjs";

async function selector(f,origin,trust) {
  const result=await build({entryPoints:[join(sdk,"src/application/packaged-assets.ts")],bundle:true,platform:"browser",format:"esm",write:false,
    define:{"import.meta.url":JSON.stringify(origin+"/sdk/application/packaged-assets.js")},
    plugins:[{name:"test-authenticated-build-output",setup(b){
      b.onResolve({filter:/^\.\/packaged-trust\.js$/},()=>({path:"trust",namespace:"fixture"}));
      b.onResolve({filter:/^\.\/asset-pins\.json$/},()=>({path:"pins",namespace:"fixture"}));
      b.onLoad({filter:/.*/,namespace:"fixture"},args=>args.path==="trust"?{contents:trust}:{contents:JSON.stringify(f.pins),loader:"json"});
    }}]});
  return (await import("data:text/javascript;base64,"+Buffer.from(result.outputFiles[0].text).toString("base64"))).packagedApplicationAssets;
}

for(const environment of ["lab","staging","production"])test(`real verifier packages correctly certified ${environment} for web, iOS and Android origins`,async()=>{
  const f=fixture(environment);
  try {
    const result=buildApplicationAssets(f.input,{sdkDirectory:f.dir});
    assert.equal(result.environment,environment);
    const module=join(f.dir,"dist/application/packaged-trust.js");
    const trust=readFileSync(module,"utf8");
    const release=(await import(pathToFileURL(module).href)).appReleaseTrust();
    assert.equal(release.environment,environment);
    for(const origin of ["https://notes.example.test","capacitor://app.tasknotes.dev","https://app.tasknotes.dev"]) {
      const select=await selector(f,origin,trust),assets=select(environment,origin);
      assert.equal(assets.runtime.url,origin+"/sdk/native/runtime.wasm");
      assert.equal(assets.runtime.sha256,f.pins.runtime.sha256);
      assert.equal(assets.release().assetSha256,f.context.context.sha256);
      for(const other of ["lab","staging","production","local"].filter(value=>value!==environment))
        assert.throws(()=>select(other,origin));
      assert.throws(()=>select(environment,"null"));
      assert.throws(()=>select(environment,"https://foreign.example.test"));
    }
    assert.equal(readFileSync(join(f.dir,"dist/native/runtime.wasm")).length,8);
    // The official initializer resolves its Worker relative to its own URL.
    // Test the packaged dist, not just the installed dependency or a source list.
    const initializerUrl=pathToFileURL(join(f.dir,"dist/native/sqlite3.js"));
    const initializer=readFileSync(initializerUrl,"utf8");
    const proxyReference=initializer.match(/new URL\("([^"]*opfs-async-proxy\.js)", import.meta.url\)/);
    assert(proxyReference,"official SQLite Worker URL anchor");
    const proxy=readFileSync(new URL(proxyReference[1],initializerUrl));
    assert.equal(proxy.length,f.pins.sqlite.asyncProxy.bytes);
    assert.equal(hex(proxy),f.pins.sqlite.asyncProxy.sha256);
    const provenance=JSON.parse(readFileSync(join(f.dir,"dist/native/provenance.json")));
    assert.equal(provenance.environment,environment);assert.equal(provenance.verifier.clockOverride,false);
    assert.equal(provenance.handoff.contextSha256,f.receipt.contextSha256);
    assert.deepEqual(provenance.handoff.proof_sha256,f.context.provenance.proof_sha256);
    assert(!JSON.stringify(provenance).includes(f.dir));
  } finally {f.cleanup();}
});

for(const environment of ["lab","staging","production"])test(`shared intake preserves ${environment} custody and pins managed CP origins`,()=>{
  const f=fixture(environment);
  try {
    const handoff=readReleaseBuild(f.contextFile,join(f.dir,"receipt.json"));
    assert(Object.isFrozen(handoff));
    assert.equal(handoff.environment,environment);
    assert.equal(handoff.asset,f.asset);
    assert.equal(handoff.contextSha256,f.receipt.contextSha256);
    assert.equal(handoff.verifierSha256,f.receipt.verifierSha256);
    if(environment!=="lab") {
      for(const origin of ["https://foreign.example.test",environment==="production"?"https://connect-staging.mdbase.dev":"https://connect.mdbase.dev"]) {
        f.context.context.control_plane_origin=origin;f.save();
        assert.throws(()=>readReleaseBuild(f.contextFile,join(f.dir,"receipt.json")),/Release trust build refused/);
      }
    }
  } finally {f.cleanup();}
});

test("staging packaging preserves its distinct CP origin and provenance",()=>{
  const f=fixture("staging");
  try {
    assert.equal(buildApplicationAssets(f.input,{sdkDirectory:f.dir}).environment,"staging");
    const provenance=JSON.parse(readFileSync(join(f.dir,"dist/native/provenance.json")));
    assert.equal(provenance.trust.environment,"staging");
    assert.equal(provenance.trust.cpOrigin,"https://connect-staging.mdbase.dev");
    assert.equal(provenance.trust.sha256,f.context.context.sha256);
    assert.equal(provenance.verifier.clockOverride,false);
  } finally {f.cleanup();}
});

for(const environment of ["staging","production"])
for(const fault of ["missing asset","missing context","missing receipt","missing proof","changed proof","crossed inventory","wrong context digest","wrong asset digest","bad certificate","expired certificate","wrong environment","wrong CP origin","wrong source","wrong origin","wrong verifier","wrong runtime","clock override"])
test(`${environment} refuses ${fault}, preserving old output`,()=>{
  const f=fixture(environment);
  try {
    if(fault==="missing asset")rmSync(f.asset);
    if(fault==="missing context")rmSync(f.contextFile);
    if(fault==="missing receipt")rmSync(join(f.dir,"receipt.json"));
    if(fault==="missing proof")rmSync(join(f.dir,"handoff/image-release-bundle.sigstore.json"));
    if(fault==="changed proof")writeFileSync(join(f.dir,"handoff/image-release-bundle.sigstore.json"),"changed");
    if(fault==="crossed inventory"){
      const path=join(f.dir,"handoff/release-trust-bundle.json"),inventory=JSON.parse(readFileSync(path));
      inventory.publication.runId=999;const bytes=Buffer.from(json(inventory));writeFileSync(path,bytes);
      f.context.provenance.proof_sha256["release-trust-bundle.json"]=hex(bytes);
      const contextBytes=Buffer.from(JSON.stringify(f.context));writeFileSync(f.contextFile,contextBytes);
      f.receipt.contextSha256=hex(contextBytes);writeFileSync(join(f.dir,"receipt.json"),json(f.receipt));
    }
    if(fault==="wrong context digest")writeFileSync(f.contextFile,readFileSync(f.contextFile,"utf8")+"\n");
    if(fault==="wrong asset digest"){f.context.context.sha256="0".repeat(64);f.save();}
    if(fault==="bad certificate"){
      f.payload.policy_keys[0].certificate.signature="0".repeat(128);
      f.context.context.sha256=hex(Buffer.from(json(f.payload)));f.context.provenance.asset_length=Buffer.byteLength(json(f.payload));f.save();
    }
    if(fault==="expired certificate")f.expireCertificate();
    if(fault==="wrong environment"){f.context.context.environment="lab";f.save();}
    if(fault==="wrong CP origin"){f.context.context.control_plane_origin=environment==="staging"?"https://connect.mdbase.dev":"https://connect-staging.mdbase.dev";f.save();}
    if(fault==="wrong source"){f.context.context.source={...f.context.context.source,commit:"d".repeat(40)};f.save();}
    if(fault==="wrong origin"){f.context.context.log_origin="https://wrong.example.test";f.save();}
    if(fault==="wrong verifier"){f.receipt.verifierSha256="0".repeat(64);f.save();}
    if(fault==="wrong runtime")writeFileSync(join(f.dir,"runtime.wasm"),Buffer.alloc(8));
    if(fault==="clock override"){f.receipt.nowMs=Date.now();f.save();}
    assert.throws(()=>buildApplicationAssets(f.input,{sdkDirectory:f.dir}),/SDK application packaging refused/);
    assert.equal(readFileSync(join(f.dir,"dist/application/packaged-trust.js"),"utf8"),"original refusal");
    assert(!existsSync(join(f.dir,"dist/native/runtime.wasm")));
  } finally {f.cleanup();}
});
