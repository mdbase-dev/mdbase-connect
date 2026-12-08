import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { allocateVersion, api, candidateVersion, compareVersions, gh, git, latestRelease, releaseVersion, repository, requireGreenMain, requireRunning } from "./lib/continuous-client-release.mjs";

import { ensureSdkRelease } from "./publish-sdk-prerelease.mjs";
import { readProductionRelease } from "./verify-client-publication.mjs";
import { sdkPackages } from "./lib/sdk-publication.mjs";
import { archiveName, candidateReceipt, preparePromotion, stampQualifiedWorkspace } from "./lib/npm-promotion.mjs";

const registry = "https://registry.npmjs.org";
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const sdkDirectory = "runtime/packages/sdk";
const workflow = "publish-npm.yml";
const schema = "mdbase-npm-line/1";

// Load the checked-out candidate's own package manifest list, never main's
// cached module, so legitimately added or deleted packages on main never
// conflict with an older checked-out production tree.
export async function candidatePublicPackages(commit) {
  assert.match(commit ?? "", /^[a-f0-9]{40}$/);
  const { publicPackages } = await import(`${pathToFileURL(resolve("scripts/public-packages.mjs")).href}?commit=${commit}`);
  return [...await publicPackages(), ...Object.values(sdkPackages).map(name => ({ name, directory: sdkDirectory }))];
}

// A 404 can mean "published but not yet visible". It is still a refusal for
// every caller except the post-publish observation, which waits it out.
export class RegistryMissing extends Error {
  constructor(path) {
    super(`npm registry read refused: HTTP 404 (${path})`);
    this.name = "RegistryMissing";
  }
}

// A 429 or 5xx is a passing registry or CDN failure, not a verdict on the
// package. Like RegistryMissing it fails every caller except the post-publish
// observation. Every other non-OK status stays an ordinary assertion failure.
export class RegistryUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = "RegistryUnavailable";
  }
}

const unavailable = status => status === 429 || status >= 500;

