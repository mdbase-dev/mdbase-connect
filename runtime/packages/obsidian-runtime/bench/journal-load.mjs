// node --expose-gc runtime/packages/obsidian-runtime/bench/journal-load.mjs <base> <head>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// Load the real journal and its relative dependencies from the selected Git tree.
function moduleURL(ref, path) {
  const source = execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" });
  const js = stripTypeScriptTypes(source, { mode: "transform" }).replace(
    /from "(\.\.?\/[^"]+)\.js"/g,
    (_, dependency) => `from "${moduleURL(ref, posix.join(posix.dirname(path), dependency + ".ts"))}"`,
  );
  return "data:text/javascript;base64," + Buffer.from(js).toString("base64");
}

function fixture(size, divergent) {
  const encoder = new TextEncoder();
  const entries = Array.from({ length: size }, (_, i) => ({
    space: i % 3, key: encoder.encode(`projects/研究/notes/café-${i}.md`),
    value: i % 7 ? Uint8Array.of(i & 255) : null, version: i + 1,
  }));
  const second = structuredClone(entries).reverse();
  if (divergent) second.splice(0, Math.ceil(size / 4));
  return [entries, second].map(rows => ({ state: "ok", entries: rows, floor: 0, damaged: 0 }));
}

async function measure(ref) {
  const dir = "runtime/packages/obsidian-runtime/src/journal/";
  const { DualJournal } = await import(moduleURL(ref, dir + "dual.ts"));
  const { encodeBatch } = await import(moduleURL(ref, dir + "types.ts"));
  parentPort.on("message", async ({ size, divergent }) => {
    const loads = fixture(size, divergent);
    const runs = Array.from({ length: Math.ceil(2048 / size) }, () => {
      const writes = [];
      const journal = new DualJournal(loads.map((load, i) => ({
        name: String(i), load: async () => load,
        compact: async (rows, floor) => { writes.push({ i, rows, floor }); },
      })));
      return { journal, writes };
    });
    global.gc();
    const start = performance.now();
    for (const run of runs) run.rows = await run.journal.load();
    const elapsed = (performance.now() - start) / runs.length;
    let digest;
    for (const run of runs) {
      const hash = createHash("sha256").update(encodeBatch(run.rows)).update(JSON.stringify(run.journal.lastReport));
      for (const write of run.writes) hash.update(JSON.stringify([write.i, write.floor])).update(encodeBatch(write.rows));
      const actual = hash.digest("hex");
      digest ??= actual;
      assert.equal(actual, digest);
    }
    parentPort.postMessage({ elapsed, digest });
  });
}

function stats(values) {
  values.sort((a, b) => a - b);
  const mid = values.length / 2;
  return { median: (values[mid - 1] + values[mid]) / 2, p95: values[Math.ceil(values.length * 0.95) - 1] };
}

async function compare(base, head) {
  assert.ok(base && head && global.gc, "use --expose-gc and provide two Git revisions");
  const workers = [base, head].map(ref => new Worker(new URL(import.meta.url), { workerData: ref }));
  try {
    for (const divergent of [false, true]) {
      for (const size of [32, 1000, 10000]) {
        const samples = [[], []];
        let expected;
        for (let pair = 0; pair < 46; pair++) {
          for (const index of pair % 2 ? [1, 0] : [0, 1]) {
            const reply = once(workers[index], "message");
            workers[index].postMessage({ size, divergent });
            const [{ elapsed, digest }] = await reply;
            expected ??= digest;
            assert.equal(digest, expected);
            if (pair >= 6) samples[index].push(elapsed);
          }
        }
        console.log(JSON.stringify({ divergent, size, base: stats(samples[0]), head: stats(samples[1]), digest: expected }));
      }
    }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

if (isMainThread) await compare(...process.argv.slice(2));
else await measure(workerData);
