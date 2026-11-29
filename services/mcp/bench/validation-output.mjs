// pnpm --dir services/mcp exec node --expose-gc --import tsx bench/validation-output.mjs BASE_CHECKOUT
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validationOutput } from "../src/next-mapping.ts";

assert.ok(process.argv[2] && global.gc, "Pass the baseline checkout and run Node with --expose-gc");
const baseModule = pathToFileURL(resolve(process.argv[2], "services/mcp/src/next-mapping.ts"));
const baseline = (await import(baseModule)).validationOutput;

function fixture(size, density) {
  return Array.from({ length: size }, (_, i) => {
    const issues = [];
    if (density === "dense" || (density === "sparse" && i % 16 === 0)) {
      issues.push({ code: "deprecated", severity: "warning", message: 'Champ «état»\n"旧"', tier: "single_record" });
    }
    if (density === "dense") {
      issues.push({ code: "missing", severity: "error", message: "Titre requis 📚", location: "titre", typeName: "本", tier: "single_record" });
    }
    return { id: String(i), revision: "r1", path: `文書/${i}.md`, issues };
  });
}

function sample(format, records, repeats) {
  const values = [];
  const texts = [];
  let mapping = 0;
  let total = 0;
  for (let i = 0; i < repeats; i++) {
    const start = performance.now();
    const value = format(records);
    const mapped = performance.now();
    const text = JSON.stringify(value, null, 2);
    const end = performance.now();
    mapping += mapped - start;
    total += end - start;
    values.push(value);
    texts.push(text);
  }
  return { mapping: mapping / repeats, total: total / repeats, values, texts };
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map(q => Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(6)));
}

for (const size of [32, 1_000, 10_000]) {
  for (const density of ["clean", "sparse", "dense"]) {
    const records = fixture(size, density);
    const repeats = Math.ceil(4_096 / size);
    const samples = { base: [], head: [] };
    for (let pair = -10; pair < 40; pair++) {
      const runs = {};
      for (const side of pair % 2 ? ["base", "head"] : ["head", "base"]) {
        global.gc();
        const run = sample(side === "base" ? baseline : validationOutput, records, repeats);
        runs[side] = run;
        if (pair >= 0) samples[side].push({ mapping: run.mapping, total: run.total });
      }
      assert.deepStrictEqual(runs.head.values, runs.base.values);
      for (let i = 0; i < repeats; i++) {
        assert.ok(Buffer.from(runs.head.texts[i]).equals(Buffer.from(runs.base.texts[i])), "UTF-8 tool text differs");
      }
    }
    for (const metric of ["mapping", "total"]) {
      console.log(JSON.stringify({ size, density, metric,
        base: stats(samples.base.map(run => run[metric])), head: stats(samples.head.map(run => run[metric])) }));
    }
  }
}
