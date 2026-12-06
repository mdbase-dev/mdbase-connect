import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { buildAppTrust } from "../../runtime/packages/sdk/scripts/build-app-trust.mjs";
import { checkedSdkAsset, exactSdkVersion, refreshSdkRuntimePin, requireSdkPublicationReady, sdkPackages, sdkTarget, validateSdkPublication } from "./sdk-publication.mjs";

const root = resolve(import.meta.dirname, "../..");
const contract = JSON.parse(readFileSync(join(root, "config/release-components.json"))).sdkPublication;
const clone = () => structuredClone(contract);

test("all three environment identities and reviewed trust bytes validate", () => {
  validateSdkPublication(contract, root);
  assert.equal(sdkTarget(contract, "production").package, "@mdbase-dev/sdk");
  for (const environment of [undefined, "local", "__proto__", "latest"]) {
    assert.throws(() => sdkTarget(contract, environment));
  }
});

test("publication requires explicit qualification", () => {
  assert.throws(() => requireSdkPublicationReady({ ...contract, ready: false }), /qualify/);
  assert.throws(() => requireSdkPublicationReady({ ready: "true" }));
  requireSdkPublicationReady({ ready: true });
});

test("cross-environment packages, trust swaps and caller-supplied roots fail closed", () => {
  for (const mutate of [
    value => { value.environments.production = value.environments.staging; },
    value => { value.environments.production.package = sdkPackages.lab; },
    value => { value.environments.production.sha256 = value.environments.lab.sha256; },
    value => { value.environments.production.cpOrigin = "https://attacker.invalid"; },
    value => { value.environments.production.trustedRoots = ["00".repeat(32)]; },
    value => { value.environments.production.sourceCommit = "00".repeat(20); },
    value => { value.environments.production.bytes += 1; },
    value => { value.environments.local = value.environments.lab; },
    value => { value.productionRegistry = "https://npm.pkg.github.com/"; },
  ]) {
    const value = clone();
    mutate(value);
    assert.throws(() => validateSdkPublication(value, root));
  }
});