async function registryJson(path) {
  const response = await fetch(`${registry}/${path}`, { redirect: "error", cache: "no-store",
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) throw new RegistryMissing(path);
  if (unavailable(response.status)) throw new RegistryUnavailable(`npm registry read refused: HTTP ${response.status} (${path})`);
  assert(response.ok, `npm registry read refused: HTTP ${response.status}`);
  return response.json();
}

// The two new names start with Callum's explicit bootstrap under the bootstrap tag.
// The registry adds its own 0.0.0-stage placeholder when a new name is first
// published; it is never a product version, so it does not end the bootstrap.
export const registryStagePlaceholder = "0.0.0-stage";
export function bootstrapOnly(metadata) {
  const versions = Object.keys(metadata.versions ?? {});
  return metadata["dist-tags"]?.bootstrap === "0.0.0-bootstrap.0" && versions.includes("0.0.0-bootstrap.0")
    && versions.every(v => v === "0.0.0-bootstrap.0" || v === registryStagePlaceholder || candidateVersion.test(v));
}

export function publicationBaseline(metadata, item, workflow) {
  assert.equal(metadata.name, item.name);
  const versions = Object.keys(metadata.versions ?? {});
  assert(versions.length > 0, `Bootstrap ${item.name} before enabling trusted publishing.`);
  // Ordering refuses unknown version forms; 0.0.x bootstrap versions are never a baseline.
  const version = [...versions].sort(compareVersions).findLast(value => !candidateVersion.test(value));
  assert(version, "A stable publication baseline is required.");
  assert(!version.startsWith("0.0."), "A provenance-qualified baseline is required.");
  const entry = metadata.versions[version];
  assert.equal(entry.name, item.name);
  assert.equal(entry.version, version);
  assert.match(entry.dist?.integrity ?? "", /^sha512-[A-Za-z0-9+/]+={0,2}$/);
  return { version, entry, workflow, versions };
}

export function provenanceSource(bundle, baseline, name) {
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  assert.equal(statement.predicateType, "https://slsa.dev/provenance/v1");
  const subject = statement.subject;
  assert.equal(subject.length, 1);
  assert.equal(subject[0].name, `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${baseline.version}`);
  const integrity = Buffer.from(baseline.entry.dist.integrity.slice("sha512-".length), "base64").toString("hex");
  assert.equal(subject[0].digest.sha512, integrity);
  const definition = statement.predicate.buildDefinition;
  const workflow = definition.externalParameters.workflow;
  assert.equal(workflow.repository, `https://github.com/${repository}`);
  const allowed = Array.isArray(baseline.workflow) ? baseline.workflow : [baseline.workflow];
  assert(allowed.some(file => workflow.path === `.github/workflows/${file}`));
  assert(["refs/heads/main", `refs/tags/v${baseline.version}`].includes(workflow.ref));
  assert.equal(definition.resolvedDependencies.length, 1);
  const source = definition.resolvedDependencies[0];
  assert.equal(source.uri, `git+https://github.com/${repository}@${workflow.ref}`);
  assert.match(source.digest.gitCommit, /^[a-f0-9]{40}$/);
  return { commit: source.digest.gitCommit,
    identity: `https://github.com/${repository}/${workflow.path}@${workflow.ref}` };
}

export async function provenSource(name, baseline, { readRegistry = registryJson, verifyBundle = verifyProvenanceBundle } = {}) {
  const attestations = await readRegistry(`-/npm/v1/attestations/${encodeURIComponent(name)}@${baseline.version}`);
  const proofs = attestations.attestations.filter(item => item.predicateType === "https://slsa.dev/provenance/v1");
  assert.equal(proofs.length, 1, "Exactly one npm provenance attestation is required.");
  const bundle = proofs[0].bundle;
  const source = provenanceSource(bundle, baseline, name);
  await verifyBundle(bundle, source);
  return source;
}

export async function verifyProvenanceBundle(bundle, source, verifier) {
  // Publish jobs install no workspace dependencies, so use the sigstore npm signs with.
  const npm = join(execFileSync("npm", ["root", "--global"], { encoding: "utf8" }).trim(), "npm/package.json");
  const verify = verifier ?? createRequire(npm)("sigstore").verify;
  // DSSE bundles use verify(bundle, options), not the detached-content overload.
  await verify(bundle, { certificateIssuer: "https://token.actions.githubusercontent.com",
    certificateIdentityURI: source.identity, tlogThreshold: 1, ctLogThreshold: 1, timeout: 15_000,
    retry: { retries: 0 } });
}

async function published(item) {
  const metadata = await registryJson(encodeURIComponent(item.name));
  assert.equal(metadata.name, item.name);
  const versions = Object.keys(metadata.versions);
  const newIdentity = [sdkPackages.lab, sdkPackages.staging].includes(item.name);
  // Until their first stable release, derive their product baseline from the production SDK.
  if (newIdentity && bootstrapOnly(metadata)) return { ...item, versions };
  const allowed = item.name === sdkPackages.production ? [workflow, "publish-sdk-npm.yml"] : workflow;
  const baseline = publicationBaseline(metadata, item, allowed);
  const source = await provenSource(item.name, baseline);
  git("fetch", "--no-tags", "origin", source.commit);
  if (item.name === sdkPackages.production) {
    const expected = JSON.parse(git("show", `${source.commit}:config/release-components.json`)).sdkPublication.workflow;
    assert(source.identity.startsWith(`https://github.com/${repository}/.github/workflows/${expected}@`));
  }
  return { ...item, ...baseline, commit: source.commit };
}

// Status 1 is a history relationship, not a broken git invocation (128).
export function baselineHistory(baseline, head, runGit = git) {
  const ancestor = (from, to) => {
    try { runGit("merge-base", "--is-ancestor", from, to); return true; }
    catch (error) {
      if (error.status === 1) return false;
      throw new Error("publication-ancestry-unavailable");
    }
  };
  if (ancestor(baseline, head)) return "contained";
  if (ancestor(head, baseline)) return "ahead";
  throw new Error("publication-baseline-diverged");
}

export function contentChanged(path, before, after) {
  if (/(?:^|\/)(?:test|tests|__tests__)\//.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)) return false;
  if (path === "pnpm-workspace.yaml") {
    if (before === undefined || after === undefined) return true;
    // The Editor repin updates its exact UI install-age exemption. Preserve
    // every other byte, including the same pin under a different setting.
    const normalize = text => text.replace(/^minimumReleaseAgeExclude:\n(?:  - [^\n]+(?:\n|$))+/m,
      block => block.replace(/^  - '@mdbase-dev\/ui@\d+\.\d+\.\d+'(?:\n|$)/gm, ""));
    return normalize(before) !== normalize(after);
  }
  if (/(?:^|\/)package(?:-lock)?\.json$/.test(path)) {
    if (before === undefined || after === undefined) return true;
    const normalize = text => {
      const value = JSON.parse(text);
      delete value.version;
      if (value.packages?.[""]) delete value.packages[""].version;
      return JSON.stringify(value);
    };
    return normalize(before) !== normalize(after);
  }
  return true;
}

export function packageInputs(path, item, kind) {
  if (path.startsWith(`${item.directory}/`)) return true;
  if (["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json"].includes(path)) return true;
  if (kind === "source") return /^(?:runtime\/(?:crates\/|Cargo\.|rust-toolchain|\.cargo\/|xtask\/|tools\/wasm\/)|config\/next-trust\/|config\/release-components|scripts\/(?:sdk-publication|lib\/sdk-publication))/.test(path);
  return /^(?:tsconfig[^/]*\.json|scripts\/public-packages\.mjs)$/.test(path);
}

// Whether a path changed between two commits as an input of a published package.
// Tests and version-only manifest edits never count; a pnpm lockfile counts only
// where it resolves the package differently.
export function inputChanged(path, item, kind, from, to, runGit = git) {
  if (!packageInputs(path, item, kind)) return false;
  const lockfile = path === "pnpm-lock.yaml";
  if (!lockfile && path !== "pnpm-workspace.yaml" && !/(?:^|\/)package(?:-lock)?\.json$/.test(path)) return contentChanged(path);
  const readAt = commit => {
    try { return runGit("show", `${commit}:${path}`); }
    catch (error) { if (error.status === 128) return undefined; throw error; }
  };
  if (lockfile) return lockfileChanged(readAt(from), readAt(to), item.directory);
  return contentChanged(path, readAt(from), readAt(to));
}

// The part of a pnpm v9 lockfile that resolves one importer: every section other
// than importers/packages/snapshots (settings, overrides, patches), the importer,
// the workspace importers it links and the packages and snapshots in that
// closure. It follows the importer's own dependencies, devDependencies (they
// build its tarball) and optionalDependencies, and only runtime edges beyond it.
// Edits confined to other importers and their exclusive dependencies, such as
// an app repinning a vendored SDK, leave it unchanged. A directory that is not
// an importer (the source-built SDK installs with npm from its own lock) has
// none. Only the layout pnpm generates is read: any other lockfile version,
// YAML aliases, layout or unresolved reference throws.
export function lockfileClosure(text, importer) {
  assert(typeof text === "string" && text.startsWith("lockfileVersion: '9.0'\n"), "lockfile-version-unsupported");
  assert(!/(?:^|[\s:[{,])[&*][\w-]+/m.test(text) && !/^\s*["!?|>]/m.test(text), "lockfile-layout-unsupported");
  const sections = new Map();
  let lines;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const top = /^([A-Za-z]+):(?: (\S.*))?$/.exec(line);
    if (top) {
      assert(!sections.has(top[1]), "lockfile-layout-unsupported");
      sections.set(top[1], lines = [line]);
    } else {
      assert(lines && line.startsWith("  "), "lockfile-layout-unsupported");
      lines.push(line);
    }
  }
  const entries = name => {
    const result = new Map();
    let body;
    for (const line of (sections.get(name) ?? assert.fail("lockfile-layout-unsupported")).slice(1)) {
      if (line.startsWith("    ")) { assert(body, "lockfile-layout-unsupported"); body.push(line); continue; }
      const head = /^ {2}(\S.*?):( \{\})?$/.exec(line);
      assert(head, "lockfile-layout-unsupported");
      const key = lockScalar(head[1]);
      assert(!result.has(key), "lockfile-layout-unsupported");
      result.set(key, body = [line]);
      if (head[2]) body = undefined;
    }
    return result;
  };
  const importers = entries("importers");
  const packages = entries("packages");
  const snapshots = entries("snapshots");
  if (!importers.has(importer)) return null;
  // Unknown fields could carry dependency edges this reader does not follow.
  const fields = (entry, known) => {
    for (const line of entry.slice(1)) assert(!/^ {4}\S/.test(line) || known.includes(/^ {4}(\w+):/.exec(line)?.[1]), "lockfile-layout-unsupported");
  };
  // Lines under a four-space field such as "    dependencies:".
  const field = (entry, name) => {
    const start = entry.indexOf(`    ${name}:`);
    if (start < 0) return [];
    const end = entry.findIndex((line, index) => index > start && !line.startsWith("      "));
    return entry.slice(start + 1, end < 0 ? undefined : end);
  };
  const closure = { global: [...sections].filter(([name]) => !["importers", "packages", "snapshots"].includes(name)),
    importers: {}, packages: {}, snapshots: {} };
  const visitSnapshot = key => {
    if (key in closure.snapshots) return;
    const entry = snapshots.get(key) ?? assert.fail("lockfile-reference-unresolved");
    fields(entry, ["dependencies", "optionalDependencies", "transitivePeerDependencies", "optional"]);
    const resolved = key.slice(0, key.includes("(", 1) ? key.indexOf("(", 1) : undefined);
    closure.snapshots[key] = entry;
    closure.packages[resolved] = packages.get(resolved) ?? assert.fail("lockfile-reference-unresolved");
    for (const line of ["dependencies", "optionalDependencies"].flatMap(name => field(entry, name))) {
      const [name, reference] = lockPair(line, 6);
      visit(name, reference, ".");
    }
  };
  const visitImporter = (path, own) => {
    if (path in closure.importers) return;
    const entry = importers.get(path) ?? assert.fail("lockfile-reference-unresolved");
    fields(entry, ["dependencies", "devDependencies", "optionalDependencies", "dependenciesMeta", "publishDirectory"]);
    closure.importers[path] = entry;
    for (const kind of own ? ["dependencies", "devDependencies", "optionalDependencies"] : ["dependencies", "optionalDependencies"]) {
      let name;
      for (const line of field(entry, kind)) {
        if (/^ {6}\S/.test(line)) {
          assert(/:$/.test(line), "lockfile-layout-unsupported");
          name = lockScalar(line.slice(6, -1));
        } else if (line.startsWith("        version: ")) {
          visit(name, lockPair(line, 8)[1], path);
        } else assert(/^ {8}specifier: /.test(line), "lockfile-layout-unsupported");
      }
    }
  };
  // Links are relative to their importer, or to the root inside snapshots.
  const visit = (name, reference, from) => {
    assert(name !== undefined && reference, "lockfile-layout-unsupported");
    if (reference.startsWith("link:")) return visitImporter(posix.join(from, reference.slice(5)) || ".", false);
    visitSnapshot(snapshots.has(`${name}@${reference}`) ? `${name}@${reference}` : reference);
  };
  visitImporter(importer, true);
  const sorted = value => Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1));
  return JSON.stringify({ ...closure, importers: sorted(closure.importers), packages: sorted(closure.packages), snapshots: sorted(closure.snapshots) });
}

// Unclassifiable lockfiles (missing, malformed or another format) select.
export function lockfileChanged(before, after, importer) {
  try { return lockfileClosure(before, importer) !== lockfileClosure(after, importer); }
  catch { return true; }
}

function lockScalar(text) {
  if (!text.startsWith("'")) {
    assert(/^[^\s'"#{}[\],&*!|>%@`]/.test(text), "lockfile-layout-unsupported");
    return text;
  }
  const quoted = /^'((?:[^']|'')*)'$/.exec(text);
  assert(quoted, "lockfile-layout-unsupported");
  return quoted[1].replaceAll("''", "'");
}

function lockPair(line, indent) {
  const match = new RegExp(`^ {${indent}}('(?:[^']|'')*'|[^'\\s][^:]*?): (\\S.*)$`).exec(line);
  assert(match, "lockfile-layout-unsupported");
  return [lockScalar(match[1]), lockScalar(match[2])];
}

export function runtimeQualified(commit, readApi = api) {
  return readApi(`actions/workflows/runtime-ci.yml/runs?head_sha=${commit}&branch=main&per_page=100`).workflow_runs
    .some(run => run.head_sha === commit && run.head_branch === "main" && ["push", "workflow_dispatch"].includes(run.event)
      && run.path === ".github/workflows/runtime-ci.yml" && run.status === "completed" && run.conclusion === "success");
}

// Coordinator and tag runs are separate concurrency groups, so an unfinished
// tag run is in flight, not an unknown outcome; its tag is never redispatched.
export function failedPublisherRuns(runs, current, acknowledged = "") {
  assert(acknowledged === "" || /^[1-9][0-9]*$/.test(acknowledged), "Invalid acknowledged publication run.");
  return runs.filter(run => run.id < Number(current) && run.id > Number(acknowledged || 0)
    && (run.head_branch === "main" || /^v[0-9]/.test(run.head_branch ?? ""))
    && ["workflow_run", "workflow_dispatch", "schedule"].includes(run.event)
    && run.status === "completed" && !["success", "skipped"].includes(run.conclusion));
}

function checkPriorAttempts(env) {
  // Main runs hold the pre-tag history; every tag run is a dispatch.
  const runs = new Map(["branch=main", "event=workflow_dispatch"].flatMap(filter =>
    JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repository}/actions/workflows/${workflow}/runs?${filter}&per_page=100`))
      .flatMap(page => page.workflow_runs)).map(run => [run.id, run]));
  for (const run of failedPublisherRuns([...runs.values()], env.GITHUB_RUN_ID, env.PUBLICATION_ACKNOWLEDGED_RUN)) {
    const jobs = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`))
      .flatMap(page => page.jobs);
    const name = "Publish changed SDK packages";
    if (jobs.some(job => job.name === name && job.conclusion !== "skipped")) {
      throw new Error(`Publication run ${run.id} failed or has an unknown outcome; release-owner reconciliation and acknowledgement required.`);
    }
  }
}

