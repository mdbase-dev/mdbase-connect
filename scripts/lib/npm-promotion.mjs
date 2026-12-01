import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { candidateVersion } from "./continuous-client-release.mjs";

const payloadReader = fileURLToPath(new URL("./npm-package-payload.py", import.meta.url));
const integrity = bytes => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
export const archiveName = (name, version) => `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

function digest(path, name, version, names, ...promote) {
  return execFileSync("python3", [payloadReader, path, name, version, JSON.stringify(names), ...promote],
    { encoding: "utf8", stdio: "pipe" }).trim();
}

export function stampQualifiedWorkspace(input, output, name, sourceVersion, plan) {
  const names = plan.packages.map(item => item.name);
  digest(input, name, sourceVersion, names, "--promote", plan.version, output, "--qualify", plan.commit);
}

export function candidateReceipt(plan, directory) {
  const { commit, version, packages } = plan;
  assert.match(version, candidateVersion);
  assert.match(commit, /^[a-f0-9]{40}$/);
  const names = packages.map(item => item.name);
  return { schema: "mdbase-npm-rc/1", commit, tag: `v${version}`, packages: names.map(name => {
    const file = join(directory, archiveName(name, version));
    return { name, integrity: integrity(readFileSync(file)), digest: digest(file, name, version, names) };
  }) };
}

// The caller verifies the receipt attestation and package provenance before providing bytes.
// Prepare every archive, including already-published stable packages, before any mutation.
export async function preparePromotion(plan, receipt, directory, { fetchQualified, stableArchive }) {
  const { commit, version, candidate, packages } = plan;
  assert.equal(candidateVersion.exec(candidate)?.[1], version);
  assert.equal(receipt.schema, "mdbase-npm-rc/1");
  assert.equal(receipt.commit, commit);
  assert.equal(receipt.tag, `v${candidate}`);
  const names = packages.map(item => item.name);
  assert.deepEqual(receipt.packages.map(item => item.name), names);
  mkdirSync(directory, { recursive: true });
  const missing = [];
  for (const entry of receipt.packages) {
    const { name } = entry;
    const bytes = await fetchQualified(name, candidate);
    assert.equal(integrity(bytes), entry.integrity, `${name}: candidate integrity mismatch`);
    const input = join(directory, archiveName(name, candidate));
    const output = join(directory, archiveName(name, version));
    writeFileSync(input, bytes, { flag: "wx" });
    assert.equal(digest(input, name, candidate, names, "--promote", version, output), entry.digest);
    assert.equal(digest(output, name, version, names), entry.digest);
    const existing = await stableArchive(name, version);
    if (existing === null) {
      missing.push({ name, filename: basename(output) });
    } else {
      const path = join(directory, `existing-${archiveName(name, version)}`);
      writeFileSync(path, existing, { flag: "wx" });
      assert.equal(digest(path, name, version, names), entry.digest, `${name}: stable payload differs from its candidate`);
    }
  }
  return missing;
}