test("runtime bytes cannot substitute a new WASM under the committed integrity pin", () => {
  const directory = mkdtempSync(join(root, ".sdk-publication-test-"));
  try {
    const file = join(directory, "runtime.wasm");
    const bytes = Buffer.from("synthetic runtime");
    writeFileSync(file, bytes);
    const pin = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    assert.deepEqual(checkedSdkAsset(file, pin), bytes);
    writeFileSync(file, Buffer.from("synthetic runtimE"));
    assert.throws(() => checkedSdkAsset(file, pin), /SHA-256 mismatch/);
    writeFileSync(file, "short");
    assert.throws(() => checkedSdkAsset(file, pin), /byte length mismatch/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("explicit runtime pin refresh preserves other assets and rejects invalid modules without writing", () => {
  const directory = mkdtempSync(join(root, ".sdk-publication-test-"));
  try {
    const file = join(directory, "runtime.wasm"), manifest = join(directory, "pins.json");
    const original = JSON.parse(readFileSync(join(root, "runtime/packages/sdk/src/application/asset-pins.json")));
    writeFileSync(manifest, JSON.stringify(original));
    writeFileSync(file, Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
    const pin = refreshSdkRuntimePin(file, manifest, "ab".repeat(20));
    assert.deepEqual(checkedSdkAsset(file, pin), readFileSync(file));
    assert.equal(pin.source.commit, "ab".repeat(20));
    assert.equal(pin.source.repository, original.runtime.source.repository);
    assert.equal(pin.maxBytes, pin.bytes);
    const updated = JSON.parse(readFileSync(manifest));
    assert.deepEqual({ ...updated, runtime: original.runtime }, original);
    const saved = readFileSync(manifest, "utf8");
    writeFileSync(file, "not WASM");
    assert.throws(() => refreshSdkRuntimePin(file, manifest, "ab".repeat(20)), /valid compiled WASM/);
    assert.equal(readFileSync(manifest, "utf8"), saved);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("canonical trust generator emits one fixed environment, never a runtime selector", async () => {
  const directory = mkdtempSync(join(root, ".sdk-publication-test-"));
  try {
    const pin = contract.environments.production;
    const asset = JSON.parse(readFileSync(join(root, "config/next-trust/production.json")));
    const normalized = {
      schema: "mdbn-trust/normalized/1", environment: "production",
      control_plane_origin: pin.cpOrigin, log_origin: pin.logOrigin, asset_sha256: pin.sha256,
      source: asset.source, roots: asset.roots.map(value => value.public_key), policy_pins_cbor_hex: "01",
    };
    const verifier = join(directory, "synthetic-verifier");
    writeFileSync(verifier, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(normalized))});\n`, { mode: 0o700 });
    const output = join(directory, "packaged-trust.mjs");
    buildAppTrust({ ...pin, environment: "production", asset: join(root, "config/next-trust/production.json"), verifier, output });
    const { appReleaseTrust } = await import(pathToFileURL(output));
    const release = appReleaseTrust();
    assert.equal(release.environment, "production");
    assert(Object.isFrozen(release));
    const source = readFileSync(output, "utf8");
    for (const environment of ["staging", "lab"]) {
      const other = JSON.parse(readFileSync(join(root, "config/next-trust", `${environment}.json`)));
      assert(!source.includes(other.roots[0].public_key));
      assert(!source.includes(contract.environments[environment].cpOrigin));
      assert.throws(() => buildAppTrust({ ...contract.environments[environment], environment,
        asset: "unused", verifier, output: join(directory, `${environment}.mjs`) }));
    }
    assert.deepEqual(appReleaseTrust({ environment: "lab", trustedRoots: [] }), release);
    release.trustedRoots[0].fill(0);
    assert.equal(Buffer.from(appReleaseTrust().trustedRoots[0]).toString("hex"), normalized.roots[0]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy archive publisher accepts scoped runtime packages, rejects SDKs, unscoped names and paths outside runtime/npm", async () => {
  const { checkLegacyArchive } = await import("../sdk-publication.mjs");
  for (const file of ["../sdk.tgz", "/sdk.tgz", "runtime/npm/../sdk.tgz"]) {
    assert.throws(() => checkLegacyArchive(file));
  }
  const runtimePackages = ["@mdbase-dev/mdbase", "@mdbase-dev/obsidian-runtime"];
  for (const packageName of [...runtimePackages, "mdbase", ...Object.values(sdkPackages)]) {
    mkdirSync(join(root, "runtime/npm"), { recursive: true });
    const directory = mkdtempSync(join(root, "runtime/npm/.sdk-publication-test-"));
    const archive = `runtime/npm/sdk-publication-test-${packageName.replace(/^@/, "").replaceAll("/", "-")}.tgz`;
    try {
      writeFileSync(join(directory, "package.json"), JSON.stringify({ name: packageName }));
      execFileSync("tar", ["-czf", join(root, archive), "--transform=s,^,package/,", "-C", directory, "package.json"]);
      if (runtimePackages.includes(packageName)) assert.doesNotThrow(() => checkLegacyArchive(archive));
      else assert.throws(() => checkLegacyArchive(archive), /SDK archives cannot use/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(join(root, archive), { force: true });
    }
  }
});

test("production dependency admission rejects all aliases, URLs, tarballs and mutable versions", () => {
  assert.equal(exactSdkVersion("0.0.1-next.0"), "0.0.1-next.0");
  for (const specifier of [undefined, "latest", "next", "^0.0.1", "~0.0.1", "*", "0.0.1 || 0.0.2",
    "npm:@mdbase-dev/sdk-staging@0.0.1-next.0", "npm:@mdbase-dev/sdk@0.0.1-next.0",
    "https://github.com/mdbase-dev/mdbase-connect/releases/download/sdk-v0.0.1-next.0/sdk-staging.tgz",
    "https://registry.npmjs.org/@mdbase-dev/sdk/-/sdk-0.0.1-next.0.tgz", "file:vendor/sdk.tgz", "./sdk.tgz", "workspace:*", "01.0.0", "0.0.1\n", " 0.0.1"]) {
    assert.throws(() => exactSdkVersion(specifier));
  }
});
