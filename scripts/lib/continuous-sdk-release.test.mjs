import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { advancePackages, baselineHistory, bootstrapOnly, contentChanged, failedPublisherRuns, inputChanged, lockfileChanged, lockfileClosure, npmArchive, observePublication, packageInputs, publicationBaseline, provenanceSource, readReservation, RegistryMissing, RegistryUnavailable, releaseDecision, runtimeQualified } from "../continuous-sdk-release.mjs";
import { publicPackageDirectories } from "../public-packages.mjs";

const name = "@mdbase-dev/sdk";
const commit = "a".repeat(40);
const version = "0.1.0-beta.149";
const integrity = `sha512-${Buffer.from("b".repeat(128), "hex").toString("base64")}`;
const metadata = () => ({ name, "dist-tags": { next: "0.1.0-beta.9" }, versions: {
  "0.1.0-beta.9": { name, version: "0.1.0-beta.9", dist: { integrity } },
  [version]: { name, version, dist: { integrity } }
} });
const baseline = () => publicationBaseline(metadata(), { name }, "publish-sdk-npm.yml");
const statement = () => ({ predicateType: "https://slsa.dev/provenance/v1",
  subject: [{ name: `pkg:npm/%40mdbase-dev/sdk@${version}`, digest: { sha512: "b".repeat(128) } }],
  predicate: { buildDefinition: { externalParameters: { workflow: {
    repository: "https://github.com/mdbase-dev/mdbase-connect", path: ".github/workflows/publish-sdk-npm.yml", ref: `refs/tags/v${version}`
  } }, resolvedDependencies: [{ uri: `git+https://github.com/mdbase-dev/mdbase-connect@refs/tags/v${version}`, digest: { gitCommit: commit } }] } } });
const bundle = value => ({ dsseEnvelope: { payload: Buffer.from(JSON.stringify(value)).toString("base64") } });

test("package baselines use the highest immutable version, not dist-tag or package order", () => {
  assert.equal(baseline().version, version);
  assert.throws(() => publicationBaseline({ ...metadata(), name: "@other/sdk" }, { name }, "publish-sdk-npm.yml"));
  assert.throws(() => publicationBaseline({ name, versions: {} }, { name }, "publish-sdk-npm.yml"), /Bootstrap/);
  const stable = metadata();
  stable.versions["0.1.0"] = { name, version: "0.1.0", dist: { integrity } };
  stable.versions["0.1.10"] = { name, version: "0.1.10", dist: { integrity } };
  stable.versions["0.1.9"] = { name, version: "0.1.9", dist: { integrity } };
  assert.equal(publicationBaseline(stable, { name }, "publish-sdk-npm.yml").version, "0.1.10", "semver, not string, order");
  stable.versions["0.2.0-rc.2"] = { name, version: "0.2.0-rc.2", dist: { integrity } };
  assert.equal(publicationBaseline(stable, { name }, "publish-npm.yml").version, "0.1.10", "a candidate cannot displace the stable baseline");
  const unknown = metadata();
  unknown.versions["0.2.0-preview.1"] = {};
  assert.throws(() => publicationBaseline(unknown, { name }, "publish-sdk-npm.yml"), /release-owner review/);
  const bootstrapOnly = { name, versions: { "0.0.1-next.0": { name, version: "0.0.1-next.0", dist: { integrity } } } };
  assert.throws(() => publicationBaseline(bootstrapOnly, { name }, "publish-sdk-npm.yml"), /provenance-qualified baseline/);
});

test("provenance binds package SRI, repository, workflow, ref and full source identity", () => {
  assert.equal(provenanceSource(bundle(statement()), baseline(), name).commit, commit);
  for (const mutate of [
    value => { value.subject[0].digest.sha512 = "c".repeat(128); },
    value => { value.subject[0].name = "pkg:npm/%40other/sdk@1.0.0"; },
    value => { value.predicate.buildDefinition.externalParameters.workflow.repository = "https://github.com/other/repo"; },
    value => { value.predicate.buildDefinition.externalParameters.workflow.path = ".github/workflows/other.yml"; },
    value => { value.predicate.buildDefinition.externalParameters.workflow.ref = "refs/heads/unreviewed"; },
    value => { value.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = "main"; }
  ]) {
    const value = statement();
    mutate(value);
    assert.throws(() => provenanceSource(bundle(value), baseline(), name));
  }
});

