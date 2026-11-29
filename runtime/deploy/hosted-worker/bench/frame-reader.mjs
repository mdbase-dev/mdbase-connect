// Linux, Node 24. Pass the base revision's src/app.ts as the first argument.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { allocated, arms, cpuClock, order, profiler, quantile } from "./workerd-metrics.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const body = readFileSync(resolve(root, "../../conformance/wire/client/submit-request.cbor"));

// A real client frame, delivered either as individual messages (SDK sender)
// or an arbitrarily chunked stream of consecutive length-prefixed records.
function workload(Before, After, body) {
  const record = new Uint8Array(4 + body.length);
  new DataView(record.buffer).setUint32(0, body.length);
  record.set(body, 4);
  const fixtures = new Map();
  return { fetch(request) {
    const [, arm, size, layout, iterations] = new URL(request.url).pathname.split("/");
    const n = Number(size), key = size + layout;
    if (!fixtures.has(key)) {
      const stream = new Uint8Array(n * record.length);
      for (let i = 0; i < n; i++) stream.set(record, i * record.length);
      const chunks = [];
      const width = layout === "packed" ? 65519 : record.length;
      for (let pos = 0; pos < stream.length; pos += width) chunks.push(stream.subarray(pos, pos + width));
      fixtures.set(key, chunks);
    }
    const chunks = fixtures.get(key);
    if (arm === "verify") {
      const a = new Before(), b = new After();
      let count = 0;
      for (const chunk of chunks) {
        const x = a.push(chunk), y = b.push(chunk);
        if (a.buffered !== b.buffered || x.length !== y.length) throw Error("reader state differs");
        for (let i = 0; i < x.length; i++) {
          if (x[i].length !== body.length || y[i].length !== body.length ||
              !body.every((v, j) => v === x[i][j] && v === y[i][j])) throw Error("frame differs");
        }
        count += x.length;
      }
      if (count !== n || b.buffered !== 0) throw Error("incomplete stream");
      return new Response(String(count));
    }

    const Reader = arm === "before" ? Before : After;
    let total = 0;
    for (let rep = 0; rep < Number(iterations); rep++) {
      const reader = new Reader();
      for (const chunk of chunks) {
        const frames = reader.push(chunk);
        for (const frame of frames) {
          total += frame.length;
          frame.fill(0); // appMessage wipes independent outputs after delivery
        }
      }
    }
    return new Response(String(total));
  } };
}

const compiled = await build({ stdin: { resolveDir: root, contents: `
  import { FrameReader as Before } from ${JSON.stringify(resolve(process.argv[2]))};
  import { FrameReader as After } from "./src/app.ts";
  export default (${workload})(Before, After, Uint8Array.from(${JSON.stringify([...body])}));
` }, bundle: true, format: "esm", write: false });
const name = "frame-reader-bench";
const mf = new Miniflare(convertV4MiniflareOptions({ name, modules: true,
  script: compiled.outputFiles[0].text, compatibilityDate: "2026-10-05", inspectorPort: 0 }));

let cdp;
try {
  await mf.ready;
  const cpuMs = cpuClock();
  const fixtures = [[1, "single"], [16, "single"], [10000, "packed"], [25000, "single"]];
  const results = [];
  for (const [frames, layout] of fixtures) {
    const repeats = Math.max(1, Math.ceil(10000 / frames));
    const call = async (arm, reps) => {
      const res = await mf.dispatchFetch(`http://local/${arm}/${frames}/${layout}/${reps}`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), String(arm === "verify" ? frames : reps * frames * body.length));
    };
    await call("verify", 1);
    const samples = Object.fromEntries(arms.map(a => [a, { wall: [], cpu: [], heap: [] }]));
    for (let pair = 0; pair < 36; pair++) for (const arm of order(pair)) {
      const cpu = cpuMs(), start = performance.now();
      await call(arm, repeats);
      const elapsed = performance.now() - start, used = cpuMs() - cpu;
      if (pair >= 4) {
        samples[arm].wall.push(elapsed / repeats);
        samples[arm].cpu.push(used / repeats);
      }
    }
    // Separate allocation samples. V8 excludes external ArrayBuffer storage.
    cdp = await profiler(mf, name);
    for (let pair = 0; pair < 32; pair++) for (const arm of order(pair)) {
      await cdp.command("HeapProfiler.startSampling", { samplingInterval: 4096,
        includeObjectsCollectedByMinorGC: true, includeObjectsCollectedByMajorGC: true });
      await call(arm, repeats);
      const { profile } = await cdp.command("HeapProfiler.stopSampling");
      samples[arm].heap.push(allocated(profile.head) / repeats);
    }
    cdp.close();
    cdp = undefined;
    for (const arm of arms) {
      const { wall, cpu, heap } = samples[arm];
      results.push({ frames, layout, arm, pairs: wall.length, repeats,
        wall_p50_ms: quantile(wall, .5), wall_p95_ms: quantile(wall, .95),
        cpu_p50_ms: quantile(cpu, .5), cpu_p95_ms: quantile(cpu, .95),
        heap_p50_bytes: quantile(heap, .5), heap_p95_bytes: quantile(heap, .95) });
    }
  }
  console.table(results);
} finally {
  cdp?.close();
  await mf.dispose();
}
