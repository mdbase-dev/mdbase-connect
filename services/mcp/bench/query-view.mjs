// Run with tsx. The argument is a checkout (or git archive) of the baseline.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { queryOutput, nextQueryPlan } from "../src/next-mapping.ts";
import { shownResult } from "../view/model.ts";

const baseline = process.argv[2];
assert.ok(baseline, "Pass the baseline checkout path");
const base = await import(pathToFileURL(resolve(baseline, "services/mcp/view/model.ts")));
const args = { select: ["status", "owner", "rank", "done", "tags", { name: "score", expr: "rank * 2" }] };
const plan = nextQueryPlan(args);

function sample(run, repeats) {
  const start = performance.now();
  for (let i = 0; i < repeats; i++) run();
  return (performance.now() - start) / repeats;
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map((q) => sorted[Math.ceil(sorted.length * q) - 1].toFixed(4));
}

for (const count of [32, 1_000, 10_000]) {
  const pages = [];
  for (let offset = 0; offset < count; offset += 1_000) {
    const records = Array.from({ length: Math.min(1_000, count - offset) }, (_, index) => {
      const i = offset + index;
      return {
        path: `tasks/${i}.md`, revision: `r${i}`, types: ["task"],
        frontmatter: { title: `Task ${i}`, status: i % 2 ? "ready" : "done", owner: `Team ${i % 8}`, rank: i, done: i % 2 === 0, tags: ["work"] },
        values: { status: i % 2 ? "ready" : "done", owner: `Team ${i % 8}`, rank: i, done: i % 2 === 0, tags: ["work"], score: 2 * i },
      };
    });
    pages.push({ records, totalCount: count, complete: true, hasMore: offset + records.length < count });
  }
  const mapped = pages.map((page) => ({ structuredContent: queryOutput(plan, page) }));
  const mapPages = () => pages.map((page) => queryOutput(plan, page));
  const serializeText = () => mapped.map((page) => JSON.stringify(page.structuredContent));
  const hydrate = (model) => mapped.map((page) => model(page, args));
  const before = () => hydrate(base.shownResult);
  const after = () => hydrate(shownResult);
  assert.deepEqual(after(), before());
  const repeats = Math.ceil(50_000 / count);
  const samples = [[], [], [], []];
  const runs = [mapPages, serializeText, before, after];
  for (let pair = -5; pair < 31; pair++) {
    // Alternate both orders. Keep the two view runs adjacent in each pair.
    for (const index of pair % 2 ? [0, 1, 2, 3] : [1, 0, 3, 2]) {
      const ms = sample(runs[index], repeats);
      if (pair >= 0) samples[index].push(ms);
    }
  }
  console.log({ count, repeats, map: stats(samples[0]), text: stats(samples[1]), viewBase: stats(samples[2]), viewHead: stats(samples[3]) });
}