const versionOf = tag => tag.startsWith("v") ? tag.slice(1) : "";
const lineVersion = v => releaseVersion.test(v) || candidateVersion.test(v);
const nowProduction = async () => (await readProductionRelease(fetch, { settleMs: 5 * 60_000 })).sha;

function boundReservation(tag, commit, data) {
  const version = versionOf(tag);
  assert(lineVersion(version));
  assert.equal(data.schema, schema);
  assert.equal(data.commit, commit);
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(data.version, version);
  assert.equal(data.proof.commit, commit);
  assert(Number.isSafeInteger(data.proof.artifact) && data.proof.artifact > 0);
  assert.equal(data.proof.attempt, 1);
  assert.match(data.proof.digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(candidateVersion.exec(data.candidate)?.[1], candidateVersion.exec(version)?.[1] ?? version);
  if (candidateVersion.test(version)) assert.equal(data.candidate, version);
  return data;
}

export function readReservation(tag, commit, readApi = api) {
  assert(lineVersion(versionOf(tag)));
  const ref = readApi(`git/ref/tags/${tag}`);
  assert.equal(ref.object.type, "tag");
  const object = readApi(`git/tags/${ref.object.sha}`);
  assert.equal(object.tag, tag);
  assert.equal(object.object.type, "commit");
  assert.equal(object.object.sha, commit);
  return boundReservation(tag, commit, JSON.parse(object.message));
}

function reservations() {
  git("fetch", "--no-tags", "origin", "refs/tags/v*:refs/tags/v*");
  const versions = [], records = [];
  for (const line of git("for-each-ref", "--format=%(refname:short)%00%(objecttype)%00%(contents:subject)%00%(*objectname)", "refs/tags/v*").split("\n")) {
    const [tag, type, subject, commit] = line.split("\0");
    const version = versionOf(tag);
    if (!lineVersion(version)) continue;
    versions.push(version);
    if (type === "tag" && subject.startsWith(`{"schema":"${schema}"`)) records.push(boundReservation(tag, commit, JSON.parse(subject)));
  }
  return { versions, records };
}

// An existing reservation of V at this commit is authoritative across a partial
// promotion. Reservations at former production commits only raise the high-water mark.
export function releaseDecision({ commit, proof, production, inventory, tags, changed, allocate = allocateVersion }) {
  const own = tags.records.filter(item => item.commit === commit);
  const allVersions = [...tags.versions, ...inventory.flatMap(item => item.versions)];
  const stable = own.filter(item => releaseVersion.test(item.version)).sort((a, b) => compareVersions(b.version, a.version))[0];
  const highestPublished = latestRelease(inventory.flatMap(item => item.versions));
  if (stable && highestPublished && compareVersions(highestPublished, stable.version) > 0) return null;
  const selected = (record, finding) => ({ ...record, ...(finding && { finding }) });
  if (stable && commit === production) {
    return inventory.every(item => item.commit === commit && item.version === stable.version) ? null : selected(stable);
  }
  if (!changed) return null;
  const version = allocate(allVersions, commit);
  const prefix = version + "-rc.";
  const current = own.filter(item => item.version.startsWith(prefix)).sort((a, b) => compareVersions(b.version, a.version))[0];
  const complete = current && inventory.every(item => item.versions.includes(current.version));
  if (complete && commit !== production) return null;
  const highestRc = allVersions.filter(v => v.startsWith(prefix)).sort(compareVersions).at(-1);
  const reuse = current && (complete || current.version === highestRc);
  const candidate = reuse ? current.version : prefix + (highestRc ? BigInt(candidateVersion.exec(highestRc)[2]) + 1n : 1n);
  const record = { schema, commit, version: complete ? version : candidate, candidate, proof: reuse ? current.proof : proof };
  return selected(record, !complete && commit === production && "missing-qualified-rc");
}

function due(inventory, commit) {
  // Finish a new set if only some members advanced at a previous production commit.
  // Even unchanged package inputs then require converging the six names at B.
  let changed = new Set(inventory.map(item => item.version)).size !== 1;
  for (const item of inventory) {
    if (!item.commit) { changed = true; continue; }
    if (baselineHistory(item.commit, commit) === "ahead") return false;
    if (!changed) {
      const paths = git("diff", "--no-renames", "--name-only", "-z", item.commit, commit).split("\0").filter(Boolean);
      changed = paths.some(path => inputChanged(path, item, item.directory === sdkDirectory ? "source" : "workspace", item.commit, commit));
    }
  }
  return changed;
}

function signal(env, state, details) {
  const outcome = { schema: "mdbase-npm-status/1", run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, state, ...details };
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `status_state=${state}\n`);
  console.log(JSON.stringify(outcome));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `\n\`\`\`json\n${JSON.stringify(outcome, null, 2)}\n\`\`\`\n`);
  if (env.NPM_RELEASE_STATUS) writeFileSync(env.NPM_RELEASE_STATUS, JSON.stringify(outcome) + "\n");
}

