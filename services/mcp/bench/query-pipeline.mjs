// Run with tsx, passing an archive of the baseline services/mcp directory.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as head from "../src/next-mapping.ts";
import { queryPages } from "./query-pages.mjs";

assert.ok(process.argv[2], "Pass the baseline checkout path");
const base = await import(pathToFileURL(resolve(process.argv[2], "services/mcp/src/next-mapping.ts")));
const args = { select: ["status", "owner", "rank", "done", "tags", { name: "score", expr: "rank * 2" }] };

function stages(mapping, pages) {
  const plan = mapping.nextQueryPlan(args);
  const mapPage = (page) => mapping.queryOutput(plan, page);
  const map = () => pages.map(mapPage);
  const mapped = map();
  const stringify = (page) => JSON.stringify(page, null, undefined);
  return { map, text: () => mapped.map(stringify), pipeline: () => pages.map((page) => stringify(mapPage(page))) };
}

function measure(run, repeats) {
  const start = performance.now();
  for (let i = 0; i < repeats; i++) run();
  return (performance.now() - start) / repeats;
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map((q) => sorted[Math.ceil(sorted.length * q) - 1].toFixed(4));
}

// Exercise optional members and their serialized order outside the timed fixture.
const [variants] = queryPages(8);
for (const [index, path] of ["root", ".md", "dir/.md", "x.md.md", "nested/note.MD", "a.md/sub", "ü/日.md", "line.md\n"].entries()) {
  const row = variants.records[index];
  row.path = path;
  if (index % 2) {
    row.effective = { title: "effective" };
    row.mtime = 0;
    row.body = "";
  } else {
    delete row.values;
  }
}
for (const input of [{}, { frontmatter_mode: "persisted" }, { frontmatter_mode: "both" }, { output: "metadata" }]) {
  const outputs = [base, head].map((mapping) => mapping.queryOutput(mapping.nextQueryPlan(input), variants));
  assert.deepEqual(outputs[1], outputs[0]);
  assert.equal(JSON.stringify(outputs[1]), JSON.stringify(outputs[0]));
}

for (const count of [32, 1_000, 10_000]) {
  const pages = queryPages(count);
  const versions = [stages(base, pages), stages(head, pages)];
  for (const stage of ["map", "text", "pipeline"]) {
    const runs = versions.map((version) => version[stage]);
    assert.deepEqual(runs[1](), runs[0]());
    const repeats = Math.ceil(40_000 / count);
    const samples = [[], []];
    for (let pair = -5; pair < 128; pair++) {
      for (const side of pair % 2 ? [0, 1] : [1, 0]) {
        const ms = measure(runs[side], repeats);
        if (pair >= 0) samples[side].push(ms);
      }
    }
    console.log({ count, stage, repeats, base: stats(samples[0]), head: stats(samples[1]) });
  }
}
