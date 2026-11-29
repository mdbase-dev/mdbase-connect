// Linux, Node 24. Pass the measured base revision's src/app.ts.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { arms, cpuClock, order, quantile } from "./workerd-metrics.mjs";

// Exercise the synchronous live recheck for each frame. The observer fixture
// starts after WASM/CBOR decode and the check ends before Noise encryption.
function workload(before, after, LiveAdmission) {
  const bytes = (length, seed) => Uint8Array.from({ length }, (_, i) => (i + seed) & 255);
  const raw = [1, new Map([
    [0, bytes(16, 15)], [1, bytes(16, 42)], [2, bytes(32, 1)], [3, bytes(32, 2)],
    [4, bytes(32, 3)], [5, 1], [6, 0], [7, 1], [8, [5, bytes(32, 4)]],
    [9, [5, bytes(32, 4)]], [10, bytes(16, 203)], [11, bytes(32, 6)],
    [12, bytes(32, 7)], [13, bytes(16, 42)], [14, 2],
  ])];
  const reference = before(raw);
  const config = { ...reference, roots: [{ id: reference.rootId, pk: reference.rootPk }] };
  const ctx = { collection: reference.collection, grant: reference.rootId, clientPk: bytes(32, 9) };
  const admissions = {};
  for (const [arm, decode] of Object.entries({ before, after })) {
    admissions[arm] = new LiveAdmission(config, {
      observe: () => decode(raw), wake: () => 1n, noiseMatches: () => true, authorizeApp: () => true,
    });
  }
  return { fetch(req) {
    const [, arm, size, repeat] = new URL(req.url).pathname.split("/");
    const count = Number(size);
    const verdicts = new Uint8Array(count);
    for (let pass = 0; pass < Number(repeat); pass++) {
      for (let i = 0; i < count; i++) {
        ctx.op = i % 2 ? "output" : "call";
        const allowed = admissions[arm].recheck(ctx) === "allow";
        if (!allowed) throw Error("unexpected live admission verdict");
        verdicts[i] = 1;
      }
    }
    return new Response(verdicts);
  } };
}

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({ stdin: { resolveDir: root, contents: `
  import { evidence as before } from ${JSON.stringify(resolve(process.argv[2]))};
  import { evidence as after } from "./src/app.ts";
  import { LiveAdmission } from "./src/admission/live-admission.ts";
  export default (${workload})(before, after, LiveAdmission);
` }, bundle: true, write: false, format: "esm" });
const mf = new Miniflare(convertV4MiniflareOptions({ name: "admission-bench", modules: true,
  script: bundle.outputFiles[0].text, compatibilityDate: "2026-10-05" }));
try {
  await mf.ready;
  const cpu = cpuClock();
  for (const [frames, repeats] of [[32, 128], [1000, 4], [25000, 1]]) {
    const expected = Buffer.alloc(frames, 1);
    const samples = Object.fromEntries(arms.map(arm => [arm, { wall: [], cpu: [] }]));
    for (let pair = 0; pair < 36; pair++) for (const arm of order(pair)) {
      const startCpu = cpu(), start = performance.now();
      const response = await mf.dispatchFetch(`http://bench.local/${arm}/${frames}/${repeats}`);
      const body = Buffer.from(await response.arrayBuffer());
      const wall = performance.now() - start, used = cpu() - startCpu;
      assert.equal(response.status, 200);
      assert.deepEqual(body, expected);
      if (pair >= 4) {
        samples[arm].wall.push(wall / repeats);
        samples[arm].cpu.push(used / repeats);
      }
    }
    for (const arm of arms) {
      const { wall, cpu } = samples[arm];
      console.log(JSON.stringify({ frames, arm, pairs: wall.length, repeats,
        wall50: quantile(wall, .5), wall95: quantile(wall, .95),
        cpu50: quantile(cpu, .5), cpu95: quantile(cpu, .95) }));
    }
  }
} finally { await mf.dispose(); }