async function plan(proofFile, output, env = process.env) {
  requireRunning(env.SDK_RELEASE_STOPPED);
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(git("rev-parse", "HEAD"), env.GITHUB_SHA);
  const proofs = readJson(proofFile);
  const production = await nowProduction();
  const main = env.GITHUB_REF === "refs/heads/main";
  const tags = reservations();
  const commits = main ? [...new Set([production, proofs[0]?.commit].filter(Boolean))] : [env.GITHUB_SHA];
  let action;
  for (const commit of commits) {
    assert.match(commit, /^[a-f0-9]{40}$/);
    git("fetch", "--no-tags", "origin", commit);
    git("merge-base", "--is-ancestor", commit, "origin/main");
    git("checkout", "--detach", commit);
    // A tag runs its own workflow. During cutover, leave old production on its
    // verified baseline until production contains the unified publisher.
    if (readJson("config/release-components.json").sdkPublication.workflow !== workflow) continue;
    const packages = await candidatePublicPackages(commit);
    const inventory = await Promise.all(packages.map(published));
    const proof = proofs.find(item => item.commit === commit);
    let record;
    if (main) {
      record = releaseDecision({ commit, proof, production, inventory, tags, changed: due(inventory, commit) });
      if (!record) continue;
      if (!proof) signal(env, "staging-proof-missing", { commit, version: record.version, finding: "missing-staging-evidence" });
      assert(proof, `Missing authenticated staging evidence for ${commit}; release owner must recover the retained Server CD proof.`);
    } else {
      assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
      assert.equal(env.GITHUB_REF, `refs/tags/${env.GITHUB_REF_NAME}`);
      record = readReservation(env.GITHUB_REF_NAME, commit);
      if (releaseVersion.test(record.version) && production !== commit) {
        signal(env, "production-moved", { commit, production, version: record.version,
          published: inventory.filter(item => item.versions.includes(record.version)).map(item => item.name) });
        break;
      }
      assert.deepEqual(proof, record.proof, "The reservation must match its exact staging evidence");
      const superseded = inventory.some(item => item.versions.some(v => candidateVersion.test(record.version)
        ? candidateVersion.test(v) && compareVersions(v, record.version) > 0
        : releaseVersion.test(v) && compareVersions(v, record.version) > 0));
      assert(!superseded, "Publication version was superseded");
    }
    requireGreenMain(commit, env);
    assert(runtimeQualified(commit), `Runtime CI has not qualified ${commit}`);
    if (env.LIVE_PUBLICATION === "true") checkPriorAttempts(env);
    action = { ...record, packages };
    signal(env, record.finding ?? (main ? "planned" : "qualified"), { commit, version: record.version, candidate: record.candidate, finding: record.finding });
    break;
  }
  writeFileSync(output, JSON.stringify(action ?? null, null, 2) + "\n", { flag: "wx" });
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `reserve=${Boolean(main && action && env.LIVE_PUBLICATION === "true")}\nchannel=${!main && action ? (candidateVersion.test(action.version) ? "staging" : "latest") : ""}\n`);
}

