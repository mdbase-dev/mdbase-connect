// Run with the baseline and candidate compiled manifest.js paths, in that order.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [before, after] = process.argv.slice(2);
const validators = await Promise.all([before, after].map(async file =>
  (await import(pathToFileURL(resolve(file)))).validateAppManifest));

function declarations(paths, mixed) {
  const manifests = [];
  // Each contribution has a requirement path and a matching provision path.
  const edgePaths = ["/x-notes/~2", "/x-notes/", "/x-a/" + "界".repeat(340), "/x-notes/0"];
  for (let start = 0; start < paths / 2; start += 50) {
    const requirements = [];
    const provisions = [];
    for (let i = start; i < Math.min(start + 50, paths / 2); i++) {
      const id = `setting-${i}`;
      const key = ["include", "café", "a~1b", "🗂~0notes"][i % 4];
      const path = mixed && i % 8 === 0
        ? edgePaths[(i / 8) % edgePaths.length]
        : `/x-notes/views/${key}/group-${i}`;
      const value = `notes/${i}.md`;
      requirements.push({ id, path, predicate: "contains", value });
      provisions.push({ requirement: id, path, operation: "set_add", value });
    }
    manifests.push({
      manifest_version: 1, id: "dev.example.notes", name: "Notes", distribution: "portable",
      requirements: { access: "full_collection", contracts: [], configuration: requirements },
      provisions: { type_packs: [], configuration: provisions }
    });
  }
  return manifests;
}

function measure(validate, input, expected) {
  const start = performance.now();
  const output = input.map(manifest => validate(manifest));
  const ms = performance.now() - start;
  assert.deepEqual(output, expected);
  return ms;
}

for (const mixed of [false, true]) {
  for (const paths of [32, 1_000, 10_000]) {
    const input = declarations(paths, mixed);
    const expected = input.map(manifest => validators[0](manifest));
    for (const result of expected) {
      assert.equal(result.valid, !mixed);
      assert.ok(result.issues.every(issue => issue.keyword === "configurationPointer"));
    }
    const samples = [[], []];
    const warmup = paths === 32 ? 256 : 8;
    for (let pair = 0; pair < warmup + 40; pair++) {
      for (const index of pair % 2 ? [1, 0] : [0, 1]) {
        const ms = measure(validators[index], input, expected);
        if (pair >= warmup) samples[index].push(ms);
      }
    }
    const [baseline, candidate] = samples.map(times => {
      times.sort((a, b) => a - b);
      return { median: (times[19] + times[20]) / 2, p95: times[37] };
    });
    console.log(JSON.stringify({ mixed, paths, unit: "ms/batch", baseline, candidate }));
  }
}