test("version-only prep and tests do not republish; shipped source and dependency changes do", () => {
  assert.equal(contentChanged("packages/client/src/index.test.ts"), false);
  assert.equal(contentChanged("packages/client/test/index.mjs"), false);
  assert.equal(contentChanged("packages/client/README.md"), true);
  assert.equal(contentChanged("package.json", '{"version":"1","scripts":{"build":"x"}}', '{"version":"2","scripts":{"build":"x"}}'), false);
  assert.equal(contentChanged("package.json", '{"version":"1","scripts":{"build":"x"}}', '{"version":"2","scripts":{"build":"y"}}'), true);
  assert.equal(contentChanged("packages/client/package.json", '{"version":"1","dependencies":{"a":"1"}}', '{"version":"2","dependencies":{"a":"1"}}'), false);
  assert.equal(contentChanged("packages/client/package.json", '{"version":"1","dependencies":{"a":"1"}}', '{"version":"2","dependencies":{"a":"2"}}'), true);
  assert.equal(contentChanged("runtime/packages/sdk/package-lock.json", '{"version":"1","packages":{"":{"version":"1"}}}', '{"version":"2","packages":{"":{"version":"2"}}}'), false);
  assert.equal(contentChanged("runtime/packages/sdk/package.json", undefined, '{}'), true);
  assert.equal(packageInputs("services/server/src/main.ts", { directory: "packages/client" }, "workspace"), false);
  assert.equal(packageInputs("packages/client/src/index.ts", { directory: "packages/client" }, "workspace"), true);
  assert.equal(packageInputs("config/next-trust/production.json", { directory: "runtime/packages/sdk" }, "source"), true);
  assert.equal(packageInputs("runtime/crates/wire/src/lib.rs", { directory: "runtime/packages/sdk" }, "source"), true);
});

test("failed or cancelled main and tag publisher attempts latch until explicit owner acknowledgement", () => {
  const runs = [
    { id: 1, head_branch: "main", event: "workflow_run", status: "completed", conclusion: "failure" },
    { id: 2, head_branch: "v0.1.170", event: "workflow_dispatch", status: "completed", conclusion: "cancelled" },
    { id: 3, head_branch: "feature", event: "workflow_dispatch", status: "completed", conclusion: "failure" },
    { id: 4, head_branch: "main", event: "workflow_run", status: "completed", conclusion: "success" },
    { id: 5, head_branch: "main", event: "pull_request", status: "completed", conclusion: "failure" },
    { id: 7, head_branch: "main", event: "schedule", status: "completed", conclusion: "failure" },
    // A tag run in flight belongs to the other concurrency group; it is never redispatched.
    { id: 8, head_branch: "v0.1.171", event: "workflow_dispatch", status: "in_progress", conclusion: null },
    // A failed legacy beta tag run still latches; only sdk-v release tags are not publisher runs.
    { id: 9, head_branch: "v0.1.0-beta.172", event: "workflow_dispatch", status: "completed", conclusion: "failure" },
    { id: 10, head_branch: "sdk-v0.1.171", event: "workflow_dispatch", status: "completed", conclusion: "failure" }
  ];
  assert.deepEqual(failedPublisherRuns(runs, "6").map(item => item.id), [1, 2]);
  assert.deepEqual(failedPublisherRuns(runs, "6", "1").map(item => item.id), [2]);
  assert.deepEqual(failedPublisherRuns(runs, "6", "2"), []);
  assert.deepEqual(failedPublisherRuns(runs, "11", "2").map(item => item.id), [7, 9]);
  assert.throws(() => failedPublisherRuns(runs, "6", "unknown"));
});

