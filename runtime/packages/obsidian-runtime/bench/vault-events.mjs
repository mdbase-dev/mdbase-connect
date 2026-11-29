// From the repository root, with Node >=22.13:
// node --expose-gc runtime/packages/obsidian-runtime/bench/vault-events.mjs <base-sha> <head-sha>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { once } from "node:events";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

async function load(ref) {
  const path = "runtime/packages/obsidian-runtime/src/vault/events.ts";
  const ts = execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" });
  const js = stripTypeScriptTypes(ts, { mode: "transform" });
  return (await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"))).VaultEvents;
}

function fixture(workload, size) {
  const ops = [];
  for (let i = 0; i < size; i++) {
    const deleting = workload === "moves" && i >= size / 2;
    const prefix = deleting ? "old" : "new";
    const file = { path: `${prefix}/${i}.md`, stat: { size: i % 13 } };
    ops.push({ event: deleting ? "delete" : "create", file,
      at: workload === "rolling" ? i * 10 : Math.floor(i / 16) });
  }
  return ops;
}

function prepare(Events) {
  const handlers = {};
  const output = [];
  let now = 0;
  const vault = { on(name, cb) { handlers[name] = cb; } };
  const events = new Events({ vault }, path => path, event => output.push(event), () => now);
  events.start();
  return {
    dispatch(ops) {
      for (const op of ops) {
        now = op.at;
        handlers[op.event](op.file);
      }
    },
    digest(ops) {
      const changes = ops.map(({ file }) => events.lastChange(file.path));
      const json = JSON.stringify([output, changes], (_, value) =>
        typeof value === "bigint" ? value.toString() : value);
      return createHash("sha256").update(json).digest("hex");
    },
  };
}

// Each revision gets the same monomorphic dispatch call sites and its own heap.
async function measure(ref) {
  const Events = await load(ref);
  parentPort.on("message", ({ workload, size }) => {
    const ops = fixture(workload, size);
    const runs = Array.from({ length: size === 32 ? 256 : 1 }, () => prepare(Events));
    global.gc();
    const start = performance.now();
    for (const run of runs) run.dispatch(ops);
    const elapsed = (performance.now() - start) / runs.length;
    const digest = runs[0].digest(ops);
    for (let i = 1; i < runs.length; i++) assert.equal(runs[i].digest(ops), digest);
    parentPort.postMessage({ elapsed, digest });
  });
}

function stats(samples) {
  samples.sort((a, b) => a - b);
  const mid = samples.length / 2;
  return { median: (samples[mid - 1] + samples[mid]) / 2,
    p95: samples[Math.ceil(samples.length * 0.95) - 1] };
}

async function compare(base, head) {
  assert.ok(base && head, "provide the base and candidate revisions");
  const workers = [base, head].map(ref => new Worker(new URL(import.meta.url), { workerData: ref }));
  try {
    for (const workload of ["creates", "moves", "rolling"]) {
      for (const size of [32, 1_000, 10_000]) {
        const timings = [[], []];
        let expected;
        for (let pair = 0; pair < 30; pair++) {
          for (const index of pair % 2 ? [1, 0] : [0, 1]) {
            const worker = workers[index];
            const response = once(worker, "message");
            worker.postMessage({ workload, size });
            const [{ digest, elapsed }] = await response;
            expected ??= digest;
            assert.equal(digest, expected);
            if (pair >= 6) timings[index].push(elapsed);
          }
        }
        console.log(JSON.stringify({ workload, size, base: stats(timings[0]),
          head: stats(timings[1]), digest: expected }));
      }
    }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

assert.ok(global.gc, "use node --expose-gc");
if (isMainThread) await compare(...process.argv.slice(2));
else await measure(workerData);
