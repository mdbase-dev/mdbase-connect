// Run with tsx and pass an archive of the baseline checkout.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as headMapping from "../src/next-mapping.ts";
import * as headModel from "../view/model.ts";
import { queryPages } from "./query-pages.mjs";

assert.ok(process.argv[2], "Pass the baseline checkout path");
const baseModule = (path) => import(pathToFileURL(resolve(process.argv[2], "services/mcp", path)));
const baseMapping = await baseModule("src/next-mapping.ts");
const baseModel = await baseModule("view/model.ts");
const args = {
  group_by: [{ field: "owner" }, { field: "rank" }],
  summaries: [{ field: "score", function: "sum", name: "score" }],
};

function groupedPages(count) {
  return queryPages(count).map(({ records, ...page }) => ({
    ...page,
    records: [],
    groups: records.map(({ values }) => ({
      values: { owner: values.owner, rank: values.rank },
      count: 1,
      summaries: { score: values.score },
    })),
  }));
}

function stages(mapping, model, pages) {
  const plan = mapping.nextQueryPlan(args);
  const map = (page) => mapping.queryOutput(plan, page);
  const hydrate = (structuredContent) => model.shownResult({ structuredContent }, args);
  const mapped = pages.map(map);
  return {
    view: () => mapped.map(hydrate),
    // Both tool result representations and the table model, before host transport and DOM work.
    pipeline: () => pages.map((page) => {
      const structuredContent = map(page);
      return { structuredContent, text: JSON.stringify(structuredContent), view: hydrate(structuredContent) };
    }),
  };
}

function measure(run, repeats) {
  const start = performance.now();
  for (let i = 0; i < repeats; i++) run();
  return (performance.now() - start) / repeats;
}

function stats(samples) {
  samples.sort((a, b) => a - b);
  return [0.5, 0.95].map((q) => samples[Math.ceil(samples.length * q) - 1].toFixed(5));
}

for (const count of [32, 1_000, 10_000]) {
  const pages = groupedPages(count);
  const base = stages(baseMapping, baseModel, pages);
  const head = stages(headMapping, headModel, pages);
  for (const stage of ["view", "pipeline"]) {
    const runs = [base[stage], head[stage]];
    const [before, after] = runs.map((run) => run());
    assert.deepStrictEqual(after, before);
    assert.equal(JSON.stringify(after), JSON.stringify(before));
    const samples = [[], []];
    const repeats = Math.ceil(20_000 / count);
    for (let pair = -5; pair < 96; pair++) {
      for (const side of pair % 2 ? [0, 1] : [1, 0]) {
        const ms = measure(runs[side], repeats);
        if (pair >= 0) samples[side].push(ms);
      }
    }
    console.log({ count, stage, repeats, base: stats(samples[0]), head: stats(samples[1]) });
  }
}
