import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { parse } from 'yaml';
import { assertProtocolArchive, productionPin } from './originals.mjs';
import { publisher } from './authentication.mjs';
import { assertEntryAsset, smoke } from './smoke.mjs';
import { installTool } from './tool.mjs';
import { verifyProvenanceBundle } from '../../../../scripts/continuous-sdk-release.mjs';
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const source='abcdef123456'+'0'.repeat(28);

it('passes identity policy in the DSSE second argument and refuses a wrong certificate identity',async()=>{
 const identity='https://github.com/mdbase-dev/mdbase-connect/.github/workflows/publish-sdk-npm.yml@refs/heads/main';
 // Model sigstore's overloaded API: a third argument is discarded for DSSE.
 const verify=async(bundle,options)=>{
  if(options?.certificateIdentityURI && bundle.identity!==options.certificateIdentityURI)throw Error('certificate identity refused');
  assert.equal(options.certificateIssuer,'https://token.actions.githubusercontent.com');
  assert.equal(options.tlogThreshold,1);assert.equal(options.ctLogThreshold,1);
 };
 await verifyProvenanceBundle({identity},{identity},verify);
 await assert.rejects(verifyProvenanceBundle({identity:'https://github.com/other/repository/.github/workflows/publish.yml@refs/heads/main'},{identity},verify),/identity refused/);
 const auth=await readFile(root+'apps/editor/scripts/native/authentication.mjs','utf8');
 assert.match(auth,/prove=provenSource/,'Editor must use the same corrected live SDK verifier');
});
it('cryptographically refuses a real public npm bundle when its certificate identity differs from policy',{timeout:120000},async()=>{
 const {pin}=await productionPin(root);
 const response=await fetch(pin.publication.attestations,{signal:AbortSignal.timeout(30000),redirect:'error'});
 assert.equal(response.ok,true);
 const proofs=(await response.json()).attestations.filter(a=>a.predicateType==='https://slsa.dev/provenance/v1');
 assert.equal(proofs.length,1);
 // The committed pin names its signer (legacy publish-sdk-npm.yml or unified publish-npm.yml).
 const {identity}=publisher(pin);
 await verifyProvenanceBundle(proofs[0].bundle,{identity});
 const other=identity.includes('/publish-npm.yml@')?identity.replace('/publish-npm.yml@','/publish-sdk-npm.yml@'):identity.replace('/publish-sdk-npm.yml@','/publish-npm.yml@');
 await assert.rejects(verifyProvenanceBundle(proofs[0].bundle,{identity:other}),error=>error.code==='UNTRUSTED_SIGNER_ERROR');
 await assert.rejects(verifyProvenanceBundle(proofs[0].bundle,{identity:'https://github.com/other/repo/.github/workflows/publish.yml@refs/heads/main'}),
  error=>error.code==='UNTRUSTED_SIGNER_ERROR');
});
it('refuses any direct protocol bytes that differ from the SDK authenticated bundled archive',async()=>{
 // A legacy original bundles the protocol; build one so this holds whichever signer the committed pin names.
 const directory=await mkdtemp(join(tmpdir(),'editor-legacy-protocol-'));
 try {
  const protocol=Buffer.from('legacy bundled protocol archive');
  await mkdir(join(directory,'package/vendor'),{recursive:true});
  await writeFile(join(directory,'package/package.json'),'{}');
  await writeFile(join(directory,'package/vendor/protocol.tgz'),protocol);
  const bytes=execFileSync('tar',['-czf','-','-C',directory,'package']);
  const pin={bundledDependencies:[{name:'@mdbase-dev/connect-protocol',member:'package/vendor/protocol.tgz',bytes:protocol.length,
   sha256:createHash('sha256').update(protocol).digest('hex')}]};
  assertProtocolArchive(pin,bytes,protocol);
  assert.throws(()=>assertProtocolArchive(pin,bytes,Buffer.from('different archive')),/byte-identical/);
  assert.throws(()=>assertProtocolArchive({...pin,bundledDependencies:pin.bundledDependencies.map(d=>({...d,sha256:'0'.repeat(64)}))},bytes,protocol),/metadata mismatch/);
  assert.throws(()=>assertProtocolArchive({bundledDependencies:[]},bytes,protocol),/one SDK bundled protocol required/);
 }finally{await rm(directory,{recursive:true,force:true});}
});
it('scopes the read-only job token to SDK intake rather than dependency installation',async()=>{
 const {jobs,permissions}=parse(await readFile(root+'.github/workflows/editor-pages.yml','utf8'));
 assert.equal(permissions.contents,'read');
 assert.equal(jobs['native-build'].env.GITHUB_TOKEN,undefined);
 assert.equal(jobs['native-build'].permissions,undefined);
 for(const command of ['publisher.mjs guard','install-inputs.mjs','build.mjs']) {
  const step=jobs['native-build'].steps.find(step=>step.run?.includes('native/'+command));
  assert.equal(step.env.GITHUB_TOKEN,'${{ github.token }}');
 }
 const install=jobs['native-build'].steps.find(step=>step.run?.startsWith('pnpm install'));
 assert.equal(install.env?.GITHUB_TOKEN,undefined);
 const installCommands=install.run.split(/&&|\|\||[;\n{}]/).map(part=>part.trim()).filter(part=>part.startsWith('pnpm install'));
 assert.equal(installCommands.length,2);
 for(const command of installCommands) {
  for(const flag of ['--frozen-lockfile','--ignore-scripts','--ignore-pnpmfile','--child-concurrency=1']) {
   assert.ok(command.includes(flag),`native-build install command missing ${flag}`);
  }
 }
 const guard=jobs['native-deploy'].steps.find(step=>step.run?.includes('publisher.mjs guard'));
 assert.ok(guard['timeout-minutes']*60000>5*30000+5000+20000+60000+120000);
});
it('protected jobs only execute workflow-owned helpers, with ancestry checks before candidate data and upload',async()=>{
 const {jobs}=parse(await readFile(root+'.github/workflows/editor-pages.yml','utf8'));
 for(const name of ['native-inputs','native-deploy','production-recovery']) {
  const job=jobs[name],checkout=job.steps.filter(s=>s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout[0].with.ref,'${{ github.sha }}');
  const ancestry=job.steps.findIndex(s=>s.run?.includes('refs.mjs'));
  if(name!=='production-recovery')assert.ok(ancestry>0);
  for(const step of job.steps) {
   assert.notEqual(step['working-directory'],'candidate');
   assert.doesNotMatch(step.run??'',/(?:node|bash|source|import|cd)\s+[^\n]*candidate/);
  }
  assert.notEqual(job.defaults?.run?.['working-directory'],'candidate');
  const candidate=job.steps.findIndex(s=>s.with?.path==='candidate');
  if(candidate>=0)assert.ok(ancestry<candidate);
 }
 const deploy=jobs['native-deploy'],upload=deploy.steps.find(s=>s.id==='upload');
 assert.match(upload.run,/refs\.mjs/);
 assert.equal(upload['timeout-minutes'],7);
 assert.ok(deploy.steps.every(step=>step['timeout-minutes']>0),'all protected preparation and publication steps have independent bounds');
 assert.ok(deploy.steps.reduce((sum,step)=>sum+step['timeout-minutes'],0)<deploy['timeout-minutes'],'job deadline must outlive every step bound, including recovery and receipts');
 for(const step of deploy.steps.filter(s=>s.id==='deployment')) {
  assert.match(step.if,/always\(\)/);
  assert.match(step.if,/upload.outcome == 'failure'/);assert.match(step.if,/upload.outcome == 'cancelled'/);
 }
 assert.doesNotMatch(JSON.stringify(deploy),/rollback\.mjs recover/);
 assert.equal(deploy.steps[0].run,'test "$GITHUB_RUN_ATTEMPT" = 1');
 const point=deploy.steps.findIndex(s=>s.with?.name?.startsWith('editor-production-recovery-point-'));
 assert.ok(point>=0 && point<deploy.steps.indexOf(upload),'recovery point is stored before upload');
 const smokeJob=jobs.smoke;
 assert.equal(smokeJob.environment,undefined);
 assert.doesNotMatch(JSON.stringify(smokeJob),/secrets\./);
 assert.ok(smokeJob.steps.filter(s=>s.uses?.startsWith('actions/checkout@')).every(s=>s.with.ref==='${{ github.sha }}'));
 assert.equal(smokeJob.needs,'native-deploy');
 const recovery=jobs['production-recovery'];
 assert.match(recovery.if,/^always\(\)/);
 // Implicit deployments would record this run's main head instead of the built source.
 for(const name of ['native-inputs','native-deploy','production-recovery'])assert.equal(jobs[name].environment.deployment,false,name);
 const record=jobs['deployment-record'];
 assert.equal(record.environment,undefined);
 assert.deepEqual(record.permissions,{deployments:'write'});
 assert.deepEqual(record.needs,['native-deploy','smoke','production-recovery']);
 assert.match(record.if,/^always\(\)/);assert.match(record.if,/native-deploy.result != 'skipped'/);
 assert.equal(record.env.PUBLISHED,"${{ needs.native-deploy.result == 'success' && needs.smoke.result == 'success' }}");
 const script=record.steps.map(s=>s.run).join('\n');
 assert.match(script,/ref: \$sha/);assert.match(script,/source_sha: \$sha/);
 assert.match(script,/--arg suffix "-\$\{SOURCE_SHA:0:12\}\.js"/);
 assert.match(script,/required_contexts: \[\]/);assert.match(script,/auto_merge: false/);
 assert.doesNotMatch(script,/GITHUB_SHA|github\.sha/);
 assert.match(recovery.if,/native-deploy.result != 'skipped'/);
 assert.match(recovery.if,/needs\.smoke\.result != 'success'/);
 assert.doesNotMatch(recovery.if,/native-deploy.result == 'success'/);
 assert.equal(recovery.steps.find(s=>s.run?.includes('rollback.mjs')).run.match(/rollback\.mjs (\w+)/)[1],'recover');
});
for(const kind of ['publisher','smoke']) it(`accepts the committed ${kind} lock and installs only with scripts disabled`,async()=>{
 const base=await mkdtemp(join(tmpdir(),'editor-tool-test-'));
 try {
  const name=kind==='publisher'?'wrangler':'playwright';
  await assert.rejects(installTool(base,{kind,run(file,args,{cwd}){
   assert.equal(file,'npm');assert.ok(args.includes('--ignore-scripts'));
   throw Error('install reached '+cwd.length);
  }}),/install reached/,name);
 }finally{await rm(base,{recursive:true,force:true});}
});
function browserDouble({pageError=false,fence=false,csp=false,entrySource=source,missingSignIn=false,unsynced=false,bodyText=''}={}) {
 const listeners={},events=[];
 const page={on:(event,fn)=>{listeners[event]=fn;},
  goto:async(url,options)=>{
   events.push(url);assert.equal(options.waitUntil,'networkidle');
   if(pageError)listeners.pageerror(Error('private error never retained'));
   if(fence)listeners.console({text:()=> 'readiness_fenced'});
   if(csp)listeners.console({text:()=>"Loading https://static.cloudflareinsights.com/beacon.min.js violates Content Security Policy"});
   return {status:()=>200};
  },
  locator:selector=>selector==='body'?{innerText:async()=>bodyText}:{evaluateAll:async()=>[`https://editor.mdbase.dev/assets/index-a1-${entrySource.slice(0,12)}.js`,'https://static.cloudflareinsights.com/beacon.min.js/v1']},
  getByRole:(role,options)=>{
   const first={button:'Sign in',status:'Saved only in this browser'};
   assert.equal(options.name,first[role]);assert.equal(options.exact,true);
   const shown=role==='status'?unsynced:!unsynced;
   const locator={isVisible:async()=>shown,first:()=>locator,
    or:other=>{const either={first:()=>either,waitFor:async()=>{if(missingSignIn)throw Object.assign(Error('Timeout 60000ms exceeded: private page text'),{name:'TimeoutError'});}};return either;}};
   return locator;
  }
 };
 const context={newPage:async()=>page,newCDPSession:async()=>({send:async(method,args)=>{events.push(method);if(method.endsWith('setCacheDisabled'))assert.equal(args.cacheDisabled,true);}}),
  request:{get:async()=>({ok:()=>true,body:async()=>Buffer.from('entry')})}};
 return {events,chromium:{launch:async()=>({newContext:async options=>{assert.equal(options.serviceWorkers,'block');assert.match(options.extraHTTPHeaders['Cache-Control'],/no-store/);return context;},close:async()=>events.push('closed')})}};
}
it('smoke checks a fresh source-bound entry and first screen, ignores beacon CSP console noise, but refuses page errors and fences',async()=>{
 const good=browserDouble({csp:true});
 assert.deepEqual(await smoke(good.chromium,source),{ok:true,source:source.slice(0,12),signIn:true,unsynced:false,cacheDisabled:true});
 assert.deepEqual(await smoke(browserDouble({unsynced:true}).chromium,source),{ok:true,source:source.slice(0,12),signIn:false,unsynced:true,cacheDisabled:true});
 assert.ok(good.events.includes('Network.setCacheDisabled'));assert.ok(good.events.includes('closed'));
 assert.throws(()=>assertEntryAsset('https://editor.mdbase.dev/assets/index-other.js',source),/source-mismatch/);
 assert.doesNotThrow(()=>assertEntryAsset(`https://editor-staging.mdbase.dev/assets/index-x-${source.slice(0,12)}.js`,source,'staging'));
 assert.throws(()=>assertEntryAsset(`https://editor.mdbase.dev/assets/index-x-${source.slice(0,12)}.js`,source,'staging'),/source-mismatch/);
 assert.throws(()=>assertEntryAsset(`https://editor.mdbase.dev/assets/index-x-${source.slice(0,12)}.js`,source,'lab'),/invalid-source/);
 for(const options of [{pageError:true},{fence:true},{missingSignIn:true},{bodyText:"Can't continue"},{entrySource:'1'.repeat(40)}]) {
  const bad=browserDouble(options);
  await assert.rejects(smoke(bad.chromium,source));assert.ok(bad.events.includes('closed'));
 }
 await assert.rejects(smoke(browserDouble({missingSignIn:true}).chromium,source),{message:'first-screen-timeout'});
 await assert.rejects(smoke(browserDouble({unsynced:true,bodyText:"Can't continue"}).chromium,source),{message:'first-screen-blocked'});
 await assert.rejects(smoke(browserDouble({fence:true}).chromium,source),{message:'readiness-fenced'});
 await assert.rejects(smoke({launch:async()=>{throw Error('Executable missing at /private/path');}},source),{message:'launch-error'});
});