function postApi(path, body) {
  return JSON.parse(execFileSync("gh", ["api", "--method", "POST", `repos/${repository}/${path}`, "--input", "-"],
    { input: JSON.stringify(body), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }));
}

function reserve(planFile, env = process.env) {
  requireRunning(env.SDK_RELEASE_STOPPED);
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.GITHUB_REPOSITORY, repository);
  const { packages, finding, ...record } = readJson(planFile);
  const tag = "v" + record.version;
  boundReservation(tag, record.commit, record);
  assert.equal(api(`actions/workflows/${workflow}`).state, "active");
  const { records } = reservations();
  if (!records.some(item => item.version === record.version)) {
    const object = postApi("git/tags", { tag, object: record.commit, type: "commit", message: JSON.stringify(record) });
    try { postApi("git/refs", { ref: `refs/tags/${tag}`, sha: object.sha }); }
    catch (cause) {
      try { assert.deepEqual(readReservation(tag, record.commit), record); }
      catch { throw new Error(`Could not reserve ${tag} for this candidate; replan.`, { cause }); }
    }
  }
  assert.deepEqual(readReservation(tag, record.commit), record);
  const runs = api(`actions/workflows/${workflow}/runs?branch=${tag}&event=workflow_dispatch&per_page=100`).workflow_runs;
  if (runs.some(run => run.status !== "completed")) return;
  gh("workflow", "run", workflow, "--repo", repository, "--ref", tag, "-f", "dry_run=false");
}

