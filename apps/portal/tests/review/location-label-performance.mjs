import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { i18n } from "@mdbase-dev/ui/i18n";
import english from "../../src/locales/en/messages.json" with { type: "json" };

const portal = fileURLToPath(new URL("../../", import.meta.url));
const [base, head] = process.argv.slice(2);
assert.ok(base && head, "Pass the base and candidate commit SHAs");
i18n.loadAndActivate({ locale: "en", messages: english.messages });

const scratch = mkdtempSync(join(portal, ".location-labels-"));
async function load(revision, name) {
  const path = join(scratch, name + ".ts");
  writeFileSync(path, execFileSync("git", ["show", revision + ":apps/portal/src/authorization-review-state.ts"], { cwd: portal }));
  return (await import(pathToFileURL(path))).disambiguatedCollectionLocations;
}

function fixtures(size, groupSize) {
  return Array.from({ length: size }, (_, i) => ({
    // One pair in sixteen shares the last eight characters.
    id: `collection-${i}-${(i % 16 === 1 ? i - 1 : i).toString(16).padStart(8, "0")}`,
    display_name: "Notes " + Math.floor(i / groupSize),
    connector_name: "Cloud copy"
  }));
}

function batch(project, rows, expected) {
  const repeats = rows.length === 32 ? 1024 : rows.length === 1000 ? 16 : 1;
  let elapsed = 0;
  for (let i = 0; i < repeats; i++) {
    const start = performance.now();
    const labels = project(rows);
    elapsed += performance.now() - start;
    assert.deepEqual([...labels], expected);
  }
  return elapsed / repeats;
}

function summary(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return { median: (sorted[middle - 1] + sorted[middle]) / 2, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

try {
  const project = [await load(base, "base"), await load(head, "candidate")];
  console.log({ base, head, node: process.version, units: "ms", warmupPairs: 4, measuredPairs: 20 });
  for (const size of [32, 1000, 10000]) {
    for (const groupSize of [1, 8, size]) {
      const rows = fixtures(size, groupSize);
      const expected = [...project[0](rows)];
      assert.equal(expected.length, size);
      const samples = [[], []];
      for (let pair = 0; pair < 24; pair++) {
        for (const side of pair % 2 === 0 ? [0, 1] : [1, 0]) {
          const ms = batch(project[side], rows, expected);
          if (pair >= 4) samples[side].push(ms);
        }
      }
      const [main, candidate] = samples.map(summary);
      console.log(JSON.stringify({ size, groupSize, main, candidate }));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
