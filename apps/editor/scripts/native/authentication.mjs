// Authenticate data before installing or executing any application dependencies.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provenSource } from '../../../../scripts/continuous-sdk-release.mjs';
const repository='mdbase-dev/mdbase-connect';
const need=(ok,message)=>{if(!ok)throw Error('SDK authentication refusal: '+message);};
// The committed original names its signer. `publish-sdk-npm.yml` signed every
// legacy original (from main or its exact version tag) and remains valid for
// those archives. The unified `publish-npm.yml` publishes only from its reserved
// `v<version>` tag run and also publishes the protocol and UI at that version.
export const legacyWorkflow='publish-sdk-npm.yml',unifiedWorkflow='publish-npm.yml';
export function publisher(pin) {
 const publication=pin?.publication??{};
 const workflow=[legacyWorkflow,unifiedWorkflow].find(name=>publication.workflow==='.github/workflows/'+name);
 need(publication.repository===repository && workflow,'unknown SDK publisher');
 const refs=workflow===unifiedWorkflow?['refs/tags/v'+pin.version]:['refs/heads/main','refs/tags/v'+pin.version];
 need(refs.includes(publication.ref),'SDK publisher ref mismatch');
 return {workflow,unified:workflow===unifiedWorkflow,identity:`https://github.com/${repository}/.github/workflows/${workflow}@${publication.ref}`};
}
// A unified stable keeps the record of the qualified RC it was promoted from.
export function unifiedRelease(manifest,pin) {
 const candidate=manifest?.mdbaseRelease?.candidate;
 return manifest?.mdbaseRelease?.commit===pin.sourceCommit && typeof candidate==='string' &&
  candidate.startsWith(pin.version+'-rc.') && /^[1-9][0-9]*$/.test(candidate.slice(pin.version.length+4));
}
import { publicBytes } from '../../../../scripts/lib/github-release-download.mjs';
export { publicBytes };
// The release must be the exact, published tag. Its prerelease flag must agree
// with the version: plain semver (sdk-v0.1.2) is a normal release, a suffixed
// version (sdk-v0.1.0-beta.231) a prerelease. Trust still comes from the asset
// digests and the attestation check, not from these flags.
function publishedRelease(release,tag) {
 const version=tag.slice('sdk-v'.length);
 need(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version),'exact published SDK release required');
 need(release.tag_name===tag && release.draft===false && release.prerelease===version.includes('-'),'exact published SDK release required');
}
function releaseAsset(release,tag,name) {
 const matches=release.assets?.filter(asset=>asset.name===name)??[];
 need(matches.length===1 && /^sha256:[a-f0-9]{64}$/.test(matches[0].digest??''),'release asset digest required');
 need(matches[0].browser_download_url===`https://github.com/${repository}/releases/download/${tag}/${name}`,'release asset URL mismatch');
 return matches[0];
}
async function assetBytes(asset,fetchImpl,token) {
 if(!token)return publicBytes(asset.browser_download_url,fetchImpl);
 need(Number.isSafeInteger(asset.id) && asset.id>0,'release asset URL mismatch');
 return publicBytes(`https://api.github.com/repos/${repository}/releases/assets/${asset.id}`,fetchImpl,undefined,
  {accept:'application/octet-stream',authorization:`Bearer ${token}`});
}
export async function archiveBytes(url,fetchImpl=fetch,token=process.env.GITHUB_TOKEN) {
 const prefix=`https://github.com/${repository}/releases/download/`;
 if(!token || !url.startsWith(prefix))return publicBytes(url,fetchImpl);
 const match=/^(sdk-v[\w.-]+)\/(sdk-staging\.tgz(?:\.sigstore\.json)?)$/.exec(url.slice(prefix.length));
 need(match,'release asset URL mismatch');
 const [,tag,name]=match;
 const release=JSON.parse(await publicBytes(`https://api.github.com/repos/${repository}/releases/tags/${tag}`,fetchImpl,undefined,
  {authorization:`Bearer ${token}`}));
 publishedRelease(release,tag);
 return assetBytes(releaseAsset(release,tag,name),fetchImpl,token);
}
export async function authenticateProduction(pin,bytes,{fetchImpl=fetch,prove=provenSource}={}) {
 const {workflow,unified,identity}=publisher(pin);
 const url=`https://registry.npmjs.org/@mdbase-dev/sdk/${pin.version}`;
 const entry=JSON.parse(await publicBytes(url,fetchImpl));
 const sri='sha512-'+createHash('sha512').update(bytes).digest('base64');
 need(entry.name==='@mdbase-dev/sdk' && entry.version===pin.version && entry.dist?.integrity===sri && pin.sri===sri,'exact npm version/archive integrity mismatch');
 if(unified)need(unifiedRelease(entry,pin),'unified release record mismatch');
 const source=await prove('@mdbase-dev/sdk',{version:pin.version,entry,workflow});
 need(source.commit===pin.sourceCommit && source.identity===identity,'npm provenance source mismatch');
 return {kind:'npm-provenance',version:pin.version,source:source.commit};
}
// The unified release's other members: same version, signer, tag run and
// source as the SDK, at the integrity the frozen lock pins.
export async function authenticateMember(name,sri,pin,{fetchImpl=fetch,prove=provenSource}={}) {
 const {workflow,unified,identity}=publisher(pin);
 need(unified,'only a unified SDK release has npm members');
 const entry=JSON.parse(await publicBytes(`https://registry.npmjs.org/${name}/${pin.version}`,fetchImpl));
 need(entry.name===name && entry.version===pin.version && entry.dist?.integrity===sri,`exact npm ${name} version/integrity mismatch`);
 need(unifiedRelease(entry,pin),`${name} release record mismatch`);
 const source=await prove(name,{version:pin.version,entry,workflow});
 need(source.commit===pin.sourceCommit && source.identity===identity,`${name} provenance source mismatch`);
 return {kind:'npm-provenance',name,version:pin.version,source:source.commit};
}
export async function stagingArchive(pin,{fetchImpl=fetch,run=execFileSync,token=process.env.GITHUB_TOKEN}={}) {
 const {workflow}=publisher(pin);
 const tag=`sdk-v${pin.version}`;
 // The job token only lifts anonymous API/download limits; release metadata,
 // digests and attestations are still judged below, so it grants no trust.
 const api=token?{authorization:`Bearer ${token}`}:{};
 const release=JSON.parse(await publicBytes(`https://api.github.com/repos/${repository}/releases/tags/${tag}`,fetchImpl,undefined,api));
 publishedRelease(release,tag);
 const archive=releaseAsset(release,tag,'sdk-staging.tgz'),bundle=releaseAsset(release,tag,'sdk-staging.tgz.sigstore.json');
 const download=async a=>{
  const bytes=await assetBytes(a,fetchImpl,token);
  need('sha256:'+createHash('sha256').update(bytes).digest('hex')===a.digest,'staging release archive/bundle digest mismatch');
  return bytes;
 };
 const bytes=await download(archive),proof=await download(bundle);
 const directory=await mkdtemp(join(tmpdir(),'editor-sdk-auth-'));
 try {
  const path=join(directory,'sdk-staging.tgz'),bundlePath=path+'.sigstore.json';
  await writeFile(path,bytes);await writeFile(bundlePath,proof);
  run('gh',['attestation','verify',path,'--bundle',bundlePath,'--repo',repository,
   '--signer-workflow',`${repository}/.github/workflows/${workflow}`,
   '--source-ref',pin.publication.ref,'--source-digest',pin.sourceCommit],{stdio:['ignore','pipe','pipe']});
 } catch(error) {
  const reason=error.code==='ENOENT'?'gh executable unavailable':'verification failed';
  throw Error('SDK authentication refusal: staging attestation '+reason);
 }
 finally {await rm(directory,{recursive:true,force:true});}
 return {bytes,path:archive.browser_download_url,authentication:{kind:'github-attestation',version:pin.version,source:pin.sourceCommit,sha256:archive.digest.slice(7)}};
}