function packWorkspace(record, input, output) {
  mkdirSync(output, { recursive: true });
  for (const item of record.packages.filter(item => item.directory !== sdkDirectory)) {
    const source = readJson(join(item.directory, "package.json"));
    assert.equal(source.name, item.name);
    stampQualifiedWorkspace(join(input, archiveName(item.name, source.version)),
      join(output, archiveName(item.name, record.version)), item.name, source.version, record);
  }
}

function packedCandidate(planFile, input, output, env = process.env) {
  const record = readJson(planFile);
  assert.equal(record.commit, env.GITHUB_SHA);
  assert.match(record.version, candidateVersion);
  packWorkspace(record, input, output);
  const protocol = "@mdbase-dev/connect-protocol";
  const resolved = resolve(output, archiveName(protocol, record.version));
  execFileSync("npm", ["install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund",
    "--package-lock=false", resolved], { cwd: sdkDirectory, stdio: "inherit" });
  for (const file of ["package.json", join(sdkDirectory, "package.json")]) {
    const manifest = readJson(file);
    manifest.version = record.version;
    if (file.startsWith(sdkDirectory)) {
      manifest.dependencies[protocol] = record.version;
      manifest.mdbaseRelease = { commit: record.commit, candidate: record.version };
    }
    writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  }
  execFileSync(process.execPath, ["scripts/sdk-publication.mjs", "pack-all", output, resolved], { stdio: "inherit" });
  writeReceipt(candidateReceipt(record, output), output);
}

