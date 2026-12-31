import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  localUpdateServer,
  parseRange
} = require("../dist/main/electron-update-backend.js");

function manifest() {
  return {
    version: "0.1.0-beta.9",
    notes: "Verified release.",
    published_at: "2026-07-28T00:00:00.000Z"
  };
}

test("loopback update feed serves only the verified archive and supports ranges", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-feed-"));
  const archive = join(directory, "update.zip");
  await writeFile(archive, Buffer.from("0123456789"));
  const server = await localUpdateServer(archive, manifest());
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.equal(typeof address, "object");
  const origin = `http://127.0.0.1:${address.port}`;

  const feed = await fetch(`${origin}/feed`);
  assert.equal(feed.status, 200);
  const payload = await feed.json();
  assert.equal(payload.name, "0.1.0-beta.9");
  assert.equal(payload.url, `${origin}/artifact`);

  const partial = await fetch(`${origin}/artifact`, {
    headers: { range: "bytes=2-5" }
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await partial.text(), "2345");

  const missing = await fetch(`${origin}/anything-else`);
  assert.equal(missing.status, 404);
});

test("loopback feed rejects invalid methods and ranges", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-feed-"));
  const archive = join(directory, "update.zip");
  await writeFile(archive, Buffer.from("0123456789"));
  const server = await localUpdateServer(archive, manifest());
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;

  const post = await fetch(`${origin}/artifact`, { method: "POST" });
  assert.equal(post.status, 405);
  const invalid = await fetch(`${origin}/artifact`, {
    headers: { range: "bytes=9-100" }
  });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */10");
  assert.throws(() => parseRange("bytes=-2", 10), /Invalid update range/);
  assert.throws(() => parseRange("bytes=2-1", 10), /Invalid update range/);
});

test("audience reports retry failures, deduplicate checks and rotate tokens daily", async (context) => {
  const { ElectronUpdateBackend } = require("../dist/main/electron-update-backend.js");
  const backend = new ElectronUpdateBackend({ currentVersion: "1.0.0", platform: "darwin", arch: "arm64", packaged: true });
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T15:00Z") });
  const bodies = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    bodies.push([url, init.body, init.credentials, init.redirect]);
    if (bodies.length === 1) throw new Error("offline");
    return new Response(null, { status: 204 });
  });
  for (const enabled of [false, false, false, true]) backend.reportAudience("local-only", enabled);
  await backend.reporting;
  context.mock.timers.tick(86_400_000);
  backend.reportAudience("local-only", true);
  await backend.reporting;
  assert.equal(bodies.length, 4);
  for (const [url, body, credentials, redirect] of bodies) {
    assert.equal(url, "https://usage-ingest.mdbase.dev/v1/desktop-audience");
    assert.match(body, /^2026-12-3[01] [a-f0-9]{64} [01]$/);
    assert.equal(credentials, "omit");
    assert.equal(redirect, "error");
  }
  assert.equal(bodies[0][1], bodies[1][1]);
  assert.equal(bodies[2][1], bodies[1][1].slice(0, -1) + "1");
  assert.notEqual(bodies[2][1].split(" ")[1], bodies[3][1].split(" ")[1]);
});
