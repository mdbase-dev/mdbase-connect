// Source-owned Pages STATIC policy, never an artifact-provided auth/control flag.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyServedBytes } from './native-publish-bytes.mjs';
import { assertAncestor } from './refs.mjs';
const repoRoot=fileURLToPath(new URL('../../../../',import.meta.url));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const controlNames=new Set(['_headers','_redirects','_routes.json']);
const isControl=path=>controlNames.has(path.split('/').at(-1));
// Bound on one complete verification of one origin.
export const DEPLOYMENT_VERIFY_MS=180000;
const HEADER_MAX_ATTEMPTS=4,HEADER_RETRY_DELAY_MS=30000;
// The policy is the candidate commit's reviewed source, read as Git object data
// (no filters, no candidate execution) after re-proving it is a main ancestor.
// Main can move during a publication; its later copies never judge a candidate.
export function sourcePolicy(sha,root=repoRoot) {
 if(!/^[a-f0-9]{40}$/.test(sha??''))throw Error('Hosting policy requires a full source SHA');
 assertAncestor({sha},root);
 const blob=name=>execFileSync('git',['cat-file','blob',`${sha}:apps/editor/public/${name}`],{cwd:root,stdio:['ignore','pipe','pipe'],maxBuffer:1024*1024});
 return Object.freeze({'_headers':blob('_headers'),'_redirects':blob('_redirects')});
}
function assertPolicyInventory(inventory,policy) {
 for(const [name,bytes] of Object.entries(policy)) {
  const item=inventory.find(a=>a.path===name);
  if(item?.sha256!==hash(bytes) || item.bytes!==bytes.length)throw Error('Unreviewed hosting control '+name);
 }
 for(const item of inventory) {
  if((isControl(item.path) && !Object.hasOwn(policy,item.path)) || item.path==='_worker.js' || item.path.startsWith('_worker.js/') || item.path.startsWith('functions/'))
   throw Error('Unreviewed executing Pages Worker/route/control '+item.path);
 }
}
export async function assertHostingSource(root,inventory,policy) {
 assertPolicyInventory(inventory,policy);
 for(const [name,bytes] of Object.entries(policy))if(!(await readFile(join(root,name))).equals(bytes))throw Error('Source policy bytes changed '+name);
}
// A partial policy can omit entire source directives. Different directive
// values, duplicates and extra directives are conflicting evidence.
function missingDirectives(actual,expected,separator) {
 if(actual===null)return true;
 if(!separator)return false;
 const wanted=expected.split(separator).map(part=>part.trim());
 const seen=actual.split(separator).map(part=>part.trim());
 return seen.length<wanted.length && new Set(seen).size===seen.length && seen.every(part=>wanted.includes(part));
}
function checkHeaders(response,path,immutable,headersPolicy) {
 // Pages canonical HTML redirects are validated by the shared helper. Header
 // policy applies to the final static response, not CDN-generated redirects.
 if([301,302,303,307,308].includes(response.status))return;
 const lines=headersPolicy.split('\n');
 let section,missing;
 for(const line of lines) {
  if(line && !line.startsWith(' ')){section=line;continue;}
  const match=/^  ([^:]+): (.+)$/.exec(line);
  if(!match || section!=='/*')continue;
  // The edge can revalidate an unchanged file on the alias and keep the previous
  // build's headers. The immutable URL proves the policy on every file; documents
  // are where these headers take effect, so the alias must prove it there.
  if(!immutable && !response.headers.get('content-type')?.includes('text/html'))continue;
  const [,name,expected]=match,actual=response.headers.get(name);
  if(actual===expected)continue;
  const detail='Live source-owned header policy mismatch: '+name;
  const separator={'strict-transport-security':';','content-security-policy':';','permissions-policy':','}[name.toLowerCase()];
  if(!missingDirectives(actual,expected,separator))throw Error(detail);
  missing??=detail;
 }
 const cache=response.headers.get('cache-control');
 if(path==='/.well-known/mdbase-app.json' && cache!=='no-store') {
  if(cache!==null)throw Error('Manifest cache policy mismatch');
  missing??='Manifest cache policy mismatch';
 }
 if(path.startsWith('/assets/')) {
  const actual=cache?.toLowerCase().split(',').map(s=>s.trim())??[];
  if(!['public','max-age=0','must-revalidate'].every(s=>actual.includes(s))) {
   if(!missingDirectives(cache?.toLowerCase()??null,'public, max-age=0, must-revalidate',','))throw Error('Asset cache policy mismatch');
   missing??='Asset cache policy mismatch';
  }
 }
 if(response.status!==200)return missing;
 const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
 if(path.endsWith('.wasm') && type!=='application/wasm')throw Error('Live WASM MIME policy mismatch');
 if(/\.(m?js)$/.test(path) && !['text/javascript','application/javascript'].includes(type))throw Error('Live JS MIME policy mismatch');
 if(path.endsWith('.json') && type!=='application/json')throw Error('Live JSON MIME policy mismatch');
 return missing;
}
export async function verifyHosting({origin,inventory,deployment,policy,fetchImpl=fetch,totalTimeoutMs=DEPLOYMENT_VERIFY_MS,
 headerMaxAttempts=HEADER_MAX_ATTEMPTS,headerRetryDelayMs=HEADER_RETRY_DELAY_MS,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),...options}) {
 if(!['https://editor-staging.mdbase.dev','https://editor.mdbase.dev'].includes(origin)
   && !(origin===deployment?.url && /^https:\/\/[a-f0-9]{8,32}\.mdbase-editor\.pages\.dev$/.test(origin)))throw Error('Nonapproved verification origin');
 if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(deployment?.id??''))throw Error('Actual deployment UUID required BEFORE served checks');
 assertPolicyInventory(inventory,policy);
 const headersPolicy=policy._headers.toString('utf8');
 const duration=Math.min(totalTimeoutMs,DEPLOYMENT_VERIFY_MS);
 if(!Number.isFinite(duration) || duration<=0)throw Error('Invalid verification deadline');
 const deadline=performance.now()+duration;
 const remaining=()=>Math.max(0,Math.floor(deadline-performance.now()));
 if(!Number.isSafeInteger(headerMaxAttempts) || headerMaxAttempts<1 || headerMaxAttempts>5 ||
    !Number.isSafeInteger(headerRetryDelayMs) || headerRetryDelayMs<0 || (headerMaxAttempts-1)*headerRetryDelayMs>120000)
  throw Error('Invalid header retry bound');
 const failures=[],probes=[],pending=new Map(),headerAttemptsByPath={};
 let headerAttempts=1;
 const transport=async(url,init,asset=true)=>{
  const response=await fetchImpl(url,init);
  const path=new URL(url).pathname,immutable=origin===deployment.url;
  if(Object.hasOwn(headerAttemptsByPath,path))headerAttemptsByPath[path]++;
  try {
   const missing=checkHeaders(response,path,immutable,headersPolicy);
   if(missing) {
    if(!immutable || !asset || response.status!==200)throw Error(missing);
    pending.set(path,{path,reason:'trusted-live-header-policy-failed',detail:missing});
    headerAttemptsByPath[path]??=1;
   }
  } catch(error) {
   if(immutable)headerAttemptsByPath[path]??=1;
   failures.push({path,reason:'trusted-live-header-policy-failed',detail:error.message});
  }
  return response;
 };
 const probe=async(path,status,item)=>{
  let timer,reader,controller=new AbortController();
  const timeout=Math.min(15000,remaining());
  if(timeout<=0)throw Error('publication-timeout');
  try {
   return await Promise.race([(async()=>{
    const url=origin+path;
    const response=await transport(url,{method:'GET',redirect:'manual',credentials:'omit',cache:'no-store',headers:{'Accept-Encoding':'identity'},signal:controller.signal},false);
    if(response.redirected || (response.url && response.url!==url) || response.status!==status)throw Error('Live route/status mismatch');
    const digest=createHash('sha256');let bytes=0;
    reader=response.body.getReader();
    for(;;) {
     const part=await reader.read();if(part.done)break;
     if(controller.signal.aborted || remaining()<=0)throw Error('publication-timeout');
     bytes+=part.value.length;if(bytes>item.bytes || bytes>2*1024*1024)throw Error('Live route body bound');digest.update(part.value);
    }
    if(bytes!==item.bytes || digest.digest('hex')!==item.sha256)throw Error('Live route original bytes mismatch');
    probes.push({path,status,sha256:item.sha256,bytes});
   })(),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('publication-timeout'));},timeout);})]);
  } finally {clearTimeout(timer);controller.abort();try{Promise.resolve(reader?.cancel()).catch(()=>{});}catch{}}
 };
 const index=inventory.find(a=>a.path==='index.html'),notFound=inventory.find(a=>a.path==='404.html');
 if(!index || !notFound)throw Error('Missing route originals');
 // Callback is an internal 200 rewrite to exact index, NOT a 302/login redirect.
 for(const [path,status,item] of [['/connect',200,index],['/connect/retired',200,index],['/__editor_native_policy_missing__',404,notFound],['/_headers',404,notFound],['/_redirects',404,notFound],['/_routes.json',404,notFound],['/_worker.js',404,notFound]]) {
  try {await probe(path,status,item);}catch{failures.push({path,reason:'trusted-live-route/header-policy-failed'});}
 }
 const responseBudget={bytes:0};
 let bytes;
 try {
  if(remaining()<=0)throw Error('publication-timeout');
  // No artifact mappings/options accepted at the CLI. Shared verifier covers ALL
  // actual servable bytes, incl .well-known, static SW, SDK Worker, native/SQLite.
  bytes=await verifyServedBytes(origin,inventory,{...options,sleep,fetch:transport,totalTimeoutMs:remaining()},responseBudget);
 } catch(error) {bytes={verified:[],unverified:inventory.filter(a=>isControl(a.path)),failures:[{path:'*',reason:error.message}]};}
 failures.push(...bytes.failures);
 // Re-observe only the affected inventory URLs. Prove bytes and headers on
 // the same GET using the original verifier and the remaining origin deadline.
 const assets=new Map(bytes.verified.map(item=>[new URL(item.url).pathname,item]));
 // A byte retry can finish at a different canonical URL. Only replace header
 // evidence for the URL where the inventory bytes were actually verified.
 for(const [path,failure] of pending)if(!assets.has(path)) {
  failures.push(failure);
  pending.delete(path);
 }
 for(let attempt=2;pending.size && !failures.length && attempt<=headerMaxAttempts;attempt++) {
  if(remaining()<=headerRetryDelayMs)break;
  await sleep(headerRetryDelayMs);
  for(const path of [...pending.keys()]) {
   const budget=remaining();
   if(!budget || failures.length)break;
   const item=assets.get(path);
   pending.delete(path);
   headerAttempts=attempt;
   const retried=await verifyServedBytes(origin,[item],{...options,fetch:transport,totalTimeoutMs:budget,
    attempts:1,urlMapping:{[item.path]:path}},responseBudget);
   failures.push(...retried.failures);
  }
 }
 failures.push(...pending.values());
 const controls=failures.length===0?bytes.unverified.filter(a=>['_headers','_redirects'].includes(a.path)).map(({reason,...a})=>({...a,policy:'trusted-source-and-live-probes',probes})):[];
 const unverified=bytes.unverified.filter(a=>!controls.some(c=>c.path===a.path));
 return {...bytes,failures,unverified,controls,probes,headerAttempts,headerAttemptsByPath,ok:failures.length===0 && unverified.length===0 && bytes.verified.length+controls.length===inventory.length};
}
// The immutable report includes targeted header re-observations. Its outcome is final.
// Only after it has fully proven the exact bytes and source-owned policy is the
// custom alias re-verified, read-only, inside a bounded settle window, because
// the alias can keep serving the previous deployment while Pages propagates.
// A changed _headers policy is the slow case: the edge revalidates HTML whose
// bytes did not change (404.html) and keeps the previous policy headers for
// minutes, so five minutes was not enough (staging, November 15, 2026). The
// alias is not cache-busted: a fresh cache key proves only what the immutable
// URL already proved, not what the alias serves.
// Every attempt is a complete verification; a failed attempt is never accepted,
// and nothing is rebuilt or redeployed. The protected job handles recovery.
export const ALIAS_SETTLE_MS=900000;
const ALIAS_RETRY_DELAY_MS=30000,ALIAS_MIN_ATTEMPT_MS=30000;
const attemptSummary=(report,startedMs)=>({startedMs:Math.round(startedMs),ok:report.ok===true,
 failures:(report.failures??[]).slice(0,20),failureCount:report.failures?.length??0,unverifiedCount:report.unverified?.length??0});