function writeReceipt(receipt, directory) {
  const path = join(directory, "qualified-npm-rc.json");
  writeFileSync(path, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
  return path;
}

export async function npmArchive(name, version, commit, { request = fetch, prove = provenSource } = {}) {
  const response = await request(`${registry}/${encodeURIComponent(name)}/${version}`, { redirect: "error",
    cache: "no-store", signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (unavailable(response.status)) throw new RegistryUnavailable(`${name}@${version}: registry lookup refused (${response.status})`);
  assert.equal(response.status, 200, `${name}@${version}: registry lookup refused (${response.status})`);
  const entry = await response.json();
  assert.equal(entry.name, name);
  assert.equal(entry.version, version);
  assert.match(entry.dist.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/);
  const source = await prove(name, { entry, version, workflow });
  assert.equal(source.commit, commit);
  assert.equal(source.identity, `https://github.com/${repository}/.github/workflows/${workflow}@refs/tags/v${version}`);
  const url = new URL(entry.dist.tarball);
  assert.equal(url.origin, registry);
  const tarball = await request(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000) });
  // The tarball is served separately and can lag the version document (#2662).
  if (tarball.status === 404) throw new RegistryMissing(url.pathname);
  if (unavailable(tarball.status)) throw new RegistryUnavailable(`${name}@${version}: tarball read refused (${tarball.status})`);
  assert.equal(tarball.status, 200, `${name}@${version}: tarball read refused (${tarball.status})`);
  const bytes = Buffer.from(await tarball.arrayBuffer());
  assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), entry.dist.integrity);
  return bytes;
}

// npm has taken ~19 minutes to expose a freshly published version, its
// attestation and its tarball (#2644, #2662). After our own publish, a missing
// version, attestation or tarball, or a 429/5xx from any of those reads, is
// propagation or a passing outage: retry with backoff until the deadline, which
// the caller shares across every package so the whole observation is bounded.
// Integrity, identity, commit and byte checks inside npmArchive stay strict and
// fail on the first read.
export const propagationWindow = 30 * 60_000;
const propagationDelays = [10_000, 20_000, 40_000, 60_000];

export async function observePublication(name, version, commit, { archive = npmArchive,
  wait = ms => new Promise(done => setTimeout(done, ms)), now = Date.now,
  deadline = now() + propagationWindow } = {}) {
  let last = "the version is not listed";
  for (let attempt = 0; ; attempt++) {
    try {
      const bytes = await archive(name, version, commit);
      if (bytes) return bytes;
      last = "the version is not listed";
    } catch (error) {
      if (!(error instanceof RegistryMissing || error instanceof RegistryUnavailable)) throw error;
      last = error.message;
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(`publication-not-propagated: ${name}@${version}, its provenance attestation or its tarball is still unreadable on the npm registry at the end of the ${propagationWindow / 60_000}-minute window (last: ${last})`);
    }
    await wait(Math.min(propagationDelays[Math.min(attempt, propagationDelays.length - 1)], remaining));
  }
}

function verifyReceipt(file, record) {
  gh("attestation", "verify", file, "--repo", repository, "--deny-self-hosted-runners",
    "--signer-workflow", `${repository}/.github/workflows/${workflow}`, "--source-digest", record.commit,
    "--source-ref", `refs/tags/v${record.candidate}`);
}

async function prepareStable(record, directory) {
  const rc = join(directory, "rc");
  mkdirSync(rc, { recursive: true });
  for (const { name } of record.packages) {
    const bytes = await npmArchive(name, record.candidate, record.commit);
    assert(bytes, `${name}@${record.candidate}: qualified candidate missing`);
    writeFileSync(join(rc, archiveName(name, record.candidate)), bytes, { flag: "wx" });
  }
  // Reconstruct the attested JSON from immutable npm bytes. GitHub's verified
  // receipt remains usable after the RC build run's temporary artifacts expire.
  const receipt = candidateReceipt({ ...record, version: record.candidate }, rc);
  verifyReceipt(writeReceipt(receipt, rc), record);
  return preparePromotion(record, receipt, directory, {
    fetchQualified: (name, candidate) => readFileSync(join(rc, archiveName(name, candidate))),
    stableArchive: (name, version) => npmArchive(name, version, record.commit),
  });
}

async function stageStableFiles(planFile, directory) {
  const record = readJson(planFile);
  assert.equal(record.commit, process.env.GITHUB_SHA);
  assert.equal(process.env.GITHUB_REF, "refs/tags/v" + record.version);
  const missing = await prepareStable(record, directory);
  writeFileSync(join(directory, "missing.json"), JSON.stringify(missing), { flag: "wx" });
  for (const tier of ["staging", "lab"]) {
    linkSync(join(directory, archiveName(sdkPackages[tier], record.version)), join(directory, `sdk-${tier}.tgz`));
  }
}