test("the coordinator reserves only commits whose exact Runtime CI passed", () => {
  const run = (change = {}) => ({ head_sha: commit, head_branch: "main", event: "push", path: ".github/workflows/runtime-ci.yml", status: "completed", conclusion: "success", ...change });
  assert.equal(runtimeQualified(commit, () => ({ workflow_runs: [run()] })), true);
  assert.equal(runtimeQualified(commit, () => ({ workflow_runs: [run({ event: "workflow_dispatch" })] })), true);
  for (const change of [{ conclusion: "failure" }, { status: "in_progress", conclusion: null }, { event: "pull_request" },
    { head_sha: "b".repeat(40) }, { head_branch: "feature" }, { path: ".github/workflows/server-ci.yml" }]) {
    assert.equal(runtimeQualified(commit, () => ({ workflow_runs: [run(change)] })), false, JSON.stringify(change));
  }
});

function fakeGit({ ancestor = true, paths = [], files = {} } = {}) {
  return (...args) => {
    if (args[0] === "merge-base") {
      if (ancestor) return "";
      throw Object.assign(new Error("not an ancestor"), { status: 1 });
    }
    if (args[0] === "diff") return paths.map(path => `${path}\0`).join("");
    if (args[0] === "show") {
      if (args[1] in files) return files[args[1]];
      throw Object.assign(new Error("missing"), { status: 128 });
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

test("version-only manifest edits are not input changes when deciding what to publish", () => {
  const item = { name, directory: "packages/sdk" };
  const path = "packages/sdk/package.json";
  const files = { [`a:${path}`]: '{"name":"x","version":"1"}', [`b:${path}`]: '{"name":"x","version":"2"}' };
  assert.equal(inputChanged(path, item, "workspace", "a", "b", fakeGit({ files })), false);
  files[`b:${path}`] = '{"name":"x","version":"2","main":"y"}';
  assert.equal(inputChanged(path, item, "workspace", "a", "b", fakeGit({ files })), true);
  assert.equal(inputChanged("packages/sdk/new/package.json", item, "workspace", "a", "b", fakeGit({ files })), true);
  assert.equal(inputChanged("apps/editor/src/a.ts", item, "workspace", "a", "b", fakeGit()), false);
});

// A pnpm v9 lockfile in the generated layout: the Editor vendors an SDK
// tarball, protocol reaches "shared" through "wrapper" and client links protocol.
const lock = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

overrides:
  tar@<7.5.21: 7.5.21

importers:

  apps/editor:
    dependencies:
      '@mdbase-dev/sdk':
        specifier: file:vendor/sdk-a.tgz
        version: file:apps/editor/vendor/sdk-a.tgz
      left-pad:
        specifier: ^1.0.0
        version: 1.0.0
      shared:
        specifier: ^2.0.0
        version: 2.0.0

  packages/client:
    dependencies:
      '@mdbase-dev/connect-protocol':
        specifier: workspace:*
        version: link:../protocol
      noble:
        specifier: 2.4.0
        version: 2.4.0
    devDependencies:
      typescript:
        specifier: 5.9.3
        version: 5.9.3

  packages/protocol:
    dependencies:
      wrapper:
        specifier: ^1.0.0
        version: 1.0.0(peer@1.0.0)

packages:

  '@mdbase-dev/sdk@file:apps/editor/vendor/sdk-a.tgz':
    resolution: {integrity: sha512-AAAA, tarball: file:apps/editor/vendor/sdk-a.tgz}
    version: 0.1.0-beta.1

  left-pad@1.0.0:
    resolution: {integrity: sha512-left}

  noble@2.4.0:
    resolution: {integrity: sha512-noble}

  peer@1.0.0:
    resolution: {integrity: sha512-peer}

  shared@2.0.0:
    resolution: {integrity: sha512-shared}

  typescript@5.9.3:
    resolution: {integrity: sha512-ts}
    hasBin: true

  wrapper@1.0.0:
    resolution: {integrity: sha512-wrapper}
    peerDependencies:
      peer: ^1

snapshots:

  '@mdbase-dev/sdk@file:apps/editor/vendor/sdk-a.tgz':
    dependencies:
      noble: 2.4.0

  left-pad@1.0.0: {}

  noble@2.4.0: {}

  peer@1.0.0: {}

  shared@2.0.0: {}

  typescript@5.9.3: {}

  wrapper@1.0.0(peer@1.0.0):
    dependencies:
      peer: 1.0.0
      shared: 2.0.0
`;
const bump = (text, from, to) => text.replaceAll(from, to);
const selects = (before, after) => Object.fromEntries(["apps/editor", "packages/client", "packages/protocol", "runtime/packages/sdk"]
  .map(directory => [directory, lockfileChanged(before, after, directory)]));

test("an Editor-only SDK repin in the lockfile selects no published package", () => {
  const repin = bump(bump(bump(lock, "sdk-a.tgz", "sdk-b.tgz"), "sha512-AAAA", "sha512-BBBB"), "0.1.0-beta.1", "0.1.0-beta.2");
  // The Editor's exclusive dependencies may move with it.
  const exclusive = bump(repin, "left-pad@1.0.0", "left-pad@1.0.1").replace("        version: 1.0.0\n      shared", "        version: 1.0.1\n      shared");
  for (const after of [repin, exclusive]) {
    assert.deepEqual(selects(lock, after),
      { "apps/editor": true, "packages/client": false, "packages/protocol": false, "runtime/packages/sdk": false });
  }
  const files = { "a:pnpm-lock.yaml": lock, "b:pnpm-lock.yaml": repin };
  for (const [item, kind] of [[{ name: "@mdbase-dev/client", directory: "packages/client" }, "workspace"], [{ name, directory: "runtime/packages/sdk" }, "source"]]) {
    assert.equal(inputChanged("pnpm-lock.yaml", item, kind, "a", "b", fakeGit({ files })), false);
  }
});

test("a lockfile change in a package's own dependency closure selects it", () => {
  // Direct runtime dependency, shared with the Editor's vendored SDK.
  assert.deepEqual(selects(lock, bump(lock, "2.4.0", "2.5.0")),
    { "apps/editor": true, "packages/client": true, "packages/protocol": false, "runtime/packages/sdk": false });
  // Build tooling of the package itself, but not of the packages it links.
  assert.deepEqual(selects(lock, bump(lock, "5.9.3", "5.9.4")),
    { "apps/editor": false, "packages/client": true, "packages/protocol": false, "runtime/packages/sdk": false });
  // Shared transitive dependency, reached through a peer-suffixed snapshot and,
  // for client, through its workspace link to protocol.
  assert.deepEqual(selects(lock, bump(lock, "2.0.0", "2.0.1")),
    { "apps/editor": true, "packages/client": true, "packages/protocol": true, "runtime/packages/sdk": false });
  // Resolution settings such as overrides apply to every importer.
  assert.deepEqual(selects(lock, bump(lock, "tar@<7.5.21: 7.5.21", "tar@<7.5.22: 7.5.22")),
    { "apps/editor": true, "packages/client": true, "packages/protocol": true, "runtime/packages/sdk": false });
  // A package newly resolved by the lockfile.
  assert.deepEqual(selects(lock.replace("\n  packages/protocol:", "\n  packages/protocol-old:"), lock),
    { "apps/editor": false, "packages/client": true, "packages/protocol": true, "runtime/packages/sdk": false });
});

test("an unclassifiable lockfile fails closed by selecting", () => {
  // Unreadable files, other formats and YAML outside the generated layout.
  const unreadable = [
    undefined,
    "",
    "production\n",
    lock.replace("lockfileVersion: '9.0'", "lockfileVersion: '10.0'"),
    lock.slice(0, lock.indexOf("snapshots:")),
    lock.replace("settings:\n", "settings: &defaults\n"),
    lock.replace("  noble@2.4.0: {}", "  \"noble@2.4.0\": {}"),
    lock.replace("\nimporters:\n", "\nimporters:\n  - broken\n")
  ];
  // Entries in the package's closure with references that resolve to nothing
  // or fields that could carry dependency edges this reader does not follow.
  const unresolved = [
    lock.replace("    dependencies:\n      peer: 1.0.0", "    bundledDependencies:\n      peer: 1.0.0"),
    lock.replace("      shared: 2.0.0\n", "      shared: 2.0.9\n"),
    lock.replace("        version: 1.0.0(peer@1.0.0)", "        version: 1.0.0(peer@9.0.0)"),
    lock.replace("        version: link:../protocol", "        version: link:../missing"),
    lock.replace("  wrapper@1.0.0:\n    resolution", "  wrapper@1.0.1:\n    resolution")
  ];
  for (const after of [...unreadable, ...unresolved]) {
    assert.equal(lockfileChanged(lock, after, "packages/client"), true);
    assert.equal(lockfileChanged(after, lock, "packages/client"), true);
  }
  // A directory that is not an importer follows no references, but still
  // needs a lockfile it can read.
  for (const after of unreadable) assert.equal(lockfileChanged(lock, after, "runtime/packages/sdk"), true);
  assert.throws(() => lockfileClosure("production\n", "packages/client"), /lockfile-version-unsupported/);
  const item = { name: "@mdbase-dev/client", directory: "packages/client" };
  assert.equal(inputChanged("pnpm-lock.yaml", item, "workspace", "a", "b", fakeGit({ files: { "b:pnpm-lock.yaml": lock } })), true);
});

test("the production SDK repin between 6f79bdb3 and 9c564466 selects no published package", async () => {
  const blob = text => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
  const before = gunzipSync(readFileSync(new URL("fixtures/pnpm-lock-6f79bdb3.yaml.gz", import.meta.url))).toString("utf8");
  assert.equal(blob(before), "e4165b41c10f01955631bf4d0e2ad057c56edd2d");
  // The complete lockfile diff of #1509 and #1510 (chore: vendor verified production SDK).
  const after = before.replaceAll("ea1275ab-production-beta202", "6f79bdb3-production-beta204")
    .replace("sha512-uNBCVCbXZnyu0aG4YkIk16L7kOkE5mAHpJG2OBgJe5vv4S71pgNcGH/GoN2pKpI9C/N72I6G0WmJMRNrwykEIQ==",
      "sha512-/Yik8gh+0RbszoATRLvQB91YQxqh8YJRUoKQv4qCCKJaZrvbvRe+hTEYZ6mU7S4ISaudbpEHC6M7s6mqoLkGXQ==")
    .replace("\n    version: 0.1.0-beta.202\n", "\n    version: 0.1.0-beta.204\n");
  assert.equal(blob(after), "c708b6c0ff22ab223e5ca9b14626833087e95bac");
  for (const directory of publicPackageDirectories) {
    assert.notEqual(lockfileClosure(before, directory), null);
    assert.equal(lockfileChanged(before, after, directory), false, directory);
  }
  assert.equal(lockfileClosure(before, "runtime/packages/sdk"), null);
  assert.equal(lockfileChanged(before, after, "runtime/packages/sdk"), false);
  assert.equal(lockfileChanged(before, after, "apps/editor"), true);
});

test("workspace build settings and UI pins outside the age exemption remain publication inputs", () => {
  const path = "pnpm-workspace.yaml";
  const before = "minimumReleaseAgeExclude:\n  - '@mdbase-dev/ui@0.2.100'\noverrides:\n  - '@mdbase-dev/ui@0.2.100'\n";
  const protocol = before.replace("@mdbase-dev/ui", "@mdbase-dev/connect-protocol");
  assert.equal(contentChanged(path, before, before.replace("0.2.100", "0.2.101")), false);
  assert.equal(contentChanged(path, protocol, protocol.replace("0.2.100", "0.2.101")), true);
  for (const after of [before.replaceAll("0.2.100", "0.2.101"), before + "nodeLinker: hoisted\n", undefined]) {
    assert.equal(inputChanged(path, { directory: "packages/protocol" }, "workspace", "a", "b",
      fakeGit({ files: { ["a:" + path]: before, ["b:" + path]: after } })), true);
  }
});

test("ancestry invocation failures are named and never interpreted as an ahead baseline", () => {
  for (const failAt of [1, 2]) {
    let calls = 0;
    assert.throws(() => baselineHistory("a".repeat(40), "b".repeat(40), () => {
      calls++;
      throw Object.assign(new Error("RAW-GIT-STDERR"), { status: calls === failAt ? 128 : 1 });
    }), { message: "publication-ancestry-unavailable" });
    assert.equal(calls, failAt);
  }
});

const A = "a".repeat(40), B = "b".repeat(40), old = "c".repeat(40);
const proof = commit => ({ commit, run: 23, attempt: 1, artifact: 17, digest: "sha256:" + "d".repeat(64) });
const allocate = versions => versions.includes("0.4.1") ? "0.4.2" : "0.4.1";
const inventory = () => ["connect-protocol", "i18n", "sdk", "sdk-lab", "sdk-staging", "ui"].map(
  id => ({ name: "@mdbase-dev/" + id, commit: old, version: "0.4.0", versions: ["0.4.0"] }));

test("publish only the qualified candidate of a production commit, recovering a missing RC first", () => {
  const items = inventory(), tags = { versions: [], records: [] };
  const options = { commit: A, proof: proof(A), production: A, tags, inventory: items, changed: true, allocate };
  const recovery = releaseDecision(options);
  assert.equal(recovery.version, "0.4.1-rc.1");
  assert.equal(recovery.finding, "missing-qualified-rc");
  tags.records.push(recovery);
  tags.versions.push(recovery.version);
  for (const item of items) item.versions.push(recovery.version);
  const promotion = releaseDecision(options);
  assert.equal(promotion.version, "0.4.1");
  assert.equal(promotion.candidate, recovery.version);
  tags.records.push(promotion);
  tags.versions.push(promotion.version);
  for (const item of items.slice(0, 3)) Object.assign(item, { version: promotion.version, commit: A });
  assert.deepEqual(releaseDecision(options), promotion, "a partial promotion retains its original reservation");
  assert.equal(releaseDecision({ ...options, production: B, changed: false }), null);
});

test("production advances after three packages: the next tick converges B and a late A run cannot move latest", async () => {
  const items = inventory(), tags = { versions: [], records: [] }, events = [];
  let production = A;
  function tick(commit) {
    return releaseDecision({ commit, proof: proof(commit), production, tags, inventory: items, changed: true, allocate });
  }
  function reserve(record) {
    tags.records.push(record);
    tags.versions.push(record.version);
  }
  async function run(record, switchAfterThree = false) {
    const start = events.length;
    const missing = items.filter(item => !item.versions.includes(record.version));
    return advancePackages({ ...record, packages: items }, missing, {
      recheck() {}, readProduction: () => production,
      publish({ name }, tag) {
        events.push({ name, version: record.version, tag });
        const item = items.find(item => item.name === name);
        item.versions.push(record.version);
        if (tag === "latest") Object.assign(item, { commit: record.commit, version: record.version });
        if (switchAfterThree && events.length === start + 3) production = B;
      },
      status: (state, details) => ({ state, ...details }),
    });
  }
  const aRc = tick(A);
  reserve(aRc);
  await run(aRc);
  const aStable = tick(A);
  reserve(aStable);
  const interrupted = await run(aStable, true);
  assert.equal(interrupted.state, "production-moved");
  assert.equal(interrupted.production, B);
  assert.deepEqual(interrupted.published, items.slice(0, 3).map(item => item.name));
  const bRc = tick(B);
  assert.equal(bRc.version, "0.4.2-rc.1");
  reserve(bRc);
  await run(bRc);
  const bStable = tick(B);
  assert.equal(bStable.version, "0.4.2");
  reserve(bStable);
  await run(bStable);
  assert(items.every(item => item.commit === B && item.version === bStable.version));
  const count = events.length;
  assert.equal((await run(aStable)).state, "production-moved");
  assert.equal(events.length, count);
  assert.equal(tick(B), null);
});

test("stable tags cannot name another candidate, commit or staging proof", () => {
  const record = { schema: "mdbase-npm-line/1", commit: A, version: "0.4.1", candidate: "0.4.1-rc.2", proof: proof(A) };
  const api = (record, target = A, type = "tag") => path => path.includes("/ref/")
    ? { object: { type, sha: old } } : { tag: "v0.4.1", object: { type: "commit", sha: target }, message: JSON.stringify(record) };
  assert.deepEqual(readReservation("v0.4.1", A, api(record)), record);
  for (const changes of [{ schema: "other" }, { commit: B }, { version: "0.4.2" }, { candidate: "0.4.2-rc.1" },
    { proof: proof(B) }, { proof: { ...proof(A), attempt: 2 } }]) {
    assert.throws(() => readReservation("v0.4.1", A, api({ ...record, ...changes })));
  }
  assert.throws(() => readReservation("v0.4.1", A, api(record, B)));
  assert.throws(() => readReservation("v0.4.1", A, api(record, A, "commit")));
});

test("an exact registry read distinguishes absence from indeterminate or unverifiable publication", async () => {
  const bytes = Buffer.from("qualified fixture");
  const entry = { name, version: "0.4.0", dist: { integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    tarball: "https://registry.npmjs.org/@mdbase-dev/sdk/-/sdk-0.4.0.tgz" } };
  const identity = "https://github.com/mdbase-dev/mdbase-connect/.github/workflows/publish-npm.yml@refs/tags/v0.4.0";
  const request = async url => String(url).endsWith(".tgz") ? { status: 200, arrayBuffer: () => bytes } : { status: 200, json: () => entry };
  const read = overrides => npmArchive(name, "0.4.0", A, { request, prove: () => ({ commit: A, identity }), ...overrides });
  assert.deepEqual(await read({}), bytes);
  assert.equal(await read({ request: () => ({ status: 404 }) }), null);
  for (const code of [401, 403, 429, 500, 503]) await assert.rejects(read({ request: () => ({ status: code }) }), /registry lookup refused/);
  // 429 and 5xx are marked transient so only the post-publish observation retries them (#2662).
  for (const code of [429, 500, 503]) await assert.rejects(read({ request: () => ({ status: code }) }), RegistryUnavailable);
  for (const code of [401, 403]) await assert.rejects(read({ request: () => ({ status: code }) }), assert.AssertionError);
  // The tarball is a separate read: a 404 there is RegistryMissing, a 429/5xx RegistryUnavailable,
  // anything else an assertion failure. None of them is mistaken for absence.
  const tarball = status => read({ request: async url => String(url).endsWith(".tgz") ? { status } : { status: 200, json: () => entry } });
  await assert.rejects(tarball(404), RegistryMissing);
  for (const code of [429, 502, 503]) await assert.rejects(tarball(code), RegistryUnavailable);
  for (const code of [401, 403, 410]) await assert.rejects(tarball(code), assert.AssertionError);
  await assert.rejects(read({ prove: () => ({ commit: B, identity }) }));
  await assert.rejects(read({ prove: () => ({ commit: A, identity: identity.replace("v0.4.0", "other") }) }));
  entry.dist.integrity = integrity;
  await assert.rejects(read({}));
});

test("post-publish observation waits out registry propagation but nothing else (#2644, #2662)", async () => {
  const bytes = Buffer.from("published fixture");
  // A fake clock: each wait advances it, and each read takes 5 s.
  const observe = (archive, waits, options = {}) => {
    let clock = 0;
    const timed = async (...args) => { clock += 5_000; return archive(...args); };
    return observePublication(name, "0.9.15", A, { archive: timed, now: () => clock,
      wait: ms => { waits.push(ms); clock += ms; }, ...options });
  };
  const clearsAfter = (misses, miss) => {
    let calls = 0;
    return async () => ++calls > misses ? bytes : miss();
  };

  // A missing version, attestation or tarball, and a 429/5xx from any read, all clear,
  // backing off 10 s, 20 s, 40 s and then every 60 s.
  for (const miss of [() => null, () => { throw new RegistryMissing("-/npm/v1/attestations/x"); },
    () => { throw new RegistryMissing("/@mdbase-dev/sdk/-/sdk-0.9.15.tgz"); },
    () => { throw new RegistryUnavailable("@mdbase-dev/sdk@0.9.15: tarball read refused (503)"); },
    () => { throw new RegistryUnavailable("npm registry read refused: HTTP 429 (x)"); }]) {
    const waits = [];
    assert.deepEqual(await observe(clearsAfter(6, miss), waits), bytes);
    assert.deepEqual(waits, [10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  }

  // A 404 on the tarball about seven minutes after publishing (the #2662 runs) is inside the window.
  {
    const waits = [];
    let clock = 0;
    const archive = async () => { if (clock < 7 * 60_000) throw new RegistryMissing("/x.tgz"); return bytes; };
    assert.deepEqual(await observePublication(name, "0.9.15", A, { archive, now: () => clock,
      wait: ms => { waits.push(ms); clock += ms; } }), bytes);
    assert.ok(clock >= 7 * 60_000 && clock < 8 * 60_000);
  }

  // A miss that outlasts the 30-minute window fails with a distinct, triageable message,
  // and never waits past the deadline.
  for (const miss of [async () => { throw new RegistryMissing("/x.tgz"); }, async () => null]) {
    const waits = [];
    await assert.rejects(observe(miss, waits), /^Error: publication-not-propagated: .*30-minute window/);
    const total = waits.reduce((sum, ms) => sum + ms, 0);
    // Reads take time too (5 s each here), so the waits alone come to a little under the window.
    assert.ok(total <= 30 * 60_000 && total > 25 * 60_000, `waited ${total} ms`);
    assert.ok(waits.every(ms => ms <= 60_000));
  }

  // The deadline is shared: a later package gets only what an earlier one left.
  {
    const waits = [];
    await assert.rejects(observe(async () => null, waits, { deadline: 2 * 60_000 }), /publication-not-propagated/);
    assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 2 * 60_000);
    const none = [];
    await assert.rejects(observe(async () => null, none, { deadline: 0 }), /publication-not-propagated/);
    assert.deepEqual(none, []);
  }

  // Any other failure, including a 403 or an integrity, release-record, provenance or commit
  // mismatch after the version appears, fails on the first read with no wait.
  for (const error of [new assert.AssertionError({ message: "npm registry read refused: HTTP 403" }),
    new assert.AssertionError({ message: "commit differs" }), new assert.AssertionError({ message: "integrity differs" }),
    new Error("Exactly one npm provenance attestation is required.")]) {
    const waits = [];
    await assert.rejects(observe(async () => { throw error; }, waits), error);
    assert.deepEqual(waits, []);
  }

  // End to end through npmArchive: a tarball 404 then 200 succeeds, a wrong tarball fails at once.
  const good = Buffer.from("published tarball");
  const entry = { name, version: "0.9.15", dist: { integrity: "sha512-" + createHash("sha512").update(good).digest("base64"),
    tarball: "https://registry.npmjs.org/@mdbase-dev/sdk/-/sdk-0.9.15.tgz" } };
  const identity = "https://github.com/mdbase-dev/mdbase-connect/.github/workflows/publish-npm.yml@refs/tags/v0.9.15";
  const through = (tarballs, waits) => {
    let clock = 0;
    const request = async url => String(url).endsWith(".tgz") ? tarballs.shift() : { status: 200, json: () => entry };
    return observePublication(name, "0.9.15", A, { now: () => clock, wait: ms => { waits.push(ms); clock += ms; },
      archive: (n, v, c) => npmArchive(n, v, c, { request, prove: () => ({ commit: A, identity }) }) });
  };
  {
    const waits = [];
    assert.deepEqual(await through([{ status: 404 }, { status: 503 }, { status: 200, arrayBuffer: () => good }], waits), good);
    assert.deepEqual(waits, [10_000, 20_000]);
  }
  {
    const waits = [];
    await assert.rejects(through([{ status: 404 }, { status: 200, arrayBuffer: () => Buffer.from("tampered") }], waits), assert.AssertionError);
    assert.deepEqual(waits, [10_000]);
  }
});

test("new SDK names stay in bootstrap with the registry's 0.0.0-stage placeholder, not with any other version", () => {
  const meta = (...versions) => ({ "dist-tags": { bootstrap: "0.0.0-bootstrap.0", latest: "0.0.0-bootstrap.0" },
    versions: Object.fromEntries(versions.map(v => [v, {}])) });
  assert.equal(bootstrapOnly(meta("0.0.0-bootstrap.0")), true);
  assert.equal(bootstrapOnly(meta("0.0.0-bootstrap.0", "0.0.0-stage")), true);
  assert.equal(bootstrapOnly(meta("0.0.0-bootstrap.0", "0.0.0-stage", "0.9.15-rc.1")), true);
  assert.equal(bootstrapOnly(meta("0.0.0-bootstrap.0", "0.9.15")), false);
  assert.equal(bootstrapOnly(meta("0.0.0-bootstrap.0", "0.0.1-stage")), false);
  assert.equal(bootstrapOnly(meta("0.0.0-stage")), false);
  assert.equal(bootstrapOnly({ ...meta("0.0.0-bootstrap.0"), "dist-tags": { latest: "0.0.0-bootstrap.0" } }), false);
});