export async function verifyPublication({plan,inventory,deployment,policy,verify=verifyHosting,now=()=>performance.now(),
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),deploymentTimeoutMs=DEPLOYMENT_VERIFY_MS,aliasSettleMs=ALIAS_SETTLE_MS,
  aliasRetryDelayMs=ALIAS_RETRY_DELAY_MS,aliasMinAttemptMs=ALIAS_MIN_ATTEMPT_MS,headerMaxAttempts,headerRetryDelayMs}) {
 if(deployment?.sourceSha!==plan?.sha || deployment?.pagesBranch!==plan?.pagesBranch)throw Error('Deployment/source/target mismatch');
 // One candidate policy for the immutable URL and every alias attempt.
 policy??=sourcePolicy(plan.sha);
 const start=now(),reports=[],aliasAttempts=[];
 const immutable={origin:deployment.url,...await verify({origin:deployment.url,inventory,deployment,policy,totalTimeoutMs:deploymentTimeoutMs,
  headerMaxAttempts,headerRetryDelayMs,sleep})};
 reports.push(immutable);
 if(plan.origin!==deployment.url) {
  const deadline=now()+aliasSettleMs;
  let alias;
  for(;;) {
   const startedMs=now()-start;
   alias={origin:plan.origin,...await verify({origin:plan.origin,inventory,deployment,policy,totalTimeoutMs:Math.min(DEPLOYMENT_VERIFY_MS,Math.max(1,deadline-now()))})};
   aliasAttempts.push(attemptSummary(alias,startedMs));
   // A failed immutable deployment is not waited out: record one alias report only.
   if(alias.ok===true || immutable.ok!==true || deadline-now()<aliasRetryDelayMs+aliasMinAttemptMs)break;
   await sleep(aliasRetryDelayMs);
  }
  reports.push(alias);
 }
 const alias=reports.find(r=>r.origin===plan.origin);
 return {...alias,origins:reports,aliasAttempts,ok:reports.length===2 && reports.every(r=>r.ok===true)};
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
 try {
  const [planPath,inventoryPath,deploymentPath]=process.argv.slice(2);
  const json=async path=>JSON.parse(await readFile(path,'utf8'));
  const result=await verifyPublication({plan:await json(planPath),inventory:await json(inventoryPath),deployment:await json(deploymentPath),
   headerMaxAttempts:Number(process.env.EDITOR_HEADER_MAX_ATTEMPTS??HEADER_MAX_ATTEMPTS),
   headerRetryDelayMs:Number(process.env.EDITOR_HEADER_RETRY_DELAY_MS??HEADER_RETRY_DELAY_MS)});
  console.log(JSON.stringify(result,null,2));
  if(!result.ok) {
   // stdout is the receipt file, so say why on stderr for the job log.
   for(const report of result.origins)for(const f of (report.failures??[]).slice(0,10))
    console.error(`${report.ok?'ok':'FAILED'} ${report.origin}: ${f.path} ${f.reason}${f.detail?` (${f.detail})`:''}`);
   for(const report of result.origins)if(report.unverified?.length)console.error(`${report.origin}: ${report.unverified.length} unverified`);
   console.error('Editor hosting verification failed.');
   process.exitCode=1;
  }
 }catch(error){console.log(JSON.stringify({ok:false,error:error.message}));console.error('Editor hosting verification failed: '+error.message);process.exitCode=1;}
}
