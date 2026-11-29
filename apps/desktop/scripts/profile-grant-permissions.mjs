// Run from apps/desktop with the same macro compiler as the presentation unit tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { i18n } from "@mdbase-dev/ui/i18n";

const [base, head] = process.argv.slice(2);
assert.ok(base && head, "Pass the baseline and candidate git revisions.");
const dist = resolve(import.meta.dirname, "../dist");
await mkdir(dist, { recursive: true });
const directory = await mkdtemp(resolve(dist, "grant-profile-"));
async function loadRevision(revision, name) {
  const path = resolve(directory, name + ".mts");
  const source = execFileSync("git", ["show", revision + ":apps/desktop/src/renderer/daemon-view.mts"]);
  await writeFile(path, source);
  return import(pathToFileURL(path));
}

const scopes = [
  ["read"], ["read", "write"], [], ["files"], ["future_action", "read", "future_action"],
  ["read", "write", "delete", "schema", "views", "files", "timers"]
];

function measure(createFormatter, grants, expected) {
  const repetitions = Math.ceil(2000 / grants.length);
  let elapsed = 0;
  for (let i = 0; i < repetitions; i++) {
    const start = performance.now();
    const labels = grants.map(createFormatter());
    elapsed += performance.now() - start;
    assert.deepEqual(labels, expected);
  }
  return elapsed / repetitions;
}

try {
  const baseline = await loadRevision(base, "baseline");
  const candidate = await loadRevision(head, "candidate");
  for (const locale of ["en", "ja"]) {
    const catalogue = JSON.parse(await readFile(new URL(`../src/locales/${locale}/messages.json`, import.meta.url)));
    i18n.loadAndActivate({ locale, messages: catalogue.messages });
    for (const size of [32, 1000, 10000]) {
      const grants = Array.from({ length: size }, (_, i) => scopes[i % scopes.length]);
      const expected = grants.map(baseline.capabilityPhrase);
      const samples = [[], []];
      const variants = [() => baseline.capabilityPhrase, candidate.createCapabilityFormatter];
      for (let pair = 0; pair < 48; pair++) {
        for (const side of pair % 2 ? [1, 0] : [0, 1]) {
          const elapsed = measure(variants[side], grants, expected);
          if (pair >= 8) samples[side].push(elapsed);
        }
      }
      const summary = samples.map(group => {
        const sorted = group.toSorted((a, b) => a - b);
        return { median: (sorted[19] + sorted[20]) / 2, p95: sorted[37] };
      });
      console.log(JSON.stringify({ locale, size, base, head, summary, samples }));
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
