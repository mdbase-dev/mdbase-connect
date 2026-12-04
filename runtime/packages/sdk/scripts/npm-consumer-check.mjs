// Fresh npm consumers of the normal SDK pack. Neither an installed SDK nor
// cached pacote metadata may hide a relative transitive file dependency bug.
// Requires the normal canonical SDK build first. Local heavy check, not npm test.
import assert from "node:assert/strict";
import {execFile, execFileSync} from "node:child_process";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
import {promisify} from "node:util";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const sdk=fileURLToPath(new URL("..",import.meta.url));
const root=mkdtempSync(join(sdk,".npm-consumer-"));
const run=(args,cwd)=>execFileSync(process.execPath,[...args],{cwd,stdio:"inherit"});
const npm = promisify(execFile);
const protocol = "@mdbase-dev/connect-protocol";
const protocolArchive = process.argv[2];
let fixture;
try {
  const [{filename}]=JSON.parse(execFileSync("npm",["pack","--json","--ignore-scripts","--pack-destination",root],{cwd:sdk,encoding:"utf8"}));
  const archive = join(root, filename);
  const manifest = JSON.parse(execFileSync("tar", ["-xOf", archive, "package/package.json"]));
  const version = manifest.dependencies[protocol];
  assert.match(version, /^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/);
  assert(!manifest.bundleDependencies?.includes(protocol));
  let registry = "https://registry.npmjs.org/";
  if (protocolArchive) {
    // The real candidate is still unpublished. Serve its qualified tarball through
    // the same scoped registry resolution npm will use after publication.
    const bytes = readFileSync(protocolArchive);
    const packed = JSON.parse(execFileSync("tar", ["-xOf", protocolArchive, "package/package.json"]));
    assert.equal(packed.name, protocol);
    assert.equal(packed.version, version);
    fixture = createServer((request, response) => {
      if (request.url === "/protocol.tgz") return response.end(bytes);
      if (decodeURIComponent(request.url) !== "/" + protocol) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ name: protocol, "dist-tags": { staging: version }, versions: {
        [version]: { ...packed, dist: { tarball: registry + "protocol.tgz",
          integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") } }
      } }));
    });
    await new Promise(done => fixture.listen(0, "127.0.0.1", done));
    registry = "http://127.0.0.1:" + fixture.address().port + "/";
  }
  for(const directProtocol of [false,true]) {
    const consumer=join(root,directProtocol?"root-protocol":"sdk-only");mkdirSync(consumer);
    const dependencies={"@mdbase-dev/sdk":"file:"+archive};
    if (directProtocol) dependencies[protocol] = version;
    writeFileSync(join(consumer, ".npmrc"), "@mdbase-dev:registry=" + registry + "\n");
    writeFileSync(join(consumer,"package.json"),JSON.stringify({name:"npm-sdk-consumer",private:true,type:"module",dependencies}));
    await npm("npm", ["install","--package-lock-only","--ignore-scripts","--no-audit","--no-fund","--cache",join(consumer,"lock-cache")], { cwd: consumer });
    assert(!existsSync(join(consumer,"node_modules")),"lock generation must not preinstall SDK metadata");
    const cache=join(consumer,"empty-ci-cache");assert(!existsSync(cache),"ci cache starts empty");
    await npm("npm", ["ci","--ignore-scripts","--no-audit","--no-fund","--cache",cache], { cwd: consumer });
    const installed = JSON.parse(readFileSync(join(consumer, "node_modules", protocol, "package.json")));
    assert.equal(installed.version, version);
    assert.equal(installed.name, protocol);
    writeFileSync(join(consumer,"intake.ts"),'import {createMdbase} from "@mdbase-dev/sdk";\nimport {MdbaseAppGrants} from "@mdbase-dev/sdk/app-grant";\nexport const grants: typeof MdbaseAppGrants = MdbaseAppGrants;\nimport {createApplicationFixture} from "@mdbase-dev/sdk/testing";\nexport const entry: typeof createMdbase = createMdbase;\nexport const fixture: typeof createApplicationFixture = createApplicationFixture;\n');
    writeFileSync(join(consumer,"tsconfig.json"),JSON.stringify({compilerOptions:{target:"ES2022",module:"NodeNext",moduleResolution:"NodeNext",strict:true,exactOptionalPropertyTypes:true,noUncheckedIndexedAccess:true,skipLibCheck:false,noEmit:true},include:["intake.ts"]}));
    run([join(sdk,"node_modules/typescript/bin/tsc"),"-p","tsconfig.json"],consumer);
    run(["--input-type=module","-e",'import {createMdbase} from "@mdbase-dev/sdk";import {createApplicationFixture} from "@mdbase-dev/sdk/testing";if(typeof createMdbase!=="function"||typeof createApplicationFixture!=="function")throw Error("public imports");'],consumer);
  }
  console.log("npm consumer ok: empty install roots and empty ci caches; exact registry protocol; strict public declarations/imports");
} finally { fixture?.close(); rmSync(root,{recursive:true,force:true});}
