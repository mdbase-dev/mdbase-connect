// Run the synthetic Rust fixture in seven fresh on-disk Chromium profiles.
// From runtime: rcargo --pull tmp/cold-open.cbor test --release -p mdbn-bench --test catalog_reindex seven_cold_opens_at_10k -- --ignored --nocapture
// The small fixture uses seven_cold_opens_at_100 and tmp/cold-open-small.cbor.
// node packages/sdk/scripts/cold-open-bench.mjs [--small] [--verify|--profile|--paired] baseline.wasm candidate.wasm
// --paired labels the warm-up as run 0 and adds a fresh digest
// profile for each variant after each timed pair. Use it on both fixture sizes.
// COLD_OPEN_BASELINE_SDK can select the first variant's SDK checkout (with its npm dependencies installed).
// Set TMPDIR to a disk-backed directory for on-disk profiles; --verify compares
// install, replay and query digests separately from the timings. COLD_OPEN_CHROMIUM selects system Chrome.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readPackagedSqlite } from "./build-application-assets.mjs";

const { chromium } = createRequire(
  new URL("../../../../apps/editor/package.json", import.meta.url),
)("@playwright/test");
const args = process.argv.slice(2);
const small = args.includes("--small");
const verify = args.includes("--verify");
const profile = args.includes("--profile");
const paired = args.includes("--paired");
if (paired && (verify || profile)) throw Error("--paired includes its own digest runs");
const sqlite = readPackagedSqlite();
// Build the same driver against each SDK checkout when comparing host changes.
const workerSource = await readFile(new URL("cold-open-worker.mjs", import.meta.url), "utf8");
const candidateSdk = fileURLToPath(new URL("..", import.meta.url));
async function buildWorker(sdk) {
  const worker = await build({
    stdin: { contents: workerSource, resolveDir: join(sdk, "scripts"), loader: "js" },
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
  });
  return worker.outputFiles[0].contents;
}
const routes = new Map([
  ["/", ["text/html", "<!doctype html><title>cold open</title>"]],
  ["/sqlite3.js", ["text/javascript", sqlite.initializer]],
  ["/sqlite3.wasm", ["application/wasm", sqlite.wasm]],
  [
    "/fixture",
    [
      "application/cbor",
      await readFile(
        new URL(
          small
            ? "../../../target/tmp/cold-open-small.cbor"
            : "../../../target/tmp/cold-open.cbor",
          import.meta.url,
        ),
      ),
    ],
  ],
]);
const variants = await Promise.all(
  args
    .filter((arg) => !["--small", "--verify", "--profile", "--paired"].includes(arg))
    .map(async (path, i) => ({
      worker: await buildWorker(
        i === 0 && process.env.COLD_OPEN_BASELINE_SDK
          ? resolve(process.env.COLD_OPEN_BASELINE_SDK)
          : candidateSdk,
      ),
      path,
      bytes: await readFile(path),
    })),
);
if (paired && variants.length !== 2) throw Error("--paired requires a baseline and candidate");
if (!variants.length) throw Error("Pass at least one app-runtime WASM path");
const server = createServer((req, res) => {
  const asset = routes.get(req.url.split("?")[0]);
  res.writeHead(asset ? 200 : 404, {
    "content-type": asset?.[0] ?? "text/plain",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
  });
  res.end(asset?.[1]);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  let reference;
  async function measure(variant, run, checkDigests) {
    routes.set("/worker.js", ["text/javascript", variant.worker]);
    routes.set("/runtime.wasm", ["application/wasm", variant.bytes]);
    const directory = await mkdtemp(join(tmpdir(), "mdbase-cold-open-"));
    try {
      const context = await chromium.launchPersistentContext(directory, {
        headless: true,
        chromiumSandbox: true,
        executablePath: process.env.COLD_OPEN_CHROMIUM,
      });
      try {
        const page = await context.newPage();
        page.on("console", (msg) => {
          if (msg.type() === "error") console.error(msg.text());
        });
        await page.goto("http://127.0.0.1:" + server.address().port);
        const result = await page.evaluate(
          (workerUrl) =>
            new Promise((resolve, reject) => {
              const worker = new Worker(workerUrl, { type: "module" });
              const timeout = setTimeout(() => {
                worker.terminate();
                reject(Error("cold open timed out"));
              }, 180000);
              worker.onerror = (e) => {
                clearTimeout(timeout);
                reject(Error(e.message));
              };
              worker.onmessage = ({ data }) => {
                clearTimeout(timeout);
                worker.terminate();
                data.error ? reject(Error(data.error)) : resolve(data.value);
              };
            }),
          `/worker.js?records=${small ? 180 : 10080}&verify=${checkDigests}&profile=${profile}`,
        );
        if (checkDigests) {
          for (const key of ["install", "replay", "query"]) {
            assert.match(result.digests[key], /^[0-9a-f]{64}$/);
          }
          reference ??= result.digests;
          assert.deepEqual(result.digests, reference);
        }
        console.log(
          JSON.stringify({ run, variant: variant.path, ...result }),
        );
      } finally {
        await context.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  for (let run = paired ? 0 : 1; run <= (verify || profile ? 1 : 7); run++) {
    const order = run % 2 ? variants : [...variants].reverse();
    for (const variant of order) await measure(variant, run, verify);
    if (paired) {
      for (const variant of order) await measure(variant, run, true);
    }
  }
} finally {
  server.close();
}
