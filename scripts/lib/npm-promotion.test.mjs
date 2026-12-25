import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { archiveName, candidateReceipt, preparePromotion, stampQualifiedWorkspace } from "./npm-promotion.mjs";
import { sdkPackages } from "./sdk-publication.mjs";
import { publicPackages } from "../public-packages.mjs";
import { stagingCommit } from "./staging-npm-qualification.mjs";

test("resume a partial promotion at the same version after proving all six payloads", async t => {
  const root = mkdtempSync(join(tmpdir(), "npm-promotion-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packages = [...await publicPackages(), ...Object.values(sdkPackages).map(name => ({ name }))];
  const commit = "a".repeat(40), candidate = "0.4.1-rc.2", version = "0.4.1";
  const plan = { commit, packages, version, candidate };
  const input = join(root, "package"), artifacts = join(root, "rc");
  mkdirSync(input);
  mkdirSync(artifacts);
  function archive(name, v, directory, changes = {}) {
    const manifest = { name, version: v, dependencies: { "@mdbase-dev/connect-protocol": v }, ...changes.manifest };
    if (name === "@mdbase-dev/ui") manifest.peerDependencies = { "@mdbase-dev/sdk": v };
    writeFileSync(join(input, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(join(input, "index.js"), changes.source ?? "export const qualified = true;\n");
    writeFileSync(join(input, "packaged-trust.js"), changes.trust ?? "fixture");
    const output = join(directory, archiveName(name, v));
    execFileSync("tar", ["-czf", output, "-C", root, "package"]);
    return readFileSync(output);
  }
  const registry = new Map(packages.map(({ name }) => [name, archive(name, candidate, artifacts)]));
  const receipt = candidateReceipt({ ...plan, version: candidate }, artifacts);
  const stable = new Map();
  const dependencies = {
    fetchQualified: name => registry.get(name), stableArchive: name => stable.get(name) ?? null,
  };
  const first = join(root, "first");
  const all = await preparePromotion(plan, receipt, first, dependencies);
  assert.equal(all.length, 6);
  for (const { name, filename } of all.slice(0, 3)) stable.set(name, readFileSync(join(first, filename)));
  assert.deepEqual(await preparePromotion(plan, receipt, join(root, "retry"), dependencies), all.slice(3));
  const name = all[0].name;
  for (const [index, changes] of [
    { source: "export const qualified = false;\n" }, { trust: "other fixture" },
    { manifest: { dependencies: { "@mdbase-dev/i18n": version } } },
  ].entries()) {
    stable.set(name, archive(name, version, root, changes));
    await assert.rejects(preparePromotion(plan, receipt, join(root, `changed-${index}`), dependencies), /payload differs/);
  }
  registry.set(name, archive(name, candidate, root, { trust: "different" }));
  await assert.rejects(preparePromotion(plan, receipt, join(root, "substituted"), dependencies), /integrity mismatch/);
});

test("only the exact protected Server CD attempt and cleared staging gates qualify an artifact", () => {
  const commit = "a".repeat(40), ops = "b".repeat(40), image = "c".repeat(40);
  const repository = { full_name: "mdbase-dev/mdbase-cloud-ops" };
  const release = `main-${commit.slice(0, 12)}`;
  const lock = JSON.stringify({schemaVersion: 1, product: { repository: "mdbase-dev/mdbase-connect", commit, imageCommit: image }, release});
  const records = [
    { name: "cd-staging-state-retry", expired: false, workflow_run: { id: 10, head_sha: ops } },
    { repository, head_repository: repository, path: ".github/workflows/server-cd.yml", head_branch: "main",
      head_sha: ops, id: 10, run_attempt: 1, event: "schedule" },
    { schema_version: 1, run_id: "10", ops_commit: ops, baseline_verified: "passed", candidate: { commit, image_commit: image, release } },
    lock,
    { schema_version: 2, kind: "staging-candidate-acceptance", qualified_ops_commit: ops, product_commit: commit,
      release, locks: { staging_sha256: createHash("sha256").update(lock).digest("hex") } },
    { candidate: commit, release, verdict: "promote", rules: [{ result: "pass" }] },
  ];
  assert.equal(stagingCommit(...records), commit);
  for (const [index, change] of [[0, { expired: true }], [0, { name: "lab-local-disposable" }],
    [1, { run_attempt: 2 }], [1, { event: "pull_request" }], [1, { head_branch: "test" }],
    [2, { ops_commit: commit }], [4, { release: "other" }], [4, { locks: { staging_sha256: commit } }], [5, { candidate: image }],
    [5, { verdict: "defer" }], [5, { rules: [] }]]) {
    const copy = structuredClone(records);
    Object.assign(copy[index], change);
    assert.throws(() => stagingCommit(...copy));
  }
});

test("stamping the qualified UI pack pins every internal dependency and preserves its compiled bytes", async t => {
  const directory = mkdtempSync(join(tmpdir(), "qualified-ui-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "package");
  mkdirSync(source);
  const manifest = JSON.parse(readFileSync(new URL("../../packages/app-ui/package.json", import.meta.url)));
  const input = join(directory, "source.tgz"), output = join(directory, "candidate.tgz");
  const bytes = Buffer.from("export const fixture = true;\n");
  writeFileSync(join(source, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(source, "index.js"), bytes);
  execFileSync("tar", ["-czf", input, "-C", directory, "package"]);
  const packages = [...await publicPackages(), ...Object.values(sdkPackages).map(name => ({ name }))];
  const plan = { version: "0.4.1-rc.1", commit: "a".repeat(40), packages };
  stampQualifiedWorkspace(input, output, manifest.name, manifest.version, plan);
  const packed = JSON.parse(execFileSync("tar", ["-xOf", output, "package/package.json"]));
  assert.equal(packed.version, plan.version);
  assert.equal(packed.peerDependencies["@mdbase-dev/sdk"], plan.version);
  assert.equal(packed.devDependencies["@mdbase-dev/sdk"], plan.version);
  assert.equal(packed.peerDependencies["@mdbase-dev/i18n"], plan.version);
  assert.equal(packed.peerDependencies.react, manifest.peerDependencies.react);
  assert.deepEqual(packed.mdbaseRelease, { commit: plan.commit, candidate: plan.version });
  assert.deepEqual(execFileSync("tar", ["-xOf", output, "package/index.js"]), bytes);
});