export async function advancePackages(record, missing, { readProduction, recheck, publish, status }) {
  const stable = releaseVersion.test(record.version);
  const published = record.packages.map(item => item.name).filter(name => !missing.some(item => item.name === name));
  for (const item of missing) {
    await recheck();
    if (stable) {
      const production = await readProduction();
      if (production !== record.commit) {
        return status("production-moved", { commit: record.commit, production, version: record.version, published });
      }
    }
    await publish(item, stable ? "latest" : "staging");
    published.push(item.name);
  }
  return status(stable ? "promoted" : "candidate-published", {
    commit: record.commit, version: record.version, candidate: record.candidate, published,
  });
}

async function publishPackages(planFile, directory, env = process.env) {
  const record = readJson(planFile);
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(record.commit, env.GITHUB_SHA);
  assert.equal(git("rev-parse", "HEAD"), record.commit);
  assert.equal(env.GITHUB_REF, `refs/tags/v${record.version}`);
  const reservation = readReservation("v" + record.version, record.commit);
  assert.equal(reservation.candidate, record.candidate);
  assert.deepEqual(reservation.proof, record.proof);
  assert.deepEqual(record.packages, await candidatePublicPackages(record.commit));
  const status = async (state, details) => {
    if (state === "candidate-published" || state === "promoted") {
      // One window for all packages: they propagate in parallel, so the
      // observation stays bounded by the window rather than six times it.
      const deadline = Date.now() + propagationWindow;
      for (const { name } of record.packages) {
        const bytes = await observePublication(name, record.version, record.commit, { deadline });
        if (missing.some(item => item.name === name)) {
          assert(bytes.equals(readFileSync(join(directory, archiveName(name, record.version)))), `${name}: published archive differs`);
        }
      }
    }
    return signal(env, state, details);
  };
  const stable = releaseVersion.test(record.version);
  let missing;
  if (stable) {
    missing = readJson(join(directory, "missing.json"));
  } else {
    const receipt = candidateReceipt(record, directory);
    assert.deepEqual(readJson(join(directory, "qualified-npm-rc.json")), receipt);
    if (env.LIVE_PUBLICATION === "true") verifyReceipt(join(directory, "qualified-npm-rc.json"), record);
    missing = [];
    for (const { name } of receipt.packages) {
      const existing = await npmArchive(name, record.version, record.commit);
      const filename = archiveName(name, record.version);
      if (existing === null) missing.push({ name, filename });
      else assert(existing.equals(readFileSync(join(directory, filename))), `${name}: existing candidate differs`);
    }
  }
  if (env.LIVE_PUBLICATION !== "true") return status("dry-run", { version: record.version, missing });
  if (stable) {
    const publication = readJson("config/release-components.json").sdkPublication;
    let production = await nowProduction();
    if (production === record.commit) {
      production = await ensureSdkRelease({ directory, version: record.version, commit: record.commit,
        publication, token: env.GH_TOKEN, readProduction: nowProduction });
    }
    if (production !== record.commit) {
      const published = record.packages.filter(item => !missing.some(other => item.name === other.name)).map(item => item.name);
      return status("production-moved", { commit: record.commit, production, version: record.version, published });
    }
  }
  await advancePackages(record, missing, {
    readProduction: nowProduction, status,
    recheck() {
      requireRunning(env.SDK_RELEASE_STOPPED);
      assert.equal(api(`actions/workflows/${workflow}`).state, "active");
    },
    async publish({ name, filename }, tag) {
      execFileSync("npm", ["publish", resolve(directory, filename), "--ignore-scripts", "--access", "public",
        "--registry", registry + "/", "--tag", tag, "--provenance"], { stdio: "inherit" });
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "fixture") {
    assert.equal(process.env.GITHUB_EVENT_NAME, "pull_request");
    const commit = git("rev-parse", "HEAD");
    writeFileSync(args[0], JSON.stringify({ commit, version: "0.0.0-rc.1", packages: await candidatePublicPackages(commit) }));
  }
  else if (command === "plan") await plan(...args);
  else if (command === "reserve") reserve(...args);
  else if (command === "pack") packedCandidate(...args);
  else if (command === "stage-stable") await stageStableFiles(...args);
  else if (command === "publish") await publishPackages(...args);
  else if (command === "failed") {
    const version = versionOf(process.env.GITHUB_REF_NAME);
    assert(lineVersion(version));
    signal(process.env, "publication-failed", { commit: process.env.GITHUB_SHA, version });
  }
  else if (command === "reservation") console.log(readReservation(process.env.GITHUB_REF_NAME, process.env.GITHUB_SHA).proof.artifact);
  else throw new Error("Expected plan, reserve, pack, publish or reservation.");
}
