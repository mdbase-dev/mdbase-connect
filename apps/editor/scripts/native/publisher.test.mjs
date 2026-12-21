// Public data and transport doubles; no deployment or credentials.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, cp, readFile, readdir, mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { parse } from 'yaml';
import { assertDispatch, assertCheckout, assertAncestor, deploymentFor } from './refs.mjs';
import { assertUnifiedSdk, loadOriginals, productionPin, compareInstalled, protectedHashes } from './originals.mjs';
import { authenticateProduction, publisher, stagingArchive } from './authentication.mjs';
import { prepareInstall, productionSdkTargets } from './install-inputs.mjs';
import { capturePrevious, crawlConcurrency, rollback } from './rollback.mjs';
import { assertArtifactMetadata, assertArtifactRun, assertArtifactDirectory } from './artifact.mjs';
import { inventoryDirectory } from './native-publish-bytes.mjs';
import { sourcePolicy, assertHostingSource, verifyHosting, verifyPublication, DEPLOYMENT_VERIFY_MS, ALIAS_SETTLE_MS } from './hosting.mjs';
import { assertBuiltManifest, CAPTURE_DELAYS, captureDeployment, createReceipt } from './publisher.mjs';
const repoRoot=fileURLToPath(new URL('../../../../',import.meta.url));
const hashes={EDITOR_TRUST_ASSET_SHA256:'7912e40838213e60b65848350d319a48019021317b112e3326429b250f0133d7'};
const source='a'.repeat(40),tree='b'.repeat(40),origin='https://editor-staging.mdbase.dev';
const uuid='12345678-1234-4234-8234-123456789abc';
const env={TARGET:'staging',SOURCE_SHA:source,GITHUB_SHA:tree,GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch'};
const expected={id:'10',digest:'sha256:'+'c'.repeat(64),repository:'mdbase-dev/mdbase-connect',repositoryId:'20',run:'30',attempt:'1',event:'workflow_dispatch',ref:env.GITHUB_REF,workflowSha:tree,source,tree,target:'staging'};
const metadata={id:10,expired:false,digest:expected.digest,name:'editor-native-build-staging-30-1',workflow_run:{id:30,head_sha:tree,head_repository_id:20}};
const run={id:30,head_sha:tree,run_attempt:1,event:expected.event,head_branch:'main',path:'.github/workflows/editor-pages.yml',repository:{id:20,full_name:expected.repository}};
const deployment={id:uuid,url:'https://12345678.mdbase-editor.pages.dev',sourceSha:source,pagesBranch:'staging'};
const sha=b=>createHash('sha256').update(b).digest('hex');
// Test data only: production code reads the candidate commit's blobs (sourcePolicy).
const policy=Object.freeze({'_headers':await readFile(join(repoRoot,'apps/editor/public/_headers')),'_redirects':await readFile(join(repoRoot,'apps/editor/public/_redirects'))});
const headersPolicy=policy._headers.toString('utf8');

it('admits an exact clean ancestor even when main and the dispatch SHA move ahead',async()=>{
 const root=await mkdtemp(join(tmpdir(),'editor-ancestry-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 try {
  git('init');git('config','user.email','test@example.invalid');git('config','user.name','Test');
  git('commit','--allow-empty','-m','source');const sha=git('rev-parse','HEAD');
  git('commit','--allow-empty','-m','main advanced');git('update-ref','refs/remotes/origin/main','HEAD');
  git('checkout','--detach',sha);
  const binding=assertDispatch({...env,SOURCE_SHA:sha});
  assert.equal(assertCheckout(binding,root).sha,sha);
  git('checkout','--orphan','unrelated');git('commit','--allow-empty','-m','not main');
  const other=git('rev-parse','HEAD');
  assert.throws(()=>assertCheckout({...binding,sha:other},root),/ancestor/);
  assert.throws(()=>assertAncestor({...binding,sha:other},root),/ancestor/);
  for(const patch of [{SOURCE_SHA:'abcd'},{GITHUB_EVENT_NAME:'push'},{GITHUB_REF:'refs/tags/v1'},{TARGET:'lab'}])assert.throws(()=>assertDispatch({...env,...patch}));
 }finally{await rm(root,{recursive:true,force:true});}
});
// The fixture follows the committed pin's signer: a legacy original takes the
// protocol from a committed file, a unified one takes it (like the UI) from npm
// at the SDK's release version. npm members are local stand-ins whose integrity
// replaces the frozen lock's, served by `fetchImpl` and recorded by `authenticateNpm`.
async function originalsFixture() {
 const root=await mkdtemp(join(tmpdir(),'editor-originals-')),app=join(root,'apps/editor');
 await mkdir(app,{recursive:true});
 await cp(join(repoRoot,'apps/editor/vendor'),join(app,'vendor'),{recursive:true});
 await cp(join(repoRoot,'config'),join(root,'config'),{recursive:true});
 const pkg=JSON.parse(await readFile(join(repoRoot,'apps/editor/package.json'),'utf8'));
 await writeFile(join(app,'package.json'),JSON.stringify(pkg));
 let lock=await readFile(join(repoRoot,'pnpm-lock.yaml'),'utf8');
 const productionPath='apps/editor/'+pkg.dependencies['@mdbase-dev/sdk'].slice('file:'.length);
 for(const target of productionSdkTargets(lock,productionPath)) {
  if(target.manifest==='apps/editor/package.json')continue;
  await mkdir(join(root,dirname(target.manifest)),{recursive:true});
  await cp(join(repoRoot,target.manifest),join(root,target.manifest));
 }
 const npm=new Map();
 const npmMember=async name=>{
  const version=pkg.dependencies[name],dir=join(root,'npm',name.split('/')[1],'package');
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'package.json'),JSON.stringify({name,version}));
  await writeFile(join(dir,'index.js'),'export const value=1;');
  const bytes=execFileSync('tar',['-czf','-','-C',dirname(dir),'package']);
  const integrity='sha512-'+createHash('sha512').update(bytes).digest('base64');
  const entry=lock.split(`\n  '${name}@${version}':\n`)[1].split(/\n  [^ ]/)[0];
  lock=lock.replace(entry,entry.replace(/sha512-[A-Za-z0-9+/]+=*/,integrity));
  npm.set(`https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`,bytes);
  return bytes;
 };
 const ui=await npmMember('@mdbase-dev/ui');
 const protocolSpec=pkg.dependencies['@mdbase-dev/connect-protocol'];
 const protocol=protocolSpec.startsWith('file:')?await readFile(join(app,protocolSpec.slice('file:'.length))):await npmMember('@mdbase-dev/connect-protocol');
 await writeFile(join(root,'pnpm-lock.yaml'),lock);
 for(const [name,bytes] of [['@mdbase-dev/sdk',(await productionPin(root)).bytes],['@mdbase-dev/ui',ui],['@mdbase-dev/connect-protocol',protocol]]) {
  const installed=join(app,'node_modules',name);await mkdir(installed,{recursive:true});
  execFileSync('tar',['-xzf','-','--strip-components=1','-C',installed],{input:bytes});
 }
 const authenticated=[];
 const fetchImpl=async url=>{assert.ok(npm.has(url),'unexpected fetch '+url);return new Response(npm.get(url));};
 const authenticateNpm=async(name,integrity,value)=>{authenticated.push([name,integrity,value.publication.workflow]);return {kind:'test-double',name};};
 const options={target:'production',repoRoot:root,hashes,fetchImpl,authenticateNpm,
  authenticate:async()=>({kind:'test-double'})};
 return {root,app,options,ui,protocol,authenticated};
}
it('binds current repin metadata, frozen SDK/UI/protocol pins and every installed original member',async()=>{
 const f=await originalsFixture();
 try {
  const plan=await loadOriginals({...f.options,installed:true});
  assert.equal(plan.release.assetSha256,hashes.EDITOR_TRUST_ASSET_SHA256);
  assert.throws(()=>protectedHashes({}),/EDITOR_TRUST/);
  await assert.rejects(loadOriginals({...f.options,hashes:{EDITOR_TRUST_ASSET_SHA256:'0'.repeat(64)}}),/protected trust hash/);
  const {pin}=await productionPin(f.root);
  await writeFile(join(f.app,'vendor',pin.artifact),'wrong archive');
  await assert.rejects(loadOriginals(f.options),/committed SDK archive mismatch/);
  await cp(join(repoRoot,'apps/editor/vendor',pin.artifact),join(f.app,'vendor',pin.artifact));
  const path=join(f.app,'node_modules/@mdbase-dev/ui/index.js');
  await writeFile(path,'changed');
  await assert.rejects(compareInstalled(f.root,plan.archives,{fetchImpl:f.options.fetchImpl}),/ALL installed/);
  await rm(path);await assert.rejects(compareInstalled(f.root,plan.archives,{fetchImpl:f.options.fetchImpl}),/ALL installed/);
  await writeFile(path,'export const value=1;');await writeFile(join(f.app,'node_modules/@mdbase-dev/ui/extra'),'extra');
  await assert.rejects(compareInstalled(f.root,plan.archives,{fetchImpl:f.options.fetchImpl}),/ALL installed/);
  await assert.rejects(loadOriginals({...f.options,fetchImpl:async url=>url.includes('/@mdbase-dev/ui/')?new Response('wrong UI'):f.options.fetchImpl(url)}),/UI registry archive integrity/);
 }finally{await rm(f.root,{recursive:true,force:true});}
});
// The committed pin is the bytes under test; each signer shape is exercised
// explicitly so neither path depends on which publisher signed the committed pin.
const signers=pin=>({
 legacy:{...pin,publication:{...pin.publication,workflow:'.github/workflows/publish-sdk-npm.yml',ref:'refs/heads/main'}},
 unified:{...pin,bundledDependencies:[],publication:{...pin.publication,workflow:'.github/workflows/publish-npm.yml',ref:'refs/tags/v'+pin.version}}});
