// node --experimental-transform-types --expose-gc services/mcp/bench/query-plan.mjs BASE HEAD
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [base, head] = process.argv.slice(2);
assert.ok(base && head && global.gc, "Pass both revisions and run Node with --expose-gc");
const temp = mkdtempSync(join(tmpdir(), "mcp-query-plan-"));
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./errors.js" && context.parentURL?.startsWith(pathToFileURL(temp).href + "/")) {
      return nextResolve("./errors.ts", context);
    }
    return nextResolve(specifier, context);
  }
});

function planner(revision, side) {
  const directory = mkdtempSync(join(temp, side + "-"));
  for (const file of ["next-mapping.ts", "errors.ts"]) {
    writeFileSync(join(directory, file), execFileSync("git", ["show", `${revision}:services/mcp/src/${file}`]));
  }
  return import(pathToFileURL(join(directory, "next-mapping.ts"))).then(module => module.nextQueryPlan);
}

function fixture(size) {
  return Array.from({ length: size }, (_, i) => {
    const where = `title.contains("résumé 文書 ${i}")`;
    switch (i % 4) {
      case 0: return { types: ["note"], where, select: ["title"], limit: 32 };
      case 1: return { output: "metadata", where, select: ["file.name"], cursor: `c:${i}`, timezone: "Australia/Melbourne" };
      case 2: return { frontmatter_mode: "both", where, include_body: true, order_by: [{ field: "title", direction: "asc" }] };
      default: return { contract: { id: "dev.tasks/task", version: "1.0.0", type: "task" }, where, limit: 256 };
    }
  });
}

function sample(plan, inputs, repeat) {
  const values = new Array(inputs.length * repeat);
  let index = 0;
  const start = performance.now();
  for (let i = 0; i < repeat; i++) {
    for (const input of inputs) values[index++] = plan(input);
  }
  return { ms: (performance.now() - start) / repeat, values };
}

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return [0.5, 0.95].map(q => Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(6)));
}

try {
  const planners = [await planner(base, "base"), await planner(head, "head")];
  for (const size of [32, 128, 1_000, 10_000]) {
    const input = fixture(size);
    const repeat = Math.ceil(4_096 / size);
    // Both runs alternate order, with opposite orders for their first pair.
    for (const first of [0, 1]) {
      global.gc();
      const samples = [[], []];
      for (let pair = -10; pair < 50; pair++) {
        const order = (pair & 1) ^ first;
        const runs = [];
        for (const side of [order, order ^ 1]) {
          runs[side] = sample(planners[side], input, repeat);
          if (pair >= 0) samples[side].push(runs[side].ms);
        }
        assert.deepStrictEqual(runs[1].values, runs[0].values);
        for (let i = 0; i < runs[0].values.length; i++) {
          assert.ok(Buffer.from(JSON.stringify(runs[1].values[i])).equals(Buffer.from(JSON.stringify(runs[0].values[i]))));
        }
      }
      console.log(JSON.stringify({ size, starts: first ? "head" : "base", base: stats(samples[0]), head: stats(samples[1]) }));
    }
  }
} finally {
  hooks.deregister();
  rmSync(temp, { recursive: true, force: true });
}
