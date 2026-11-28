// Run from the repository root with two compiled manifest.js entry points.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [before, after, editorPath] = process.argv.slice(2);
const validators = await Promise.all([before, after].map(async (path) =>
  (await import(pathToFileURL(resolve(path)))).validateVersionedAppManifest
));
const editor = JSON.parse(readFileSync(editorPath, "utf8"));
const document = "---\nkind: mdbase.type\nname: scratch\nversion: 1\n---\n";
const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
function withRecords(count) {
  const source = "types/scratch.md";
  return {
    ...editor,
    provisions: {
      type_packs: [{
        manifest: {
          kind: "mdbase.type-pack", id: "example.scratch", version: "1.0.0",
          resources: [{ kind: "type", mode: "seed", source, target: "_types/scratch.md", digest }],
          "x-records": Array.from({ length: count }, (_, i) => ({ id: i, name: `Record ${i}` }))
        },
        resources: [{ source, document }],
        provides: []
      }]
    }
  };
}

const options = { allowLocal: true };
function time(validate, declaration, calls) {
  let valid = 0;
  const start = performance.now();
  for (let i = 0; i < calls; i++) {
    if (validate(declaration, options).valid) valid++;
  }
  const elapsed = performance.now() - start;
  assert.equal(valid, calls);
  return elapsed;
}

for (const [name, declaration, calls] of [
  ["Editor x 32", editor, 32],
  ["Editor x 10000", editor, 10_000],
  ["1 extension record x 32", withRecords(1), 32],
  ["10000 extension records x 1", withRecords(10_000), 1]
]) {
  for (const validate of validators) {
    assert.deepEqual(validate(declaration, options), { valid: true, issues: [] });
    time(validate, declaration, calls);
  }
  const samples = [[], []];
  for (let pair = 0; pair < 20; pair++) {
    for (const index of pair % 2 ? [1, 0] : [0, 1]) {
      samples[index].push(time(validators[index], declaration, calls));
    }
  }
  const stats = samples.map(values => {
    values.sort((a, b) => a - b);
    return { median: (values[9] + values[10]) / 2, p95: values[18] };
  });
  console.log(JSON.stringify({ name, unit: "ms per batch", before: stats[0], after: stats[1] }));
}
