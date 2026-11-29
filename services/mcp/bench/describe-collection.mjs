// pnpm --dir services/mcp exec node --expose-gc --import tsx bench/describe-collection.mjs BASE_CHECKOUT
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectionDescription } from "../src/next-mapping.ts";

assert.ok(process.argv[2], "Pass a checkout or archive of the measured baseline");
const baseModule = pathToFileURL(resolve(process.argv[2], "services/mcp/src/next-mapping.ts"));
const base = (await import(baseModule)).collectionDescription;
const context = { collectionId: "books", displayName: "Répertoire 📚", operations: ["describe"], changeCursor: "c1" };

function fixture(count, contractCount) {
  const contracts = Array.from({ length: contractCount }, (_, i) => ({
    id: `library/作品${i >> 1}`, version: i % 2 ? "2.0.0" : "1.0.0", digest: `digest-${i}`,
    contractType: "data", schemas: { record_schema: { title: "string" } },
  }));
  const types = Array.from({ length: count }, (_, i) => {
    const contract = contractCount ? contracts[i % contractCount] : undefined;
    return {
      name: `本-${i}`, path: `_types/本-${i}.md`, version: i + 1, revision: `revision-${i}`,
      definition: { title: `Tome ${i}` }, schema: { title: "string" },
      implements: contract ? [{ contract: contract.id, version: contract.version, fields: { title: "titre" }, digest: `impl-${i}` }] : [],
    };
  });
  return { specVersion: "0.2", types, contracts, settings: { locale: "fr" } };
}

function sample(map, input) {
  const start = performance.now();
  const value = map(context, input);
  const mapped = performance.now();
  const text = JSON.stringify(value, null, 2);
  return { value, text, map: mapped - start, total: performance.now() - start };
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map(q => +sorted[Math.ceil(q * sorted.length) - 1].toFixed(6));
}

for (const count of [32, 1_000, 10_000]) {
  for (const contractCount of [0, 1, Math.min(32, count / 8)]) {
    const input = fixture(count, contractCount);
    const repeats = Math.ceil(2_000 / count);
    const samples = { base: { map: [], total: [] }, head: { map: [], total: [] } };
    for (let pair = -8; pair < 40; pair++) {
      const runs = {};
      for (const side of pair % 2 ? ["base", "head"] : ["head", "base"]) {
        // Keep validation allocations from the previous pair out of either side's timed window.
        global.gc();
        runs[side] = Array.from({ length: repeats }, () => sample(side === "base" ? base : collectionDescription, input));
        if (pair >= 0) for (const metric of ["map", "total"]) {
          samples[side][metric].push(runs[side].reduce((sum, run) => sum + run[metric], 0) / repeats);
        }
      }
      for (let j = 0; j < repeats; j++) {
        assert.deepStrictEqual(runs.head[j].value, runs.base[j].value);
        assert.ok(Buffer.from(runs.head[j].text).equals(Buffer.from(runs.base[j].text)), "different UTF-8 tool text");
      }
    }
    for (const metric of ["map", "total"]) {
      console.log(JSON.stringify({ count, contractCount, metric, base: stats(samples.base[metric]), head: stats(samples.head[metric]) }));
    }
  }
}
