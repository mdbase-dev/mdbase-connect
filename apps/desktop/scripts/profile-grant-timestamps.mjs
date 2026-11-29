// Run from apps/desktop with --import ../../packages/app-ui/scripts/register-macros.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { i18n } from "@mdbase-dev/ui/i18n";

const revisions = process.argv.slice(2);
assert.equal(revisions.length, 2, "Pass the baseline and candidate commits");
const dist = resolve(import.meta.dirname, "../dist");
await mkdir(dist, { recursive: true });
const directory = await mkdtemp(resolve(dist, "grant-times-"));

async function loadProjection(revision, index) {
  const read = file => execFileSync("git", ["show", revision + ":apps/desktop/src/renderer/" + file], { encoding: "utf8" });
  // Both grant rows interpolate a relativeTime call. Run that exact expression
  // with its revision's formatter, independently of React and the DOM.
  const calls = [...read("access-view.tsx").matchAll(/\b(relativeTime\([^{}\n]+?\))\}/g)];
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1], calls[1][1]);
  const path = resolve(directory, index + ".mts");
  await writeFile(path, read("view-model.ts") + "\nexport const project = entry => " + calls[0][1] + ";\n");
  return (await import(pathToFileURL(path))).project;
}

function measure(project, entries, expected) {
  let elapsed = 0;
  const repeats = Math.ceil(1000 / entries.length);
  for (let i = 0; i < repeats; i++) {
    const start = performance.now();
    const result = entries.map(project);
    elapsed += performance.now() - start;
    assert.deepEqual(result, expected);
  }
  return elapsed / repeats;
}

try {
  const variants = await Promise.all(revisions.map(loadProjection));
  const now = Date.UTC(2026, 0, 2);
  Date.now = () => now;
  for (const locale of ["en", "ja"]) {
    i18n.loadAndActivate({ locale, messages: {} });
    for (const size of [32, 1000, 10000]) {
      const offsets = [0, -499, 500, -59_500, 3_570_000, -84_600_000];
      const entries = Array.from({ length: size }, (_, i) => ({
        first_seen_ms: now + (i % 2 ? -i * 839123 : offsets[i / 2 % offsets.length])
      }));
      const expected = entries.map(variants[0]);
      const samples = [[], []];
      for (let pair = 0; pair < 48; pair++) {
        for (const side of pair % 2 ? [1, 0] : [0, 1]) {
          const elapsed = measure(variants[side], entries, expected);
          if (pair >= 8) samples[side].push(elapsed);
        }
      }
      const summary = samples.map(values => {
        const sorted = values.toSorted((a, b) => a - b);
        return { median: (sorted[19] + sorted[20]) / 2, p95: sorted[37] };
      });
      const digest = createHash("sha256").update(JSON.stringify(expected)).digest("hex");
      console.log(JSON.stringify({ revisions, locale, size, summary, digest, samples }));
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
