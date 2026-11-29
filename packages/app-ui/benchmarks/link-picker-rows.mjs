import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";

const [base, head, order = "AB"] = process.argv.slice(2);
assert(base && head && ["AB", "BA"].includes(order),
  "Usage: node --expose-gc packages/app-ui/benchmarks/link-picker-rows.mjs <baseline SHA> <candidate SHA> [AB|BA]");

assert(globalThis.gc, "Run with --expose-gc to reset the heap before each sample");

async function load(revision) {
  const source = execFileSync("git", ["show", `${revision}:packages/app-ui/src/link-picker-model.ts`],
    { encoding: "utf8" });
  const url = "data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(source)).toString("base64");
  return (await import(url)).linkPickerRows;
}

const buildRows = await Promise.all([load(base), load(head)]);
const creates = [{ id: "note", label: "New note" }, { id: "person", label: "New person" }];
const warmup = 12;
const pairs = 60;

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return [(sorted[middle - 1] + sorted[middle]) / 2, sorted[Math.ceil(sorted.length * 0.95) - 1]];
}

console.log(`Node ${process.version}, ICU ${process.versions.icu}, locale ${new Intl.Collator().resolvedOptions().locale}`);
console.log(`Baseline ${base}, candidate ${head}, starts ${order}, ${warmup} warm-up and ${pairs} measured pairs per row`);
console.log("| Options | Query | Base median µs | Head median µs | Base p95 µs | Head p95 µs |");
console.log("|---:|---|---:|---:|---:|---:|");
let allImproved = true;
for (const size of [8, 32, 1_000, 10_000]) {
  const options = Array.from({ length: size }, (_, index) => ({
    id: `notes/${index}.md`,
    title: `  Café entry ${index}  `,
    detail: "Note",
  }));
  for (const [name, query, hit] of [
    ["First hit", "  CAFE\u0301   ENTRY 0  ", true],
    ["Last hit", `CAFÉ ENTRY ${size - 1}`, true],
    ["Accent miss", `Cafe entry ${size - 1}`, false],
  ]) {
    const expected = options.map((option) => ({ kind: "option", option }));
    if (!hit) {
      expected.push(...creates.map((create) => ({ kind: "create", create, title: query })));
    }
    const elapsed = [[], []];
    for (let pair = 0; pair < warmup + pairs; pair += 1) {
      const baselineFirst = (pair % 2 === 0) === (order === "AB");
      for (const side of baselineFirst ? [0, 1] : [1, 0]) {
        // Keep garbage from the previous sample and its verification out of this sample.
        globalThis.gc();
        const start = performance.now();
        const rows = buildRows[side](query, options, creates);
        const micros = (performance.now() - start) * 1_000;
        assert.deepStrictEqual(rows, expected);
        if (pair >= warmup) elapsed[side].push(micros);
      }
    }
    const [[baseMedian, baseP95], [headMedian, headP95]] = elapsed.map(stats);
    allImproved &&= headMedian < baseMedian && headP95 < baseP95;
    const times = [baseMedian, headMedian, baseP95, headP95].map((value) => value.toFixed(2));
    console.log(`| ${size} | ${name} | ${times.join(" | ")} |`);
  }
}
assert(allImproved, "At least one median or p95 did not improve");
