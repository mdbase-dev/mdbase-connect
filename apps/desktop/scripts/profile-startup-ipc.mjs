// Linux: xvfb-run -a node apps/desktop/scripts/profile-startup-ipc.mjs <baseline-dist> <candidate-dist>
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";

if (process.platform !== "linux" || process.argv.length !== 4) {
  throw new Error("Expected two Desktop dist directories on Linux.");
}
const require = createRequire(import.meta.url);
const variants = process.argv.slice(2).map((path, index) => {
  const dir = resolve(path);
  return {
    name: index === 0 ? "baseline" : "candidate",
    entry: join(dir, "main/entry.js"),
    preload: join(dir, "main/preload.js"),
    ...require(join(dir, "main/daemon-client.js")),
    samples: []
  };
});
const { encodeFrame, FrameDecoder } = variants[0];
const root = await mkdtemp(join(tmpdir(), "mdbase-desktop-profile-"));
const endpoint = join(root, "control.sock");
const cli = join(root, "mdbase");
const status = {
  readiness: { control_protocol: 1, ready: true },
  account: { signed_in: false, online: false },
  collections: []
};
const responses = [
  [{ collection_name: "Notes" }],
  Array.from({ length: 100 }, (_, index) => ({ collection_name: `Notes ${index} ${"a".repeat(7_800)}` }))
];
let activity = responses[0];
const sockets = new Set();
const server = createServer((socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => undefined);
  const decoder = new FrameDecoder();
  socket.on("data", (chunk) => {
    for (const { id, method } of decoder.push(chunk)) {
      const result = ["status", "status.subscribe", "ping"].includes(method) ? status
        : method === "activity.list" ? activity : [];
      socket.write(encodeFrame({ v: 1, id, result }));
    }
  });
});

function measureDecode(variant, frame, chunkBytes) {
  const chunks = [];
  for (let offset = 0; offset < frame.length; offset += chunkBytes) {
    chunks.push(frame.subarray(offset, offset + chunkBytes));
  }
  const started = performance.now();
  const decoder = new variant.FrameDecoder();
  for (let repeat = 0; repeat < 32; repeat++) {
    for (const chunk of chunks) decoder.push(chunk);
  }
  return (performance.now() - started) / 32;
}

async function measure(variant, index) {
  const profile = join(root, String(index), variant.name);
  const state = join(profile, "state");
  await mkdir(state, { recursive: true });
  await writeFile(join(profile, "main.cjs"), `
    const started = performance.now();
    require(process.env.DESKTOP_PROFILE_ENTRY);
    globalThis.desktopEntryMs = performance.now() - started;
  `);
  const started = performance.now();
  const app = await electron.launch({
    chromiumSandbox: true,
    args: [join(profile, "main.cjs"), "--ozone-platform=x11", `--user-data-dir=${profile}`],
    env: {
      ...process.env,
      MDBN_DAEMON_BIN: cli,
      MDBASE_DESKTOP_STATE_DIR: state,
      MDBASE_CONNECT_USER_DATA_DIR: profile,
      DESKTOP_PROFILE_ENTRY: variant.entry,
      DESKTOP_PROFILE_SOCKET: endpoint
    }
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Sign in with your browser" }).waitFor();
    const startupMs = performance.now() - started;
    const main = await app.evaluate(() => ({
      entryMs: globalThis.desktopEntryMs,
      heapMiB: process.memoryUsage().heapUsed / 2 ** 20
    }));
    const result = { startupMs, ...main };
    for (const [index, rows] of responses.entries()) {
      activity = rows;
      const suffix = index === 0 ? "Small" : "Large";
      result[`ipc${suffix}Ms`] = await page.evaluate(async (count) => {
        const started = performance.now();
        for (let repeat = 0; repeat < 16; repeat++) {
          if ((await window.mdbaseConnect.listActivity()).length !== count) throw new Error("Wrong IPC response");
        }
        return (performance.now() - started) / 16;
      }, rows.length);
      const frame = encodeFrame({ v: 1, id: 1, result: rows });
      result[`decode${suffix}Ms`] = measureDecode(variant, frame, 16 * 1024);
    }
    return result;
  } finally {
    await app.close();
  }
}

try {
  await writeFile(cli, `#!/bin/sh
case "$*" in
  --version) echo 'mdbase 0.0.0';;
  *' paths') printf '{"target":"isolated_profile","state_dir":"%s","control":{"kind":"unix","path":"%s"}}\\n' "$MDBASE_DESKTOP_STATE_DIR" "$DESKTOP_PROFILE_SOCKET";;
  *' device pending') echo '[]';;
  *) exit 1;;
esac
`, { mode: 0o700 });
  await new Promise((done, fail) => { server.once("error", fail); server.listen(endpoint, done); });
  for (let run = 0; run < 16; run++) {
    for (const variant of run % 2 === 0 ? variants : variants.toReversed()) {
      const sample = await measure(variant, run);
      if (run >= 4) variant.samples.push(sample);
    }
  }
  for (const { name, entry, preload, samples } of variants) {
    assert.equal(samples.length, 12);
    const summary = {};
    for (const key of Object.keys(samples[0])) {
      const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
      summary[key] = { median: (values[5] + values[6]) / 2, p95: values[11] };
    }
    console.log(JSON.stringify({ name, entryBytes: (await readFile(entry)).length,
      preloadBytes: (await readFile(preload)).length, samples, summary }));
  }
} finally {
  for (const socket of sockets) socket.destroy();
  if (server.listening) await new Promise((done) => server.close(done));
  await rm(root, { recursive: true, force: true });
}
