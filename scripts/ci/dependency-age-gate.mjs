import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { parse } = createRequire(new URL("../../packages/protocol/package.json", import.meta.url))("yaml");
const npm = join(execFileSync("npm", ["root", "--global"], { encoding: "utf8" }).trim(), "npm/package.json");
const semver = createRequire(npm)("semver");
const rangeOptions = { includePrerelease: true, loose: true }; // Same matching options as pnpm audit.
const week = 7 * 24 * 60 * 60 * 1000;

export function overdueAdvisories(dataset, lockfile, workspace, now = Date.now()) {
  assert.equal(lockfile.lockfileVersion, "9.0");
  const versions = new Map();
  for (const [key, entry] of Object.entries(lockfile.packages)) {
    // Non-registry resolutions (including our vendored tarballs) carry their
    // actual version separately from the resolution in the package key.
    const separator = key.indexOf("@", 1);
    assert.ok(separator > 0, "unexpected pnpm package key");
    const name = entry.name ?? key.slice(0, separator);
    const version = entry.version ?? key.slice(separator + 1);
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(version);
  }
  const ignored = new Set((workspace.auditConfig?.ignoreGhsas ?? []).map(id => id.trim().toLowerCase()));
  const overdue = new Set();
  for (const [id, published, name, affected] of dataset) {
    if (!versions.has(name) || ignored.has(id.toLowerCase())) continue;
    const timestamp = Date.parse(published);
    assert.ok(Number.isFinite(timestamp), "missing GHSA publication date");
    if (now - timestamp <= week) continue;
    // GitHub separates comparator intersections with commas.
    const range = affected.replaceAll(",", " ");
    assert.ok(semver.validRange(range, rangeOptions), "unsupported GHSA version range for " + id);
    if ([...versions.get(name)].some(version => semver.satisfies(version, range, rangeOptions))) overdue.add(id);
  }
  return [...overdue].sort();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const rows = readFileSync(process.argv[2], "utf8").trim().split("\n").map(line => JSON.parse(line));
  const overdue = overdueAdvisories(rows, parse(readFileSync("pnpm-lock.yaml", "utf8")),
    parse(readFileSync("pnpm-workspace.yaml", "utf8")));
  if (overdue.length) {
    console.error("Dependency qualification requires remediation of " + overdue.join(", "));
    process.exitCode = 1;
  } else {
    console.log("No overdue high or critical advisories matched the candidate lockfile.");
  }
}
