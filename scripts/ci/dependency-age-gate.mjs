import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const npm = join(execFileSync("npm", ["root", "--global"], { encoding: "utf8" }).trim(), "npm/package.json");
const semver = createRequire(npm)("semver");
const rangeOptions = { includePrerelease: true, loose: true }; // Same matching options as pnpm audit.
const day = 24 * 60 * 60 * 1000;

export function prepareSnapshot(rows, now = Date.now(), warn = console.warn) {
  const advisories = [];
  for (const [id, published, name, affected] of rows) {
    // GitHub separates comparator intersections with commas.
    const range = typeof affected === "string" && affected.trim() &&
      semver.validRange(affected.replaceAll(",", " "), rangeOptions);
    const timestamp = Date.parse(published);
    if (range && Number.isFinite(timestamp)) advisories.push([id, timestamp, name, range]);
  }
  const dropped = rows.length - advisories.length;
  if (dropped) warn(`::warning::Dropped ${dropped} npm advisory rows with invalid ranges or publication dates.`);
  assert.ok(advisories.length, "Public advisory refresh produced no usable rows");
  return { refreshedAt: now, advisories };
}

function overdueAdvisories(advisories, { lockfile, workspace }, now) {
  assert.equal(lockfile.lockfileVersion, "9.0");
  const versions = new Map();
  for (const [key, entry] of Object.entries(lockfile.packages)) {
    // Vendored tarballs carry the actual version separately from the resolution key.
    const separator = key.indexOf("@", 1);
    assert.ok(separator > 0, "unexpected pnpm package key");
    const name = entry.name ?? key.slice(0, separator);
    const version = entry.version ?? key.slice(separator + 1);
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(version);
  }
  const ignored = new Set((workspace.auditConfig?.ignoreGhsas ?? []).map(id => id.trim().toLowerCase()));
  const overdue = new Set();
  for (const [id, published, name, range] of advisories) {
    if (now - published <= 7 * day || ignored.has(id.toLowerCase())) continue;
    if (versions.get(name)?.values().some(version => semver.satisfies(version, range, rangeOptions))) {
      overdue.add(`${name} ${id}`);
    }
  }
  return overdue;
}

export function introducedAdvisories(snapshot, base, candidate, now = Date.now(), warn = console.warn) {
  if (now - snapshot.refreshedAt > 3 * day) {
    warn("::warning::The dependency advisory snapshot is over three days old. Check the Dependency audit refresh.");
  }
  const before = overdueAdvisories(snapshot.advisories, base, now);
  const after = overdueAdvisories(snapshot.advisories, candidate, now);
  return [...after.difference(before)].sort();
}

function check(snapshot, baseSha) {
  assert.match(baseSha, /^[0-9a-f]{40}$/);
  const { parse } = createRequire(new URL("../../packages/protocol/package.json", import.meta.url))("yaml");
  const inputs = read => ({ lockfile: parse(read("pnpm-lock.yaml")), workspace: parse(read("pnpm-workspace.yaml")) });
  const base = inputs(path => execFileSync("git", ["show", baseSha + ":" + path], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  const candidate = inputs(path => readFileSync(path, "utf8"));
  const introduced = introducedAdvisories(snapshot, base, candidate);
  if (introduced.length) {
    console.error("The candidate introduces overdue advisories: " + introduced.join(", "));
    process.exitCode = 1;
  } else {
    console.log("The candidate introduces no overdue high or critical advisories.");
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [mode, file, target] = process.argv.slice(2);
  const text = readFileSync(file, "utf8");
  if (mode === "prepare") {
    const rows = text.trim().split("\n").map(line => JSON.parse(line));
    writeFileSync(target, JSON.stringify(prepareSnapshot(rows)));
  } else {
    assert.equal(mode, "check");
    check(JSON.parse(text), target);
  }
}