it('checks exact npm integrity and authenticated publisher source before accepting the production archive',async()=>{
 const {pin:committed,bytes}=await productionPin(repoRoot);
 for(const [shape,pin] of Object.entries(signers(committed))) {
  const workflow=pin.publication.workflow.split('/').at(-1),identity=`https://github.com/mdbase-dev/mdbase-connect/.github/workflows/${workflow}@${pin.publication.ref}`;
  const record=shape==='unified'?{mdbaseRelease:{commit:pin.sourceCommit,candidate:pin.version+'-rc.2'}}:{};
  const entry=extra=>async()=>Response.json({name:'@mdbase-dev/sdk',version:pin.version,dist:{integrity:pin.sri},...record,...extra});
  const options={fetchImpl:entry(),
   prove:async(name,baseline)=>{assert.equal(name,'@mdbase-dev/sdk');assert.equal(baseline.workflow,workflow);return {commit:pin.sourceCommit,identity};}};
  await authenticateProduction(pin,bytes,options);
  await assert.rejects(authenticateProduction(pin,Buffer.from('wrong'),options),/integrity/,shape);
  await assert.rejects(authenticateProduction(pin,bytes,{...options,prove:async()=>({commit:source,identity})}),/source mismatch/,shape);
  await assert.rejects(authenticateProduction(pin,bytes,{...options,prove:async()=>({commit:pin.sourceCommit,identity:identity.replace(workflow,'other.yml')})}),/source mismatch/,shape);
  await assert.rejects(authenticateProduction(pin,bytes,{...options,prove:async()=>{throw Error('bad certificate');}}),/certificate/,shape);
  if(shape==='unified') {
   await assert.rejects(authenticateProduction(pin,bytes,{...options,fetchImpl:entry({mdbaseRelease:undefined})}),/unified release record mismatch/);
   await assert.rejects(authenticateProduction(pin,bytes,{...options,fetchImpl:entry({mdbaseRelease:{commit:source,candidate:pin.version+'-rc.2'}})}),/unified release record mismatch/);
  }
 }
});
it('pins staging to the production version and verifies both release digests and the repository/workflow/source attestation',async()=>{
 const {pin:committed}=await productionPin(repoRoot),bytes=Buffer.from('staging'),proof=Buffer.from('{}');
 const prefix=`https://github.com/mdbase-dev/mdbase-connect/releases/download/sdk-v${committed.version}/`;
 const release={tag_name:'sdk-v'+committed.version,prerelease:committed.version.includes('-'),draft:false,assets:[
  {name:'sdk-staging.tgz',digest:'sha256:'+sha(bytes),browser_download_url:prefix+'sdk-staging.tgz'},
  {name:'sdk-staging.tgz.sigstore.json',digest:'sha256:'+sha(proof),browser_download_url:prefix+'sdk-staging.tgz.sigstore.json'}]};
 for(const [shape,pin] of Object.entries(signers(committed))) {
  let called=false;
  const options={token:'',fetchImpl:async url=>url.includes('api.github.com')?Response.json(release):new Response(url.endsWith('.json')?proof:bytes),
   run:(command,args)=>{called=true;assert.equal(command,'gh');assert.ok(args.includes('--bundle'));assert.ok(args.includes(pin.sourceCommit));
    assert.equal(args[args.indexOf('--signer-workflow')+1],'mdbase-dev/mdbase-connect/'+pin.publication.workflow,shape);
    assert.equal(args[args.indexOf('--source-ref')+1],pin.publication.ref,shape);}};
  assert.equal((await stagingArchive(pin,options)).authentication.sha256,sha(bytes));assert.equal(called,true);
  await assert.rejects(stagingArchive(pin,{...options,fetchImpl:async url=>url.includes('api.github.com')?Response.json(release):new Response('wrong')}),/digest mismatch/);
  await assert.rejects(stagingArchive(pin,{...options,run:()=>{throw Error('invalid signature');}}),/attestation verification failed/);
 }
});
it('derives the staging frozen install without changing any other dependency',async()=>{
 const f=await originalsFixture();
 try {
  const plan={target:'staging',sdkTrust:await loadOriginals(f.options)};
  const originalLock=await readFile(join(f.root,'pnpm-lock.yaml'),'utf8');
  const targets=productionSdkTargets(originalLock,plan.sdkTrust.production.path);
  assert.ok(targets.some(t=>t.importer==='apps/editor' && t.section==='dependencies'));
  assert.ok(targets.some(t=>t.importer==='packages/app-ui' && t.section==='devDependencies'));
  assert.ok(targets.some(t=>t.importer==='services/mcp' && t.section==='dependencies'));
  const originalManifests=new Map();
  for(const manifest of new Set(targets.map(t=>t.manifest)))
   originalManifests.set(manifest,JSON.parse(await readFile(join(f.root,manifest),'utf8')));
  const bytes=Buffer.from('authenticated staging archive');
  plan.sdkTrust.archives.sdk={path:'https://example.invalid/sdk-staging.tgz',sha256:sha(bytes),sri:'sha512-staging'};
  await prepareInstall(plan,f.root,async()=>new Response(bytes));
  const lock=await readFile(join(f.root,'pnpm-lock.yaml'),'utf8');
  assert.ok(lock.includes('sha512-staging'));
  const parsed=parse(lock),vendored=parsed.packages['@mdbase-dev/sdk-staging@file:apps/editor/vendor/sdk-staging.tgz'];
  assert.equal(vendored.resolution.integrity,'sha512-staging');
  for(const [key,entry] of Object.entries(parsed.packages))if(key!=='@mdbase-dev/sdk-staging@file:apps/editor/vendor/sdk-staging.tgz')
   assert.notEqual(entry.resolution.integrity,'sha512-staging',key);
  const stagingPath='file:apps/editor/vendor/sdk-staging.tgz',alias='@mdbase-dev/sdk-staging@'+stagingPath;
  const importers=parse(originalLock).importers;
  for(const target of targets) {
   const rewritten=JSON.parse(await readFile(join(f.root,target.manifest),'utf8'));
   assert.equal(rewritten[target.section][target.name],target.stagingSpec,target.manifest);
   const version=importers[target.importer][target.section][target.name].version.replace('file:'+plan.sdkTrust.production.path,alias);
   assert.deepEqual(parsed.importers[target.importer][target.section][target.name],{specifier:target.stagingSpec,version},target.importer);
  }
  const restored=lock.replace(/^( +(?:version|'@mdbase-dev\/sdk'): )'@mdbase-dev\/sdk-staging@(file:[^']+)'$/gm,'$1$2')
   .replaceAll(alias,'@mdbase-dev/sdk@'+stagingPath)
   .replaceAll('sdk-staging.tgz',plan.sdkTrust.production.path.split('/').at(-1))
   .replaceAll('sha512-staging',plan.sdkTrust.production.sri);
  assert.equal(restored,originalLock,'only the SDK file alias, integrity and peer identity change');
  for(const [manifest,original] of originalManifests) {
   const rewritten=JSON.parse(await readFile(join(f.root,manifest),'utf8'));
   for(const target of targets.filter(t=>t.manifest===manifest))
    rewritten[target.section][target.name]=target.expectedSpec;
   assert.deepEqual(rewritten,original,manifest);
  }
 }finally{await rm(f.root,{recursive:true,force:true});}
});
it('accepts only the exact production SDK file and balanced pnpm peer groups',()=>{
 const path='apps/editor/vendor/sdk-production.tgz',file='file:'+path;
 const dependency=(name,specifier,version)=>
  `      '${name}':\n        specifier: ${specifier}\n        version: ${version}\n`;
 const lock=version=>'importers:\n  apps/editor:\n    dependencies:\n'+
  dependency('@mdbase-dev/sdk','file:vendor/sdk-production.tgz',version);
 for(const suffix of ['','(yjs@13.6.33)','(@scope/wrapper@1.0.0(yjs@13.6.33))(peer@2.0.0)'])
  assert.equal(productionSdkTargets(lock(file+suffix),path).length,1);
 for(const version of [file+'.other(yjs@13.6.33)','file:apps/editor/vendor/other.tgz(yjs@13.6.33)'])
  assert.throws(()=>productionSdkTargets(lock(version),path),/lock entry mismatch/);
 for(const suffix of ['()','(peer)','(@1)','(peer@)','(peer@1','(peer@1))','(peer@1)junk','(peer@1)(bad name@2)'])
  assert.throws(()=>productionSdkTargets(lock(file+suffix),path),/Invalid pnpm peer suffix/);
 for(const version of [file+'(peer@1)','@mdbase-dev/sdk@'+file+'(peer@1)'])
  assert.throws(()=>productionSdkTargets(lock(file)+dependency('other','1.0.0',version),path),/Unexpected dependency/);
});
it('swaps every workspace manifest referencing the production SDK tarball so frozen pnpm install agrees',async()=>{
 const root=await mkdtemp(join(tmpdir(),'editor-staging-workspace-'));
 const store=join(root,'.pnpm-store');
 const tarPackage=(dir,manifest)=>{
  const pkgDir=join(dir,'package');
  return mkdir(pkgDir,{recursive:true})
   .then(()=>writeFile(join(pkgDir,'package.json'),JSON.stringify(manifest,null,2)+'\n'))
   .then(()=>writeFile(join(pkgDir,'index.js'),'export const sdk=true;\n'))
   .then(()=>execFileSync('tar',['-czf','-','-C',dir,'package']));
 };
 const runPnpm=args=>spawnSync('pnpm',[...args,'--ignore-scripts','--ignore-pnpmfile','--offline','--store-dir',store],{cwd:root,encoding:'utf8'});
 try {
  await mkdir(join(root,'apps/editor/vendor'),{recursive:true});
  await mkdir(join(root,'packages/app-ui'),{recursive:true});
  await mkdir(join(root,'packages/other'),{recursive:true});
  await mkdir(join(root,'services/mcp'),{recursive:true});
  const productionBytes=await tarPackage(join(root,'.tar-prod'),{name:'@mdbase-dev/sdk',version:'0.1.41'});
  const stagingBytes=await tarPackage(join(root,'.tar-stg'),{name:'@mdbase-dev/sdk-staging',version:'0.1.41',private:true});
  await rm(join(root,'.tar-prod'),{recursive:true,force:true});
  await rm(join(root,'.tar-stg'),{recursive:true,force:true});
  const productionRel='apps/editor/vendor/sdk-production-0.1.41.tgz';
  await writeFile(join(root,productionRel),productionBytes);
  const manifests={
   'package.json':{name:'fixture-root',private:true},
   'apps/editor/package.json':{name:'mdbase-editor',private:true,dependencies:{'@mdbase-dev/sdk':'file:vendor/sdk-production-0.1.41.tgz'}},
   'packages/app-ui/package.json':{name:'@mdbase-dev/ui',version:'0.1.0',peerDependencies:{'@mdbase-dev/sdk':'>=0.1.0-beta.188'},
    devDependencies:{'@mdbase-dev/sdk':'file:../../apps/editor/vendor/sdk-production-0.1.41.tgz'}},
   'packages/other/package.json':{name:'@mdbase/other',private:true},
   'services/mcp/package.json':{name:'@mdbase/connect-mcp',private:true,dependencies:{'@mdbase-dev/sdk':'file:../../apps/editor/vendor/sdk-production-0.1.41.tgz'}},
  };
  await writeFile(join(root,'pnpm-workspace.yaml'),'packages:\n  - "apps/*"\n  - "packages/*"\n  - "services/*"\nnodeLinker: hoisted\nhoistingLimits: workspaces\n');
  for(const [rel,data] of Object.entries(manifests))await writeFile(join(root,rel),JSON.stringify(data,null,2)+'\n');
  const gen=runPnpm(['install','--lockfile-only']);
  assert.equal(gen.status,0,gen.stderr||gen.stdout);
  const originalLock=await readFile(join(root,'pnpm-lock.yaml'),'utf8');
  const productionSri='sha512-'+createHash('sha512').update(productionBytes).digest('base64');
  const stagingSri='sha512-'+createHash('sha512').update(stagingBytes).digest('base64');
  const plan={target:'staging',sdkTrust:{lockSha256:sha(originalLock),production:{path:productionRel,sri:productionSri},
   archives:{sdk:{path:'https://example.invalid/sdk-staging.tgz',sha256:sha(stagingBytes),sri:stagingSri}}}};
  const fetchStaging=async()=>new Response(stagingBytes);
  // Refuse if any rewritten manifest no longer matches the exact production pin, leaving all files untouched.
  for(const [rel,section] of [['apps/editor/package.json','dependencies'],['packages/app-ui/package.json','devDependencies'],['services/mcp/package.json','dependencies']]) {
   const tampered=structuredClone(manifests[rel]);
   tampered[section]['@mdbase-dev/sdk']='file:../../other/sdk.tgz';
   await writeFile(join(root,rel),JSON.stringify(tampered,null,2)+'\n');
   await assert.rejects(prepareInstall(plan,root,fetchStaging),/Production install pin changed/);
   assert.equal(await readFile(join(root,'pnpm-lock.yaml'),'utf8'),originalLock);
   await assert.rejects(readFile(join(root,'apps/editor/vendor/sdk-staging.tgz')),{code:'ENOENT'});
   await writeFile(join(root,rel),JSON.stringify(manifests[rel],null,2)+'\n');
  }
  await assert.rejects(prepareInstall({...plan,sdkTrust:{...plan.sdkTrust,lockSha256:'0'.repeat(64)}},root,fetchStaging),/Source lock changed/);
  await prepareInstall(plan,root,fetchStaging);
  assert.equal(JSON.parse(await readFile(join(root,'apps/editor/package.json'),'utf8')).dependencies['@mdbase-dev/sdk'],'file:vendor/sdk-staging.tgz');
  const appUi=JSON.parse(await readFile(join(root,'packages/app-ui/package.json'),'utf8'));
  assert.equal(appUi.devDependencies['@mdbase-dev/sdk'],'file:../../apps/editor/vendor/sdk-staging.tgz');
  assert.equal(appUi.peerDependencies['@mdbase-dev/sdk'],'>=0.1.0-beta.188');
  assert.equal(JSON.parse(await readFile(join(root,'services/mcp/package.json'),'utf8')).dependencies['@mdbase-dev/sdk'],'file:../../apps/editor/vendor/sdk-staging.tgz');
  assert.deepEqual(JSON.parse(await readFile(join(root,'packages/other/package.json'),'utf8')),manifests['packages/other/package.json']);
  const frozen=runPnpm(['install','--frozen-lockfile','--lockfile-only']);
  assert.equal(frozen.status,0,frozen.stderr||frozen.stdout);
  // Leaving any referencing manifest on the production pin must still fail frozen-lockfile.
  await writeFile(join(root,'packages/app-ui/package.json'),JSON.stringify(manifests['packages/app-ui/package.json'],null,2)+'\n');
  const mismatched=runPnpm(['install','--frozen-lockfile','--lockfile-only']);
  assert.notEqual(mismatched.status,0);
  assert.match(mismatched.stderr+mismatched.stdout,/ERR_PNPM_OUTDATED_LOCKFILE/);
 }finally{await rm(root,{recursive:true,force:true});}
});
it('rewrites only the vendored SDK entry when a registry SDK shares its integrity',async()=>{
 const root=await mkdtemp(join(tmpdir(),'editor-shared-sri-'));
 try {
  const productionSri='sha512-shared',file='file:apps/editor/vendor/sdk-production.tgz';
  const peers='(@scope/wrapper@1.0.0(yjs@13.6.33))(peer@2.0.0)';
  await mkdir(join(root,'apps/editor/vendor'),{recursive:true});
  await writeFile(join(root,'apps/editor/package.json'),JSON.stringify({dependencies:{'@mdbase-dev/sdk':'file:vendor/sdk-production.tgz'}}));
  const lock=["lockfileVersion: '9.0'",'','importers:','','  apps/editor:','    dependencies:',"      '@mdbase-dev/sdk':",
   '        specifier: file:vendor/sdk-production.tgz','        version: '+file+peers,'','  packages/app-ui:','    dependencies:',
   "      '@mdbase-dev/sdk':",'        specifier: 0.1.0-beta.188','        version: 0.1.0-beta.188','','packages:','',
   "  '@mdbase-dev/sdk@0.1.0-beta.188':",`    resolution: {integrity: ${productionSri}}`,'',
   `  '@mdbase-dev/sdk@${file}':`,`    resolution: {integrity: ${productionSri}, tarball: ${file}}`,'    version: 0.1.0-beta.188','',
   'snapshots:','',"  '@mdbase-dev/sdk@0.1.0-beta.188': {}",'',`  '@mdbase-dev/sdk@${file}${peers}': {}`,'',
   '  consumer@1.0.0:','    dependencies:',`      '@mdbase-dev/sdk': ${file}${peers}`,''].join('\n');
  await writeFile(join(root,'pnpm-lock.yaml'),lock);
  const bytes=Buffer.from('authenticated staging archive');
  const plan={target:'staging',sdkTrust:{lockSha256:sha(lock),production:{path:'apps/editor/vendor/sdk-production.tgz',sri:productionSri},
   archives:{sdk:{path:'https://example.invalid/sdk-staging.tgz',sha256:sha(bytes),sri:'sha512-staging'}}}};
  await prepareInstall(plan,root,async()=>new Response(bytes));
  const staged=parse(await readFile(join(root,'pnpm-lock.yaml'),'utf8'));
  const alias='@mdbase-dev/sdk-staging@file:apps/editor/vendor/sdk-staging.tgz';
  assert.deepEqual(staged.packages,{
   '@mdbase-dev/sdk@0.1.0-beta.188':{resolution:{integrity:productionSri}},
   [alias]:{resolution:{integrity:'sha512-staging',tarball:'file:apps/editor/vendor/sdk-staging.tgz'},version:'0.1.0-beta.188'}});
  assert.equal(staged.importers['packages/app-ui'].dependencies['@mdbase-dev/sdk'].version,'0.1.0-beta.188');
  assert.equal(staged.importers['apps/editor'].dependencies['@mdbase-dev/sdk'].version,alias+peers);
  assert.deepEqual(staged.snapshots[alias+peers],{});
  assert.equal(staged.snapshots['consumer@1.0.0'].dependencies['@mdbase-dev/sdk'],alias+peers);
  for(const broken of [lock.replace(`integrity: ${productionSri}, tarball`,'integrity: sha512-other, tarball'),
   lock+`\n  '@mdbase-dev/sdk@${file}':\n    resolution: {integrity: ${productionSri}, tarball: ${file}}\n`]) {
   await writeFile(join(root,'pnpm-lock.yaml'),broken);
   await writeFile(join(root,'apps/editor/package.json'),JSON.stringify({dependencies:{'@mdbase-dev/sdk':'file:vendor/sdk-production.tgz'}}));
   await assert.rejects(prepareInstall({...plan,sdkTrust:{...plan.sdkTrust,lockSha256:sha(broken)}},root,async()=>new Response(bytes)),
    /Vendored SDK lock entry not found exactly once/);
   assert.equal(await readFile(join(root,'pnpm-lock.yaml'),'utf8'),broken);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
it('uses authenticated assets for staging installation and installed-byte comparison',async context=>{
 const fixture=await originalsFixture(),previous=process.env.GITHUB_TOKEN;
 process.env.GITHUB_TOKEN='test-job-token';
 context.after(()=>{if(previous===undefined)delete process.env.GITHUB_TOKEN;else process.env.GITHUB_TOKEN=previous;});
 try {
  const sdkTrust=await loadOriginals(fixture.options),{pin,bytes}=await productionPin(fixture.root);
  const tag='sdk-v'+pin.version,path=`https://github.com/mdbase-dev/mdbase-connect/releases/download/${tag}/sdk-staging.tgz`;
  const archive={...sdkTrust.archives.sdk,path},seen=[];
  const metadata=`https://api.github.com/repos/mdbase-dev/mdbase-connect/releases/tags/${tag}`;
  const asset='https://api.github.com/repos/mdbase-dev/mdbase-connect/releases/assets/100';
  const fetchImpl=async(url,init)=>{
   seen.push(url);assert.equal(init.headers.authorization,'Bearer test-job-token');
   if(url===metadata)return Response.json({tag_name:tag,prerelease:pin.version.includes('-'),draft:false,assets:[
    {id:100,name:'sdk-staging.tgz',digest:'sha256:'+sha(bytes),browser_download_url:path}
   ]});
   assert.equal(url,asset);assert.equal(init.headers.accept,'application/octet-stream');
   return new Response(bytes);
  };
  const plan={target:'staging',sdkTrust:{...sdkTrust,archives:{...sdkTrust.archives,sdk:archive}}};
  await prepareInstall(plan,fixture.root,fetchImpl);
  assert.deepEqual(await readFile(join(fixture.app,'vendor/sdk-staging.tgz')),bytes);
  await compareInstalled(fixture.root,{sdk:archive},{fetchImpl});
  assert.deepEqual(seen,[metadata,asset,metadata,asset]);
  const wrong=async(url,init)=>url===metadata?fetchImpl(url,init):new Response('wrong bytes');
  await assert.rejects(prepareInstall(plan,fixture.root,wrong),/Staging install archive mismatch/);
  await assert.rejects(compareInstalled(fixture.root,{sdk:archive},{fetchImpl:wrong}),/installed comparison archive mismatch/);
 }finally{await rm(fixture.root,{recursive:true,force:true});}
});
it('removes the intake job token before executing dependency or application build commands',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'editor-build-token-'));
 try {
  const executable=join(directory,'pnpm');
  await writeFile(executable,'#!/bin/sh\n[ -z "${GITHUB_TOKEN+x}" ] || exit 99\nprintf "build-token-cleared\\n" >&2\nexit 73\n');
  await chmod(executable,0o755);
  await writeFile(join(directory,'plan.json'),JSON.stringify({sdkTrust:{archives:{},release:{}}}));
  const result=spawnSync(process.execPath,[join(repoRoot,'apps/editor/scripts/native/build.mjs'),directory],{
   cwd:directory,encoding:'utf8',env:{...process.env,PATH:directory+':'+process.env.PATH,GITHUB_TOKEN:'test-job-token'}
  });
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/build-token-cleared/);
  assert.doesNotMatch(result.stderr,/test-job-token/);
 }finally{await rm(directory,{recursive:true,force:true});}
});
it('rolls production back, verifies the previous id and every transitive asset, and keeps failure evidence',async()=>{
 const previousId='87654321-1234-4234-8234-123456789abc',previousUrl='https://87654321.mdbase-editor.pages.dev',failedId='12345678-1234-4234-8234-123456789abc';
 let active=previousId,commit=null;const calls=[];
 const source='c'.repeat(40),clock={t:0,now:()=>clock.t,sleep:async ms=>{clock.t+=ms;}},recovery={source,...clock};
 const bodies={'/':'<script type="module" src="/assets/entry.js"></script><link href="/style.css" rel="stylesheet">','/assets/entry.js':'import("./chunk.js");fetch("assets/engine.wasm");fetch("./gone.wasm");new URL("./workers.v1/pool.js",import.meta.url)','/assets/chunk.js':'new URL("worker.js",import.meta.url)','/assets/engine.wasm':'previous wasm','/assets/worker.js':'previous worker','/assets/workers.v1/pool.js':'previous pool','/style.css':'previous style'};
 const options={accountId:'a'.repeat(32),apiToken:'test-double',fetchImpl:async(url,init)=>{
  calls.push({url,method:init.method});
  if(url.includes('/rollback')){active=previousId;return Response.json({success:true,result:{id:previousId}});}
  if(url.includes('api.cloudflare.com'))return Response.json({success:true,result:{name:'mdbase-editor',production_branch:'main',canonical_deployment:{id:active,url:previousUrl,environment:'production',deployment_trigger:{metadata:{commit_hash:commit}}}}});
  const path=new URL(url).pathname;
  if(path.endsWith('.json'))return new Response('manifest');
  if(path.endsWith('.wasm') && !bodies[path])return new Response('<html>spa</html>',{headers:{'content-type':'text/html'}});
  return new Response(bodies[path]??'previous asset');
 }};
 const previous=await capturePrevious(options);
 for(const path of ['/assets/entry.js','/assets/chunk.js','/assets/worker.js','/assets/workers.v1/pool.js','/assets/engine.wasm','/style.css'])assert.ok(previous.probes.some(p=>p.path===path),path);
 assert.ok(!previous.probes.some(p=>p.path==='/assets/gone.wasm'),'SPA fallback is not a build asset');
 const plan={target:'production',origin:'https://editor.mdbase.dev'};
 active=failedId;commit=source;
 const report=await rollback(previous,options,recovery);
 assert.equal(report.ok,true);assert.equal(report.restored,true);assert.equal(report.previousId,previousId);
 assert.equal(calls.filter(c=>c.method==='POST').length,1);
 assert.equal(createReceipt({plan,verification:{ok:false},previous,rollback:report}).rollback.ok,true);
 const untouched=await rollback(previous,options,recovery);
 assert.equal(untouched.ok,true);assert.equal(untouched.restored,false);
 assert.equal(calls.filter(c=>c.method==='POST').length,1,'nothing to undo when the previous deployment is active');
 active=failedId;commit='d'.repeat(40);
 const newer=await rollback(previous,options,recovery);
 assert.equal(newer.ok,false);assert.equal(newer.refused,true);
 assert.equal(calls.filter(c=>c.method==='POST').length,1,'a newer publication is never undone');
 active=previousId;commit=source;
 let reads=0;
 const late=await rollback(previous,{...options,fetchImpl:async(url,init)=>{
  if(url.endsWith('/mdbase-editor') && ++reads===2)active=failedId;
  return options.fetchImpl(url,init);
 }},recovery);
 assert.equal(late.ok,true);assert.equal(late.restored,true,'an upload that lands during verification is still undone');
 assert.equal(active,previousId);
 for(const probe of previous.probes) {
  const broken=await rollback(previous,{...options,fetchImpl:async(url,init)=>url===plan.origin+probe.path?new Response('wrong bytes'):options.fetchImpl(url,init)},{source,settleMs:100});
  assert.equal(broken.ok,false,'rollback must match '+probe.path);
 }
 const staleHeaders=(path,type)=>async(url,init)=>{
  if(url!==plan.origin+path)return options.fetchImpl(url,init);
  const response=await options.fetchImpl(url,init);
  return new Response(response.body,{headers:{'content-type':type,'content-security-policy':"default-src 'self'"}});
 };
 assert.equal((await rollback(previous,{...options,fetchImpl:staleHeaders('/assets/engine.wasm','application/wasm')},recovery)).ok,true,'unchanged bytes may keep another build\'s headers at the edge');
 const htmlPrevious={...previous,probes:previous.probes.map(p=>p.path==='/'?{...p,headers:{...p.headers,'content-type':'text/html'}}:p)};
 assert.equal((await rollback(htmlPrevious,{...options,fetchImpl:staleHeaders('/','text/html')},{source,settleMs:100})).ok,false,'documents must match exactly');
 await assert.rejects(capturePrevious({...options,fetchImpl:async(url,init)=>url===plan.origin+'/assets/entry.js'?new Response('missing',{status:404}):options.fetchImpl(url,init)}),/bytes unavailable/);
 assert.equal(createReceipt({plan,verification:{ok:false},previous,rollback:report}).status,'failed-or-incomplete');
});
it('snapshots the previous deployment with bounded concurrency and a path-sorted, order-independent result',async()=>{
 const previousId='87654321-1234-4234-8234-123456789abc',previousUrl='https://87654321.mdbase-editor.pages.dev';
 // 40 assets in the index, each naming one more: 80 delayed probes plus the shell.
 const names=Array.from({length:40},(_,i)=>`/assets/c${String(i).padStart(2,'0')}.js`);
 const bodies={'/':names.map(name=>`<script type="module" src="${name}"></script>`).join(''),
  '/.well-known/mdbase-app.json':'{}','/mdbase-shell-sw.js':'self','/mdbase-shell-runtime.js':'self'};
 for(const name of names)bodies[name]=`new URL("./${name.slice(8,11)}-w.wasm",import.meta.url)`;
 const delayMs=40;
 const snapshot=async delayFor=>{
  let open=0,peak=0;
  const fetchImpl=async url=>{
   if(url.includes('api.cloudflare.com'))return Response.json({success:true,result:{name:'mdbase-editor',production_branch:'main',canonical_deployment:{id:previousId,url:previousUrl,environment:'production'}}});
   const path=new URL(url).pathname;
   open++;peak=Math.max(peak,open);
   try{await new Promise(resolve=>setTimeout(resolve,delayFor(path)));}finally{open--;}
   return new Response(bodies[path]??'asset '+path);
  };
  const started=performance.now();
  const previous=await capturePrevious({accountId:'a'.repeat(32),apiToken:'test-double',fetchImpl});
  return {previous,peak,elapsed:performance.now()-started};
 };
 const steady=await snapshot(()=>delayMs);
 const paths=steady.previous.probes.map(p=>p.path);
 assert.equal(paths.length,1+4+80-1,'index, shell paths, 40 chunks and 40 discovered workers');
 assert.deepEqual(paths,[...paths].sort(),'probes are sorted by path');
 assert.equal(steady.peak,crawlConcurrency,'the crawl keeps exactly the bound in flight');
 // 84 probes (each 40 ms) plus the index and recheck: ~3.5 s one at a time, ~0.5 s eight at a time.
 const sequential=(paths.length+1)*delayMs,ideal=Math.ceil((paths.length-1)/crawlConcurrency)*delayMs;
 assert.ok(steady.elapsed>=ideal,`never more than the bound at once (${Math.round(steady.elapsed)} ms)`);
 assert.ok(steady.elapsed<sequential/3,`wall time scales with concurrency (${Math.round(steady.elapsed)} ms vs ${sequential} ms sequential)`);
 // Different completion orders give the same snapshot.
 const shuffled=await snapshot(path=>(createHash('sha256').update(path).digest()[0]%8)*10);
 assert.deepEqual(shuffled.previous,steady.previous);
 const reversed=await snapshot(path=>Math.max(0,60-path.length));
 assert.deepEqual(reversed.previous,steady.previous);
});
it('binds immutable artifact metadata AND the exact workflow/run attempt/manual ref',()=>{
 assertArtifactMetadata(metadata,expected);assertArtifactRun(run,expected);
 for(const patch of [{expired:true},{digest:'sha256:'+'d'.repeat(64)},{name:'editor-native-build-staging-30-2'},{workflow_run:{...metadata.workflow_run,head_repository_id:99}}])assert.throws(()=>assertArtifactMetadata({...metadata,...patch},expected));
 for(const patch of [{run_attempt:2},{event:'push'},{head_branch:'other'},{path:'.github/workflows/native-journal.yml'},{head_sha:source}])assert.throws(()=>assertArtifactRun({...run,...patch},expected));
});
it('uses page20 and resolves only the unique uploaded URL/full source/channel to a FULL UUID',async()=>{
 const entry={id:uuid,url:deployment.url,deployment_trigger:{metadata:{commit_hash:source,branch:'staging'}}};
 const options={output:'Success '+deployment.url,target:'staging',sha:source,accountId:'a'.repeat(32),apiToken:'fixture'};
 const capture=rows=>captureDeployment({...options,sleep:async()=>{},fetchImpl:async url=>{assert.match(url,/\/mdbase-editor\/deployments\?per_page=20$/);return Response.json({success:true,result:rows});}});
 assert.deepEqual(await capture([entry]),deployment);
 // Re-uploading identical source is not a source conflict: identify the new URL.
 const prior={...entry,id:'87654321-1234-4234-8234-123456789abc',url:'https://87654321.mdbase-editor.pages.dev'};
 assert.deepEqual(await capture([entry,prior]),deployment);
 for(const bad of [{...entry,id:'12345678'},{...entry,url:'https://87654321.mdbase-editor.pages.dev'},
  {...entry,deployment_trigger:{metadata:{commit_hash:tree,branch:'staging'}}},{...entry,deployment_trigger:{metadata:{commit_hash:source,branch:'main'}}}])await assert.rejects(capture([bad]),/UUID/);
 await assert.rejects(capture([entry,entry]),/UUID/);
});
it('waits for a just-uploaded deployment to be listed, and stops after a fixed number of reads',async()=>{
 const entry={id:uuid,url:deployment.url,deployment_trigger:{metadata:{commit_hash:source,branch:'staging'}}};
 const listed=rows=>Response.json({success:true,result:rows});
 const attempt=async answers=>{
  const pauses=[];let reads=0;
  const result=await captureDeployment({output:`Deployment complete! ${deployment.url}`,target:'staging',sha:source,accountId:'d'.repeat(32),apiToken:'fixture',
   sleep:async ms=>{pauses.push(ms);},
   fetchImpl:async()=>{const answer=answers[Math.min(reads++,answers.length-1)];return answer();}}).then(value=>value,error=>error.message);
  return {result,reads,pauses};
 };
 assert.deepEqual(await attempt([()=>listed([]),()=>{throw Error('reset');},()=>new Response('',{status:503}),()=>listed([entry])]),
  {result:deployment,reads:4,pauses:CAPTURE_DELAYS.slice(0,3)});
 const never=await attempt([()=>listed([])]);
 assert.match(never.result,/UUID\/source\/channel mismatch/);assert.equal(never.reads,CAPTURE_DELAYS.length+1);
 for(const [answer,refusal] of [[()=>listed([entry,entry]),/mismatch/],[()=>listed([{...entry,id:'12345678'}]),/mismatch/],[()=>new Response('',{status:403}),/lookup failed/]]) {
  const refused=await attempt([answer]);
  assert.match(refused.result,refusal);assert.equal(refused.reads,1);
 }
});
for(const target of ['staging','production']) it(`retains BOTH ${target} callbacks and refuses retargeted installations`,()=>{
 const {origin,connectOrigin,branch}=deploymentFor(target);
 assert.equal(branch,target==='production'?'main':'staging');
 const binding=assertDispatch({...env,TARGET:target,GITHUB_REF:'refs/heads/main'});
 assert.equal(binding.target,target);assert.equal(binding.origin,origin);
 const plan={origin,target,sdkTrust:{release:{cpOrigin:connectOrigin}}};
 const manifest={manifest_version:1,id:'dev.mdbase.editor',homepage:origin+'/',redirect_uris:[origin+'/',origin+'/?server='+encodeURIComponent(connectOrigin)],installation_origins:{[target]:{'app-runtime':[origin]}}};
 assertBuiltManifest(manifest,plan);
 assert.throws(()=>assertBuiltManifest({...manifest,redirect_uris:[origin+'/']},plan));
 const other=target==='production'?'staging':'production';
 assert.throws(()=>assertBuiltManifest({...manifest,installation_origins:{[other]:{'app-runtime':[origin]}}},plan));
});
async function fixture(controls=policy) {
 const root=await mkdtemp(join(tmpdir(),'editor-publisher-'));
 const files={'index.html':'<html>editor</html>','404.html':'missing','_headers':controls._headers,'_redirects':controls._redirects,'assets/a.js':'export const value=1;','.well-known/mdbase-app.json':'{}'};
 for(const [path,body] of Object.entries(files)){await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),body);}
 return {root,files,inventory:await inventoryDirectory(root)};
}
function transport(files,bad=false,served=headersPolicy) {return async url=>{
 const path=new URL(url).pathname;let key=path.slice(1),status=200;
 if(path==='/' || path==='/connect' || path==='/connect/retired')key='index.html';
 if(!(key in files)||key.startsWith('_')){key='404.html';status=404;}
 const headers=new Headers();let section;
 for(const line of served.split('\n')){if(line&&!line.startsWith(' '))section=line;const match=/^  ([^:]+): (.+)$/.exec(line);if(section==='/*'&&match)headers.set(match[1],match[2]);}
 if(path.startsWith('/assets/'))headers.set('cache-control','public, max-age=0, must-revalidate');
 if(path==='/.well-known/mdbase-app.json')headers.set('cache-control','no-store');
 headers.set('content-type',key.endsWith('.js')?'application/javascript':key.endsWith('.json')?'application/json':'text/html');
 if(bad)headers.delete('content-security-policy');
 return new Response(files[key],{status,headers});
};}
it('accounts for ALL static bytes plus SOURCE-owned headers/redirects; refuses tamper and wrong live policy',async()=>{
 const f=await fixture();try{
  await assertHostingSource(f.root,f.inventory,policy);
  const report=await verifyHosting({origin,inventory:f.inventory,deployment,policy,fetchImpl:transport(f.files)});
  assert.equal(report.ok,true);assert.equal(report.verified.length+report.controls.length,f.inventory.length);assert.equal(report.unverified.length,0);assert.equal(report.controls.length,2);
  const plan={sha:source,tree,target:'staging',origin,pagesBranch:'staging'};
  const receiptEnv={...env,...hashes,GITHUB_REPOSITORY:expected.repository,GITHUB_REPOSITORY_ID:expected.repositoryId,GITHUB_RUN_ID:expected.run,GITHUB_RUN_ATTEMPT:expected.attempt,ARTIFACT_ID:expected.id,ARTIFACT_DIGEST:expected.digest};
  const verification={...report,origins:[{...report,origin},{...report,origin:deployment.url}]};
  const evidence={plan,inventory:f.inventory,deployment,verification,env:receiptEnv,project:{id:uuid,name:'mdbase-editor',productionBranch:'main'},artifact:{expected,before:metadata,after:metadata,run,runAfter:run,downloadedSha256:expected.digest.slice(7)}};
  assert.equal(createReceipt(evidence).status,'verified');
  assert.equal(createReceipt({...evidence,verification:{...verification,origins:verification.origins.slice(0,1)}}).status,'failed-or-incomplete');
  assert.equal(createReceipt({...evidence,artifact:{...evidence.artifact,runAfter:{...run,run_attempt:2}}}).status,'failed-or-incomplete');
  const badUrls=[],badTransport=transport(f.files,true);
  assert.equal((await verifyHosting({origin,inventory:f.inventory,deployment,policy,fetchImpl:async(...args)=>{badUrls.push(String(args[0]));return badTransport(...args);}})).ok,false);
  assert.equal(new Set(badUrls).size,badUrls.length,'Security-header failures must not be retried as transient transport errors');
  const staleEdge=match=>async(url,init)=>{
   const response=await transport(f.files)(url,init);
   if(!match(new URL(url).pathname,response))return response;
   response.headers.set('content-security-policy',"default-src 'self'");
   return response;
  };
  const staleAsset=staleEdge(path=>path==='/assets/a.js');
  assert.equal((await verifyHosting({origin,inventory:f.inventory,deployment,policy,fetchImpl:staleAsset})).ok,true,'unchanged asset may keep previous headers on the alias');
  const immutableStale=await verifyHosting({origin:deployment.url,inventory:f.inventory,deployment,policy,fetchImpl:staleAsset,sleep:async()=>{}});
  assert.equal(immutableStale.ok,false,'the immutable URL proves the policy on every file');
  assert.deepEqual(immutableStale.failures.find(x=>x.path==='/assets/a.js'),{path:'/assets/a.js',reason:'trusted-live-header-policy-failed',
   detail:'Live source-owned header policy mismatch: Content-Security-Policy'},'the report names the rule, never the served value');
  const staleDocument=staleEdge((path,response)=>response.headers.get('content-type')==='text/html');
  assert.equal((await verifyHosting({origin,inventory:f.inventory,deployment,policy,fetchImpl:staleDocument})).ok,false,'documents prove the policy on the alias');
  await writeFile(join(f.root,'_headers'),headersPolicy+'# changed\n');
  await assert.rejects(assertHostingSource(f.root,f.inventory,policy),/changed/);
  await assert.rejects(verifyHosting({origin,inventory:[...f.inventory,{path:'nested/_headers',bytes:0,sha256:sha('')}],deployment,policy}),/Unreviewed/);
  await assert.rejects(verifyHosting({origin,inventory:[...f.inventory,{path:'_routes.json',bytes:2,sha256:sha('{}')}],deployment,policy}),/Unreviewed executing/);
 }finally{await rm(f.root,{recursive:true,force:true});}
});
it('re-observes only immutable assets missing source-owned policy and records the bound',async()=>{
 const f=await fixture();
 const path='/assets/a.js',name='strict-transport-security';
 const expected='max-age=31536000; includeSubDomains';
 async function observe(values,mutate=()=>{},settings={}) {
  const delays=[],otherPaths=new Set(),serve=transport(f.files);
  let count=0;
  const fetchImpl=async(url,init)=>{
   const response=await serve(url,init);
   const requested=new URL(url).pathname;
   if(requested!==path) {
    assert.ok(!otherPaths.has(requested),'only the mismatched asset is rechecked');
    otherPaths.add(requested);
    return response;
   }
   const value=values[Math.min(count++,values.length-1)];
   if(value===null)response.headers.delete(name);
   else response.headers.set(name,value);
   return mutate(response,value)??response;
  };
  const report=await verifyHosting({origin:deployment.url,inventory:f.inventory,deployment,policy,fetchImpl,
   sleep:async ms=>{delays.push(ms);},...settings});
  return {report,delays,count};
 }
 try {
  const settled=await observe([null,'max-age=31536000',expected]);
  assert.equal(settled.report.ok,true);
  assert.deepEqual(settled.delays,[30000,30000]);
  assert.equal(settled.report.headerAttempts,3);
  assert.deepEqual(settled.report.headerAttemptsByPath,{[path]:3});
  assert.equal(settled.count,3);
  const stuck=await observe(['max-age=31536000']);
  assert.equal(stuck.report.ok,false);
  assert.deepEqual(stuck.delays,[30000,30000,30000]);
  assert.deepEqual(stuck.report.headerAttemptsByPath,{[path]:4});
  assert.equal(stuck.report.failures[0].reason,'trusted-live-header-policy-failed');
  for(const [value,mutate] of [
   ['max-age=0'],[expected+'; preload'],[expected+', '+expected],
   [null,r=>r.headers.set('x-frame-options','ALLOW')],
   [null,r=>r.headers.set('content-type','text/plain')],
  ]) {
   const wrong=await observe([value],mutate);
   assert.equal(wrong.report.ok,false);
   assert.deepEqual(wrong.delays,[]);
   assert.equal(wrong.count,1);
   assert.deepEqual(wrong.report.headerAttemptsByPath,{[path]:1});
  }
  const changed=await observe([null,expected],(r,value)=>value && new Response('changed',{headers:r.headers}));
  assert.equal(changed.report.ok,false);
  assert.equal(changed.report.failures[0].reason,'length-mismatch');
  assert.equal(changed.count,2);
  const conflict=await observe([null,'max-age=0',expected]);
  assert.equal(conflict.report.ok,false);
  assert.deepEqual(conflict.delays,[30000]);
  const initialBytes=settled.report.verified.reduce((sum,item)=>sum+item.bytes,0);
  const exhausted=await observe([null,expected],undefined,{maxTotalResponseBytes:initialBytes});
  assert.equal(exhausted.report.ok,false);
  assert.equal(exhausted.report.failures[0].reason,'total-response-limit');
  assert.equal(exhausted.count,1);
  const deadline=await observe([null],undefined,{totalTimeoutMs:5000});
  assert.equal(deadline.report.ok,false);
  assert.deepEqual(deadline.delays,[]);
  const short=await observe([null],undefined,{headerMaxAttempts:2,headerRetryDelayMs:1000});
  assert.equal(short.report.ok,false);
  assert.deepEqual(short.delays,[1000]);
  assert.deepEqual(short.report.headerAttemptsByPath,{[path]:2});
 }finally{await rm(f.root,{recursive:true,force:true});}
});
it('judges hosting controls by the candidate commit, not a main that moved after selection',async()=>{
 const root=await mkdtemp(join(tmpdir(),'editor-policy-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 const commit=async(headers,message)=>{
  await writeFile(join(root,'apps/editor/public/_headers'),headers);
  git('add','-A');git('commit','-m',message);return git('rev-parse','HEAD');
 };
 const files=[];
 try {
  git('init');git('config','user.email','test@example.invalid');git('config','user.name','Test');
  await mkdir(join(root,'apps/editor/public'),{recursive:true});
  await writeFile(join(root,'apps/editor/public/_redirects'),policy._redirects);
  const candidateHeaders=headersPolicy.replace(/'sha256-[^']+'/,"'sha256-candidate'");
  assert.notEqual(candidateHeaders,headersPolicy);
  const candidate=await commit(candidateHeaders,'candidate');
  await commit(headersPolicy,'main moved: reviewed CSP change');
  git('update-ref','refs/remotes/origin/main','HEAD');
  const chosen=sourcePolicy(candidate,root);
  assert.equal(chosen._headers.toString('utf8'),candidateHeaders);
  assert.ok(chosen._redirects.equals(policy._redirects));
  assert.ok(sourcePolicy(git('rev-parse','HEAD'),root)._headers.equals(policy._headers),'main reads its own copy');
  // Artifact built from the candidate passes before upload and on both origins after.
  const built=await fixture(chosen);files.push(built.root);
  await assertHostingSource(built.root,built.inventory,chosen);
  for(const target of [origin,deployment.url])
   assert.equal((await verifyHosting({origin:target,inventory:built.inventory,deployment,policy:chosen,fetchImpl:transport(built.files,false,candidateHeaders)})).ok,true);
  const plan={sha:candidate,tree,target:'staging',origin,pagesBranch:'staging'};
  const published=await verifyPublication({plan,inventory:built.inventory,deployment:{...deployment,sourceSha:candidate},policy:chosen,
   verify:options=>verifyHosting({...options,fetchImpl:transport(built.files,false,candidateHeaders)})});
  assert.equal(published.ok,true,'pre-upload and served checks use the same candidate policy');
  // Live headers that follow main rather than the candidate fail the immutable URL.
  const mainServed=await verifyHosting({origin:deployment.url,inventory:built.inventory,deployment,policy:chosen,fetchImpl:transport(built.files,false,headersPolicy)});
  assert.equal(mainServed.ok,false);
  // An artifact whose _headers differs from the candidate's is refused, including main's newer copy.
  for(const headers of [headersPolicy,candidateHeaders+'# changed\n']) {
   const tampered=await fixture({...chosen,'_headers':Buffer.from(headers)});files.push(tampered.root);
   await assert.rejects(assertHostingSource(tampered.root,tampered.inventory,chosen),/Unreviewed hosting control _headers/);
   await assert.rejects(verifyHosting({origin,inventory:tampered.inventory,deployment,policy:chosen}),/Unreviewed hosting control _headers/);
  }
  await assert.rejects(assertHostingSource(built.root,[...built.inventory,{path:'_routes.json',bytes:2,sha256:sha('{}')}],chosen),/Unreviewed executing/);
  // Policy is read only from an admitted main ancestor named by a full SHA.
  git('checkout','-q','--orphan','unadmitted');await commit(candidateHeaders,'not on main');
  assert.throws(()=>sourcePolicy(git('rev-parse','HEAD'),root),/ancestor of origin\/main/);
  assert.throws(()=>sourcePolicy(candidate.slice(0,12),root),/full source SHA/);
 } finally {for(const path of [root,...files])await rm(path,{recursive:true,force:true});}
});
it('checks complete immutable directory contents and retains incomplete receipts as failures',async()=>{
 const f=await fixture();try{
  const root=join(f.root,'artifact');await mkdir(root);await mkdir(join(root,'publish'));await writeFile(join(root,'publish','a.txt'),'data');
  const inventory=await inventoryDirectory(join(root,'publish'));
  const plan={sha:source,tree,target:'staging',origin,pagesBranch:'staging',sdkTrust:{environment:'staging'}};
  const contents={'inventory.json':JSON.stringify(inventory),'plan.json':JSON.stringify(plan)};
  for(const [name,bytes] of Object.entries(contents))await writeFile(join(root,name),bytes);
  await writeFile(join(root,'envelope.json'),JSON.stringify({...expected,inventorySha256:sha(contents['inventory.json']),planSha256:sha(contents['plan.json'])}));
  await assertArtifactDirectory(root,expected);
  await writeFile(join(root,'publish','extra'),'not inventoried');await assert.rejects(assertArtifactDirectory(root,expected));
  assert.equal(createReceipt({plan,inventory,deployment}).status,'failed-or-incomplete');
 }finally{await rm(f.root,{recursive:true,force:true});}
});
it('runs main pushes as checks only and isolates build from protected upload dependencies',async()=>{
 const workflow=parse(await readFile(join(repoRoot,'.github/workflows/editor-pages.yml'),'utf8'));
 assert.ok(workflow.on.push.branches.includes('main'));assert.ok(workflow.on.workflow_dispatch.inputs.source_sha);
 assert.equal(workflow.jobs['native-build'].environment,undefined);
 // Native builds have no protected environment: feedback must be explicit public inputs.
 assert.equal(workflow.jobs['native-build'].env.VITE_MDBASE_FEEDBACK_URL,"${{ inputs.target == 'production' && 'https://feedback-api.mdbase.dev/v1/feedback' || 'https://feedback-api-staging.mdbase.dev/v1/feedback' }}");
 assert.equal(workflow.jobs['native-build'].env.VITE_MDBASE_TURNSTILE_SITE_KEY,"${{ inputs.target == 'production' && '0x4AAAAAAEboz_mLT-taI3H-' || '0x4AAAAAAEbkvA4d9vQJq2D1' }}");
 const protectedJob=workflow.jobs['native-deploy'];assert.ok(protectedJob.environment);
 const commands=protectedJob.steps.map(s=>s.run??'').join('\n');
 assert.doesNotMatch(commands,/pnpm (install|build|rebuild)|npm run|npx/);
 assert.doesNotMatch(commands,/CURRENT|release\/native-/);assert.match(commands,/--commit-hash/);assert.match(commands,/--no-bundle/);
 assert.match(workflow.jobs.test.if,/github.event_name != 'workflow_dispatch'/);
 assert.equal(workflow.on.workflow_dispatch.inputs.source_sha.required,true);
 assert.ok(!commands.includes('rollback.mjs recover'));
 // The verification step outlives the immutable bound plus the alias settle window, inside the job.
 const verification=protectedJob.steps.find(s=>s.id==='verification');
 assert.ok(verification['timeout-minutes']*60000>=DEPLOYMENT_VERIFY_MS+ALIAS_SETTLE_MS+60000);
 assert.doesNotMatch(JSON.stringify(workflow),/NATIVE_(SDK|PROTOCOL|TRUST|UI)_SHA256/);
});
it('re-verifies only the custom alias inside a bounded settle window after the immutable deployment passes',async()=>{
 const plan={sha:source,tree,target:'staging',origin,pagesBranch:'staging'};
 // The alias still serving the previous _headers policy on HTML whose bytes did not change.
 const stale={path:'/404',reason:'trusted-live-header-policy-failed',detail:'Live source-owned header policy mismatch: Content-Security-Policy'};
 const report=ok=>({ok,verified:[],controls:[],unverified:[],probes:[],failures:ok?[]:[stale]});
 const harness=outcomes=>{
  let clock=0;const calls=[],sleeps=[];
  return {calls,sleeps,clock:()=>clock,options:{plan,inventory:[],deployment,policy,now:()=>clock,sleep:async ms=>{sleeps.push(ms);clock+=ms;},
   verify:async({origin:target,totalTimeoutMs,policy:used})=>{assert.equal(used,policy);calls.push({origin:target,totalTimeoutMs});clock+=1000;return report(outcomes(target,calls.length));}}};
 };
 // The previous policy for 20 complete attempts (past the former five-minute window), then the candidate's.
 const stalePolicyAttempts=20;
 const settling=harness((target,n)=>target===deployment.url || n>stalePolicyAttempts+1);
 const settled=await verifyPublication(settling.options);
 assert.equal(settled.ok,true);
 assert.deepEqual(settling.calls.map(c=>c.origin),[deployment.url,...Array(stalePolicyAttempts+1).fill(origin)]);
 assert.deepEqual(settling.sleeps,Array(stalePolicyAttempts).fill(30000));
 assert.deepEqual(settled.aliasAttempts.map(a=>a.ok),[...Array(stalePolicyAttempts).fill(false),true]);
 assert.ok(settled.aliasAttempts.at(-1).startedMs>300000 && settled.aliasAttempts.at(-1).startedMs<ALIAS_SETTLE_MS);
 assert.deepEqual(settled.aliasAttempts[0].failures[0],stale);
 assert.deepEqual(settled.origins.map(r=>r.origin),[deployment.url,origin],'receipt needs exactly one final report per origin');
 assert.equal(settled.origin,origin);
 // A failing immutable deployment is terminal: one alias report, no settle wait.
 const broken=harness(()=>false);
 const failed=await verifyPublication(broken.options);
 assert.equal(failed.ok,false);assert.equal(broken.calls.length,2);assert.deepEqual(broken.sleeps,[]);
 // An alias that never converges keeps making complete attempts up to the bound, then stays failed.
 const stuck=harness(target=>target===deployment.url);
 const never=await verifyPublication(stuck.options);
 assert.equal(never.ok,false);assert.equal(never.origins.length,2);assert.equal(never.origins[1].ok,false);
 assert.ok(never.aliasAttempts.every(a=>a.ok===false));
 // Immutable 0-1s, deadline at 901s; attempts every 31s stop once less than retry delay plus a minimum attempt remains.
 assert.equal(never.aliasAttempts.length,29);
 assert.equal(never.aliasAttempts.at(-1).startedMs,1000+28*31000);
 assert.ok(stuck.clock()<=1000+ALIAS_SETTLE_MS && stuck.clock()>1000+ALIAS_SETTLE_MS-(30000+30000+1000));
 assert.ok(stuck.calls.every(c=>c.totalTimeoutMs>0 && c.totalTimeoutMs<=DEPLOYMENT_VERIFY_MS));
 // Each alias attempt is bounded by the remaining window: attempts that use their whole budget cannot overrun it.
 let clock=0;const budgets=[];
 const slow=await verifyPublication({plan,inventory:[],deployment,policy,now:()=>clock,sleep:async ms=>{clock+=ms;},
  verify:async({origin:target,totalTimeoutMs})=>{if(target===deployment.url){clock+=1000;return report(true);}budgets.push(totalTimeoutMs);clock+=totalTimeoutMs;return report(false);}});
 assert.equal(slow.ok,false);
 assert.ok(budgets.every(ms=>ms>0 && ms<=DEPLOYMENT_VERIFY_MS));
 assert.equal(clock,1000+ALIAS_SETTLE_MS);
 await assert.rejects(verifyPublication({...stuck.options,deployment:{...deployment,sourceSha:'c'.repeat(40)}}),/mismatch/);
});

it('recovery failures name the fixed refusal or only the error type', () => {
 const script=new URL('./rollback.mjs',import.meta.url).pathname;
 const run=(...args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8',
  env:{PATH:process.env.PATH,TARGET:'production',CLOUDFLARE_API_TOKEN:'',CLOUDFLARE_ACCOUNT_ID:''}});
 const refused=run('snapshot',tmpdir());
 assert.equal(refused.status,1);
 assert.equal(refused.stderr,'Editor recovery operation failed: Pages credentials required\n');
 const other=run('unknown-command',tmpdir());
 assert.equal(other.status,1);
 assert.equal(other.stderr,'Editor recovery operation failed: transport or runtime error (Error)\n');
});
// The same Editor after its cutover to the unified publisher: the vendored
// original is repacked into the unified shape (protocol from npm at the SDK
// version, no bundle, a qualified release record), and the protocol and UI are
// exact npm pins at that version. Only the package manifest changes; the trust,
// runtime and native members are the real vendored ones.
async function unifiedFixture() {
 const f=await originalsFixture();
 const {pin}=await productionPin(f.root),version=pin.version;
 if(publisher(pin).unified) {
  const protocolSri='sha512-'+createHash('sha512').update(f.protocol).digest('base64');
  return {...f,version,sdk:(await productionPin(f.root)).bytes,protocolSri};
 }
 const vendor=join(f.app,'vendor'),archivePath=join(vendor,pin.artifact);
 const unpack=join(f.root,'unpack');await mkdir(unpack,{recursive:true});
 execFileSync('tar',['-xzf',archivePath,'-C',unpack]);
 const manifestPath=join(unpack,'package/package.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8'));
 manifest.dependencies['@mdbase-dev/connect-protocol']=version;delete manifest.bundleDependencies;
 manifest.mdbaseRelease={commit:pin.sourceCommit,candidate:version+'-rc.1'};
 await writeFile(manifestPath,JSON.stringify(manifest,null,2)+'\n');
 execFileSync('tar',['-czf',archivePath,'-C',unpack,'package']);
 const sdk=await readFile(archivePath);
 const oldSri=pin.sri,sri='sha512-'+createHash('sha512').update(sdk).digest('base64');
 const facts={source:pin.sourceCommit,sha256:sha(sdk),packagedTrustModuleSha256:pin.packagedTrustModuleSha256};
 const factsText=JSON.stringify(facts,null,2)+'\n';
 await writeFile(join(vendor,pin.artifactFacts),factsText);
 const unified={...pin,bytes:sdk.length,sha256:sha(sdk),sri,bundledDependencies:[],artifactFactsSha256:sha(factsText),
  publication:{...pin.publication,workflow:'.github/workflows/publish-npm.yml',ref:'refs/tags/v'+version,integrity:sri}};
 for(const name of await readdir(vendor))if(/^sdk-production-[\w.-]+\.json$/.test(name))await writeFile(join(vendor,name),JSON.stringify(unified,null,2));
 const protocolDir=join(f.root,'protocol/package');await mkdir(protocolDir,{recursive:true});
 await writeFile(join(protocolDir,'package.json'),JSON.stringify({name:'@mdbase-dev/connect-protocol',version}));
 const protocol=execFileSync('tar',['-czf','-','-C',join(f.root,'protocol'),'package']);
 const protocolSri='sha512-'+createHash('sha512').update(protocol).digest('base64');
 const pkg=JSON.parse(await readFile(join(f.app,'package.json'),'utf8'));
 const oldProtocol=pkg.dependencies['@mdbase-dev/connect-protocol'];
 pkg.dependencies['@mdbase-dev/connect-protocol']=version;
 await writeFile(join(f.app,'package.json'),JSON.stringify(pkg));
 let lock=await readFile(join(f.root,'pnpm-lock.yaml'),'utf8');
 lock=lock.replaceAll(oldSri,sri)
  .replace(`'@mdbase-dev/connect-protocol':\n        specifier: ${oldProtocol}\n        version: file:apps/editor/${oldProtocol.slice(5)}\n`,
   `'@mdbase-dev/connect-protocol':\n        specifier: ${version}\n        version: ${version}\n`)
  .replace('\npackages:\n\n',`\npackages:\n\n  '@mdbase-dev/connect-protocol@${version}':\n    resolution: {integrity: ${protocolSri}}\n\n`);
 await writeFile(join(f.root,'pnpm-lock.yaml'),lock);
 const installed=join(f.app,'node_modules/@mdbase-dev/connect-protocol');
 await rm(installed,{recursive:true,force:true});await mkdir(installed,{recursive:true});
 execFileSync('tar',['-xzf','-','--strip-components=1','-C',installed],{input:protocol});
 const sdkInstalled=join(f.app,'node_modules/@mdbase-dev/sdk');
 await rm(sdkInstalled,{recursive:true,force:true});await mkdir(sdkInstalled,{recursive:true});
 execFileSync('tar',['-xzf','-','--strip-components=1','-C',sdkInstalled],{input:sdk});
 const npmFetch=f.options.fetchImpl;
 const fetchImpl=async url=>url===`https://registry.npmjs.org/@mdbase-dev/connect-protocol/-/connect-protocol-${version}.tgz`?new Response(protocol):npmFetch(url);
 return {...f,version,sdk,protocol,protocolSri,options:{...f.options,fetchImpl}};
}
it('accepts a unified original with its protocol and UI at the same release, each authenticated as a member',async()=>{
 const f=await unifiedFixture();
 try {
  const plan=await loadOriginals({...f.options,installed:true});
  assert.equal(plan.release.assetSha256,hashes.EDITOR_TRUST_ASSET_SHA256);
  assert.equal(plan.archives.protocol.path,`https://registry.npmjs.org/@mdbase-dev/connect-protocol/-/connect-protocol-${f.version}.tgz`);
  assert.equal(plan.archives.protocol.sri,f.protocolSri);
  assert.deepEqual(f.authenticated.map(([name,,workflow])=>[name,workflow]),
   [['@mdbase-dev/connect-protocol','.github/workflows/publish-npm.yml'],['@mdbase-dev/ui','.github/workflows/publish-npm.yml']]);
  assert.deepEqual(plan.authentication.members.map(member=>member.name),['@mdbase-dev/connect-protocol','@mdbase-dev/ui']);
  await assert.rejects(loadOriginals({...f.options,authenticateNpm:async()=>{throw Error('SDK authentication refusal: @mdbase-dev/ui provenance source mismatch');}}),/provenance source mismatch/);
  await assert.rejects(loadOriginals({...f.options,fetchImpl:async url=>url.includes('connect-protocol')?new Response('wrong'):f.options.fetchImpl(url)}),/protocol registry archive integrity mismatch/);
 }finally{await rm(f.root,{recursive:true,force:true});}
});
it('refuses a unified pin whose members or archive do not match the one release',async()=>{
 for(const [label,change,message] of [
  ['protocol at another version',async f=>{const p=join(f.app,'package.json'),pkg=JSON.parse(await readFile(p,'utf8'));pkg.dependencies['@mdbase-dev/connect-protocol']='0.9.13';await writeFile(p,JSON.stringify(pkg));},/protocol must pin the unified SDK release version/],
  ['UI at another version',async f=>{const p=join(f.app,'package.json'),pkg=JSON.parse(await readFile(p,'utf8'));pkg.dependencies['@mdbase-dev/ui']='0.9.13';await writeFile(p,JSON.stringify(pkg));},/UI must pin the unified SDK release version/],
  ['legacy main ref',async f=>{const {pin}=await productionPin(f.root);await writeFile(join(f.app,'vendor',`sdk-production-${pin.version}.json`),JSON.stringify({...pin,publication:{...pin.publication,ref:'refs/heads/main'}}));},/production publication identity/],
  ['bundled dependency metadata',async f=>{const {pin}=await productionPin(f.root);await writeFile(join(f.app,'vendor',`sdk-production-${pin.version}.json`),JSON.stringify({...pin,bundledDependencies:[{name:'x'}]}));},/production publication identity/],
 ]) {
  const f=await unifiedFixture();
  try { await change(f);await assert.rejects(loadOriginals(f.options),message,label); }
  finally{await rm(f.root,{recursive:true,force:true});}
 }
});
it('refuses a legacy original relabelled as unified',async()=>{
 const f=await originalsFixture();
 try {
  const {pin,bytes}=await productionPin(f.root);
  // Repack the committed SDK into the legacy shape: protocol bundled from a file.
  const unpack=join(f.root,'legacy');await mkdir(unpack,{recursive:true});
  execFileSync('tar',['-xzf','-','-C',unpack],{input:bytes});
  const manifestPath=join(unpack,'package/package.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  manifest.dependencies['@mdbase-dev/connect-protocol']='file:vendor/protocol.tgz';manifest.bundleDependencies=['@mdbase-dev/connect-protocol'];
  await writeFile(manifestPath,JSON.stringify(manifest));
  const archive=join(f.root,'legacy.tgz'),repack=async()=>{execFileSync('tar',['-czf',archive,'-C',unpack,'package']);return readFile(archive);};
  const unified=signers(pin).unified;
  const bundled=await repack();
  assert.throws(()=>assertUnifiedSdk(unified,bundled),/unified SDK must take the protocol/);
  delete manifest.bundleDependencies;await writeFile(manifestPath,JSON.stringify(manifest));
  const filePinned=await repack();
  assert.throws(()=>assertUnifiedSdk(unified,filePinned),/unified SDK must take the protocol/);
 }finally{await rm(f.root,{recursive:true,force:true});}
});
