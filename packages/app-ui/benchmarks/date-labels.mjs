import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";

// Run from the repository root. The model's only dependencies are JS built-ins.
const [base, head] = process.argv.slice(2);
assert(base && head, "Usage: node packages/app-ui/benchmarks/date-labels.mjs <baseline SHA> <candidate SHA>");
async function load(revision) {
  const path = "packages/app-ui/src/date-picker-model.ts";
  const source = execFileSync("git", ["show", `${revision}:${path}`], { encoding: "utf8" });
  const url = "data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(source)).toString("base64");
  return (await import(url)).formatDay;
}
const format = await Promise.all([load(base), load(head)]);
const now = new Date(2026, 5, 15, 12);
const warmup = 8;
const pairs = 40;

function sample(formatDay, dates, options) {
  const start = performance.now();
  const labels = dates.map((value, index) => formatDay(value, options(index)));
  return { ms: performance.now() - start, labels };
}

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return [(sorted[middle - 1] + sorted[middle]) / 2, sorted[Math.ceil(samples.length * 0.95) - 1]];
}

console.log(`Node ${process.version}, ICU ${process.versions.icu}, TZ ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
console.log("| Labels | Workload | Base median ms | Head median ms | Base p95 ms | Head p95 ms |");
console.log("|---:|---|---:|---:|---:|---:|");
const full = { now, locale: "en-GB" };
const short = { now, short: true, locale: "en-GB" };
const arabic = { ...short, locale: "ar-EG" };
const japanese = { ...short, locale: "ja-JP-u-ca-japanese" };
for (const size of [32, 1000, 10_000]) {
  const dates = Array.from({ length: size }, (_, i) =>
    new Date(Date.UTC(2026, 0, 1 + (i * 13) % 730)).toISOString().slice(0, 10));
  const mixed = dates.map((value, i) => i % 13 === 0 ? "" : i % 17 === 0 ? "明日" : value);
  for (const [name, input, options] of [
    ["Full year", dates, () => full],
    ["Short, mixed years", dates, () => short],
    ["Locale switch and blanks", mixed, (i) => i < size / 2 ? arabic : japanese],
  ]) {
    const elapsed = [[], []];
    for (let pair = 0; pair < warmup + pairs; pair++) {
      const result = [];
      for (const side of pair % 2 === 0 ? [0, 1] : [1, 0]) {
        result[side] = sample(format[side], input, options);
        if (pair >= warmup) elapsed[side].push(result[side].ms);
      }
      assert.deepStrictEqual(result[0].labels, result[1].labels);
    }
    const [a, b] = elapsed.map(stats);
    const times = [a[0], b[0], a[1], b[1]].map((value) => value.toFixed(3));
    console.log(`| ${size} | ${name} | ${times.join(" | ")} |`);
  }
}
