import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { ensureSdkRelease } from "../publish-sdk-prerelease.mjs";
import { createHash } from "node:crypto";

const root = resolve(import.meta.dirname, "../..");
const contract = JSON.parse(readFileSync(join(root, "config/release-components.json"))).sdkPublication;

const version = "0.5.1";
const commit = "a".repeat(40);
const tag = "sdk-v" + version;

function fixture(context) {
  const directory = mkdtempSync(join(root, ".sdk-publication-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  function pack(environment, overrides = {}, sourceCommit = commit) {
    const packageDirectory = join(directory, environment, "package");
    mkdirSync(join(packageDirectory, "dist/native"), { recursive: true });
    const manifest = { name: contract.environments[environment].package, version,
      dependencies: { "@mdbase-dev/connect-protocol": version }, publishConfig: { registry: contract.productionRegistry },
      ...overrides };
    writeFileSync(join(packageDirectory, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(packageDirectory, "dist/native/provenance.json"), JSON.stringify({
      schema: "mdbase-sdk/npm-publication/1", commit: sourceCommit, environment, trust: contract.environments[environment],
    }));
    const filename = environment === "production" ? "sdk-production.tgz" : contract.prerelease.assets[environment];
    execFileSync("tar", ["-czf", join(directory, filename), "-C", join(directory, environment), "package"]);
    writeFileSync(join(directory, `${filename}.sigstore.json`), JSON.stringify({ synthetic: true }));
    return join(directory, filename);
  }
  pack("staging");
  pack("lab");

  const stored = new Map(), writes = [], checked = [];
  let ref, release;
  async function request(input, options = {}) {
    const url = new URL(input), { method = "GET" } = options;
    if (url.pathname.includes("/releases/assets/")) {
      assert.equal(options.headers.Accept, "application/octet-stream");
      const asset = release.assets.find(item => item.id === Number(url.pathname.split("/").at(-1)));
      return new Response(stored.get(asset.name));
    }
    assert.equal(options.headers.Authorization, "Bearer fixture");
    if (method !== "GET") writes.push(method);
    if (url.pathname.includes("/git/ref")) {
      if (method === "POST") ref = { object: { type: "commit", sha: commit } };
      return ref ? Response.json(ref) : new Response(null, { status: 404 });
    }
    if (method === "GET" && url.pathname.includes("/releases/tags/")) {
      return release ? Response.json(release) : new Response(null, { status: 404 });
    }
    if (method === "POST" && url.pathname.endsWith("/releases")) {
      const body = JSON.parse(options.body);
      assert.equal(body.make_latest, "false");
      assert.equal(body.target_commitish, commit);
      release = { ...body, assets: [], id: 12 };
      return Response.json(release, { status: 201 });
    }
    if (url.hostname === "uploads.github.com") {
      const name = url.searchParams.get("name");
      assert(!stored.has(name));
      stored.set(name, options.body);
      const asset = { id: stored.size, name, state: "uploaded", digest: "sha256:" + createHash("sha256").update(options.body).digest("hex") };
      release.assets.push(asset);
      return Response.json(asset, { status: 201 });
    }
    if (method === "PATCH") {
      assert.equal(release.assets.length, 4);
      Object.assign(release, JSON.parse(options.body));
      return Response.json(release);
    }
    assert.fail(input);
  }
  const options = { directory, commit, version, publication: contract, request, token: "fixture",
    readProduction: () => commit, verifyBundle: (archive, bundle, v, sha) => {
      assert.equal(v, version);
      assert.equal(sha, commit);
      assert(readFileSync(archive).length);
      assert.deepEqual(JSON.parse(readFileSync(bundle)), { synthetic: true });
      checked.push(bundle);
    } };
  return { options, stored, writes, checked, pack, release: () => release };
}

test("publish both signed originals before npm latest and verify all four retained assets on retry", async t => {
  const value = fixture(t);
  assert.equal(await ensureSdkRelease(value.options), commit);
  assert.equal(value.release().draft, false);
  assert.deepEqual([...value.stored.keys()].sort(), ["sdk-lab.tgz", "sdk-lab.tgz.sigstore.json", "sdk-staging.tgz", "sdk-staging.tgz.sigstore.json"]);
  value.writes.length = 0;
  await ensureSdkRelease(value.options);
  assert.deepEqual(value.writes, []);
  assert.equal(value.checked.filter(path => path.endsWith(".sigstore.retained.json")).length, 2);
  value.release().assets[0].digest = "sha256:" + "0".repeat(64);
  await assert.rejects(ensureSdkRelease(value.options), /differs/);
});

test("a production move leaves the release draft and a substituted SDK cannot create a tag", async t => {
  const value = fixture(t), next = "b".repeat(40);
  assert.equal(await ensureSdkRelease({ ...value.options, readProduction: () => next }), next);
  assert.equal(value.release().draft, true);
  const second = fixture(t);
  second.pack("lab", { name: "@mdbase-dev/sdk" });
  await assert.rejects(ensureSdkRelease(second.options));
  assert.deepEqual(second.writes, []);
});
