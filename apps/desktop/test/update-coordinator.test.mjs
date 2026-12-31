import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { UpdateCoordinator } = require("../dist/main/update-coordinator.js");
const { findLatestRelease } = require("../dist/main/release-source.js");
const { downloadBytes } = require("../dist/main/update-download.js");
const { parseUpdateManifest } = require("../dist/main/update-policy.js");
const { UpdateStateStore } = require("../dist/main/update-state.js");

function signedManifest(target = automaticTarget()) {
  return parseUpdateManifest({
    schema_version: 1,
    version: "0.1.0-beta.9",
    tag: "v0.1.0-beta.9",
    channel: "beta",
    published_at: "2026-07-28T00:00:00.000Z",
    release_url: "https://github.com/mdbase-dev/mdbase-connect/releases/tag/v0.1.0-beta.9",
    notes: "Update notes.",
    rollout: { percentage: 100, seed: "v0.1.0-beta.9" },
    blocked_versions: [],
    targets: { "darwin-arm64": target }
  });
}

function automaticTarget() {
  return {
    mode: "automatic",
    action_url: "https://example.com/release",
    artifacts: [
      {
        name: "update.zip",
        url: "https://example.com/update.zip",
        sigstore_url: "https://example.com/update.zip.sigstore.json",
        sha256: "b".repeat(64),
        size: 100,
        kind: "zip"
      }
    ]
  };
}

function backend(overrides = {}) {
  const events = [];
  return {
    events,
    currentVersion: "0.1.0-beta.8",
    channel: "beta",
    platformKey: "darwin-arm64",
    packaged: true,
    async findLatest() {
      events.push("find");
      return { manifest: signedManifest() };
    },
    installsAutomatically(target) {
      return target.mode === "automatic";
    },
    async stageAutomatic(_manifest, _target, progress) {
      events.push("stage");
      progress(35);
      progress(90);
    },
    async installAutomatic(hidden) {
      events.push(hidden ? "install:hidden" : "install");
    },
    async openExternal(url) {
      events.push(`open:${url}`);
    },
    ...overrides
  };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-coordinator-"));
  return {
    path: join(directory, "state.json"),
    store: new UpdateStateStore(join(directory, "state.json"))
  };
}

test("an offline discovery reports an unreachable service and permits another check", async (context) => {
  const { path, store } = await fixture();
  context.after(() => rm(path, { force: true }));
  const runtime = backend({
    findLatest: signal => findLatestRelease({
      channel: "beta", signal, trustCacheDirectory: "/tmp/not-used",
      async fetchImpl() { throw new TypeError("fetch failed"); }
    })
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const offline = await coordinator.check(true);
  assert.equal(offline.phase, "failed");
  assert.equal(offline.message, "Could not reach the update service. Check your connection and try again.");
  assert.equal(offline.can_check, true);
  assert.equal(offline.can_install, false);
  runtime.findLatest = async () => ({ manifest: signedManifest() });
  assert.equal((await coordinator.check(true)).phase, "ready");
});

test("a cut proxy during staging permits retry while verification errors keep their own message", async (context) => {
  const { path, store } = await fixture();
  context.after(() => rm(dirname(path), { recursive: true, force: true }));
  const proxyFailure = new TypeError("fetch failed", { cause: new Error("Request was cancelled.", {
    cause: Object.assign(new Error("Proxy response (503) !== 200 when HTTP Tunneling"), { name: "AbortError", code: "UND_ERR_ABORTED" })
  }) });
  const runtime = backend({
    async stageAutomatic(_manifest, _target, _progress, signal) {
      await downloadBytes("https://example.com/update.sigstore.json", 100, async () => { throw proxyFailure; }, 5_000, signal);
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const offline = await coordinator.check(true);
  assert.equal(offline.phase, "failed");
  assert.equal(offline.message, "Could not reach the update service. Check your connection and try again.");
  assert.equal(offline.can_check, true);
  assert.equal(offline.can_install, false);
  runtime.stageAutomatic = async () => { throw new Error("Signature verification failed"); };
  const unverified = await coordinator.check(true);
  assert.equal(unverified.phase, "failed");
  assert.equal(unverified.message, "Could not verify updates: Signature verification failed");
  assert.equal(unverified.can_install, false);
  runtime.stageAutomatic = async () => {};
  assert.equal((await coordinator.check(true)).phase, "ready");
});

test("a verified automatic release downloads, becomes ready and installs the app only", async () => {
  const { path, store } = await fixture();
  const runtime = backend();
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const phases = [];
  coordinator.subscribe((status) => phases.push(status.phase));
  const status = await coordinator.check();
  assert.equal(status.phase, "ready");
  assert.equal(status.target_version, "0.1.0-beta.9");
  assert.equal(status.can_install, true);
  assert.deepEqual(phases.slice(0, 3), ["idle", "checking", "downloading"]);
  await coordinator.check();
  assert.deepEqual(runtime.events, ["find", "stage"]);
  assert.equal((await coordinator.install()).phase, "installing");
  assert.deepEqual(runtime.events, ["find", "stage", "install"]);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.highest_trusted_version, "0.1.0-beta.9");
  assert.equal(saved.transaction, undefined);
});

test("a scheduled install while nobody uses the window relaunches the app hidden", async () => {
  const { store } = await fixture();
  const runtime = backend();
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  assert.equal((await coordinator.check()).phase, "ready");
  // A staged release is not checked again: only installing it moves the app on.
  assert.equal((await coordinator.check()).phase, "ready");
  assert.equal((await coordinator.install(true)).phase, "installing");
  assert.deepEqual(runtime.events, ["find", "stage", "install:hidden"]);
});

test("a package target that this installation replaces itself is staged, not opened", async () => {
  const { store } = await fixture();
  const packageTarget = {
    mode: "manual",
    action_url: "https://example.com/release",
    artifacts: [{
      name: "update.deb",
      url: "https://example.com/update.deb",
      sigstore_url: "https://example.com/update.deb.sigstore.json",
      sha256: "c".repeat(64),
      size: 100,
      kind: "deb"
    }]
  };
  const runtime = backend({
    async findLatest() {
      runtime.events.push("find");
      return { manifest: signedManifest(packageTarget) };
    },
    installsAutomatically: (target) => target.artifacts.some((artifact) => artifact.kind === "deb")
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const staged = await coordinator.check();
  assert.equal(staged.phase, "ready");
  assert.deepEqual(staged.install_labels, { settings: "Install 0.1.0-beta.9", tray: "Install 0.1.0-beta.9" });
  assert.equal((await coordinator.install()).phase, "installing");
  assert.deepEqual(runtime.events, ["find", "stage", "install"]);
});

test("only one network check runs while a check is in flight", async () => {
  const { store } = await fixture();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const runtime = backend({
    async findLatest() {
      calls += 1;
      await gate;
      return { manifest: signedManifest() };
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const first = coordinator.check();
  const second = coordinator.check();
  assert.equal(first, second);
  release();
  await first;
  assert.equal(calls, 1);
});

test("a CONNECT blackhole during real Sigstore verification fails closed and permits recovery", { timeout: 20_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-blackhole-"));
  const sockets = new Set();
  let worker;
  const proxy = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", (bytes) => {
      assert.match(bytes.toString(), /^CONNECT /);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      proxy.emit("tunnel");
    });
  });
  context.after(async () => {
    await worker?.terminate();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  worker = new Worker(new URL("fixtures/update-check-blackhole.mjs", import.meta.url), {
    workerData: { directory },
    env: { ...process.env, HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" }
  });
  await Promise.race([
    once(proxy, "tunnel"),
    once(worker, "error").then(([error]) => { throw error; })
  ]);
  const expired = once(worker, "message");
  worker.postMessage("expire");
  const [result] = await expired;
  assert.equal(result.status.phase, "failed");
  assert.equal(result.status.message, "Could not reach the update service. Check your connection and try again.");
  assert.equal(result.status.can_install, false);
  assert.equal(result.trustedVersion, undefined);
  assert.equal(result.settled, true);
  const recovered = once(worker, "message");
  worker.postMessage("recover");
  assert.equal((await recovered)[0].phase, "external");
});

for (const manual of [false, true]) {
  test(`${manual ? "manual" : "automatic"} checks release their guard even when discovery ignores cancellation`, async (context) => {
    const { store } = await fixture();
    let finishDiscovery;
    let checkSignal;
    const runtime = backend({
      findLatest(signal) {
        checkSignal = signal;
        return new Promise((resolve) => { finishDiscovery = resolve; });
      }
    });
    const coordinator = new UpdateCoordinator(store, runtime);
    await coordinator.initialize();
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = coordinator.check(manual);
    await setImmediate();
    context.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(coordinator.status().phase, "failed");
    assert.equal((await pending).can_check, true);
    assert.equal(checkSignal.aborted, true);
    runtime.findLatest = async () => null;
    assert.equal((await coordinator.check(true)).phase, "idle");
    finishDiscovery({ manifest: signedManifest() });
    await setImmediate();
    assert.equal(coordinator.status().phase, "idle");
    assert.deepEqual(runtime.events, []);
    assert.equal((await store.load()).highest_trusted_version, undefined);
  });
}

test("staging gets its own longer deadline and ignores expired progress and completion", async (context) => {
  const { store } = await fixture();
  let finishStaging;
  let reportProgress;
  const started = Promise.withResolvers();
  const runtime = backend({
    findLatest() {
      return new Promise((resolve) => setTimeout(() => resolve({ manifest: signedManifest() }), 45_000));
    },
    stageAutomatic(_manifest, _target, progress) {
      reportProgress = progress;
      started.resolve();
      return new Promise((resolve) => { finishStaging = resolve; });
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = coordinator.check();
  await setImmediate();
  context.mock.timers.tick(45_000);
  await started.promise;
  // Past the 60-second check deadline: a slow download is not a stalled check.
  context.mock.timers.tick(15 * 60_000 - 1);
  await setImmediate();
  assert.equal(coordinator.status().phase, "downloading");
  context.mock.timers.tick(1);
  await setImmediate();
  assert.equal(coordinator.status().phase, "failed");
  await pending;
  runtime.findLatest = async () => null;
  assert.equal((await coordinator.check(true)).phase, "idle");
  reportProgress(100);
  finishStaging();
  await setImmediate();
  assert.equal(coordinator.status().phase, "idle");
  await assert.rejects(coordinator.install(), /No update is ready/);
});

for (const operation of ["load", "update"]) {
  test(`the overall deadline also covers a stalled state ${operation}`, async (context) => {
    const { store } = await fixture();
    const coordinator = new UpdateCoordinator(store, backend());
    await coordinator.initialize();
    const original = store[operation].bind(store);
    store[operation] = () => new Promise(() => {});
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = coordinator.check();
    await setImmediate();
    context.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(coordinator.status().phase, "failed");
    assert.equal((await pending).can_install, false);
    store[operation] = original;
    assert.equal((await coordinator.check(true)).phase, "ready");
  });
}

test("a Store update keeps its versioned Open action and opens the Store target", async () => {
  const { store } = await fixture();
  const external = {
    mode: "store",
    action_url: "https://apps.microsoft.com/detail/example",
    artifacts: []
  };
  const runtime = backend({
    async findLatest() {
      return { manifest: signedManifest(external) };
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const status = await coordinator.check(true);
  assert.equal(status.phase, "external");
  assert.deepEqual(status.install_labels, { settings: "Open 0.1.0-beta.9", tray: "Open 0.1.0-beta.9" });
  await coordinator.install();
  assert.ok(runtime.events.includes("open:https://apps.microsoft.com/detail/example"));
});

test("repeated manual checks offer the versioned release page for an external package", async () => {
  const { store } = await fixture();
  const version = "0.1.0-beta.9";
  const releasePage = `https://github.com/mdbase-dev/mdbase-connect/releases/tag/v${version}`;
  const external = {
    mode: "manual",
    action_url: releasePage,
    artifacts: [
      {
        name: "mdbase-connect.deb",
        url: "https://example.com/mdbase-connect.deb",
        sigstore_url: "https://example.com/mdbase-connect.deb.sigstore.json",
        sha256: "c".repeat(64),
        size: 100,
        kind: "deb"
      }
    ]
  };
  let checks = 0;
  const runtime = backend({
    async findLatest() {
      checks += 1;
      return { manifest: signedManifest(external) };
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const first = await coordinator.check(true);
  assert.equal(first.phase, "external");
  assert.equal(first.early_access, false);
  assert.equal(first.target_version, version);
  assert.deepEqual(first.install_labels, { settings: "Open release page", tray: `Open release page for ${version}` });
  assert.match(first.message, /Download and install the package manually\./);
  const second = await coordinator.check(true);
  assert.equal(second.phase, "external");
  assert.equal(second.target_version, first.target_version);
  assert.equal(second.message, first.message);
  assert.equal(second.can_check, true);
  assert.equal(second.can_install, true);
  assert.equal(checks, 2);
  assert.deepEqual(runtime.events, []);
  const installed = await coordinator.install();
  assert.equal(installed.phase, "external");
  assert.deepEqual(runtime.events, [`open:${releasePage}`]);
});

test("two manual checks while external share the in-flight check", async () => {
  const { store } = await fixture();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const external = {
    mode: "store",
    action_url: "https://apps.microsoft.com/detail/example",
    artifacts: []
  };
  const coordinator = new UpdateCoordinator(store, backend({
    async findLatest() {
      calls += 1;
      if (calls > 1) await gate;
      return { manifest: signedManifest(external) };
    }
  }));
  await coordinator.initialize();
  assert.equal((await coordinator.check(true)).phase, "external");
  const first = coordinator.check(true);
  const second = coordinator.check(true);
  assert.equal(first, second);
  await setImmediate();
  assert.equal(coordinator.status().phase, "checking");
  assert.equal(coordinator.status().can_check, false);
  assert.equal(coordinator.status().can_install, false);
  assert.equal(calls, 2);
  release();
  assert.equal((await first).phase, "external");
  assert.equal((await second).phase, "external");
  assert.equal(calls, 2);
});

test("manual checks preserve a staged automatic update without downloading again", async () => {
  const { store } = await fixture();
  const runtime = backend();
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const staged = await coordinator.check();
  assert.equal(staged.phase, "ready");
  assert.deepEqual(await coordinator.check(true), staged);
  assert.deepEqual(await coordinator.check(true), staged);
  assert.deepEqual(runtime.events, ["find", "stage"]);
  assert.equal((await coordinator.install()).phase, "installing");
  assert.deepEqual(runtime.events, ["find", "stage", "install"]);
});

test("download and verification failures never enable installation", async () => {
  const { store } = await fixture();
  const runtime = backend({
    async stageAutomatic() {
      throw new Error("signature mismatch");
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const status = await coordinator.check();
  assert.equal(status.phase, "failed");
  assert.equal(status.can_install, false);
  assert.equal(status.can_check, true);
  assert.match(status.message, /signature mismatch/);
  await assert.rejects(coordinator.install(), /No update is ready/);
});

test("a rolled-back daemon notice stays with every update status until cleared", async () => {
  const { store } = await fixture();
  const coordinator = new UpdateCoordinator(store, backend());
  await coordinator.initialize();
  coordinator.setDaemonNotice("mdbase 0.3.0 did not start.");
  assert.equal(coordinator.status().daemon_notice, "mdbase 0.3.0 did not start.");
  assert.equal((await coordinator.check()).daemon_notice, "mdbase 0.3.0 did not start.");
  coordinator.setDaemonNotice(null);
  assert.equal(coordinator.status().daemon_notice, undefined);
});

function releaseManifest(version, overrides = {}) {
  const tag = `v${version}`;
  return parseUpdateManifest({
    schema_version: 1,
    version,
    tag,
    channel: "beta",
    published_at: "2026-07-28T00:00:00.000Z",
    release_url: `https://github.com/mdbase-dev/mdbase-connect/releases/tag/${tag}`,
    notes: "Update notes.",
    rollout: { percentage: 100, seed: tag },
    blocked_versions: [],
    targets: { "darwin-arm64": automaticTarget() },
    ...overrides
  });
}

function rolloutFor(version, stage, issuedAt = "2026-11-17T06:00:00.000Z") {
  return {
    schema: "mdbase-desktop-rollout/1",
    tag: `v${version}`,
    version,
    issued_at: issuedAt,
    early_access: stage !== "held",
    percentage: { held: 0, early: 0, 5: 5, 25: 25, 100: 100 }[stage]
  };
}

/** A backend listing `versions` newest first, each at the given rollout stage. */
function stagedBackend(versions, stages, overrides = {}) {
  const fetched = [];
  return backend({
    fetched,
    async *findReleases() {
      for (const version of versions) yield { manifest: releaseManifest(version) };
    },
    async fetchRollout(manifest) {
      fetched.push(manifest.version);
      const stage = stages[manifest.version];
      return stage === undefined ? null : rolloutFor(manifest.version, stage);
    },
    ...overrides
  });
}

test("an early-access deferral explains that a manual check offers the update now", async () => {
  const { store } = await fixture();
  const version = "0.1.0-beta.9";
  const runtime = stagedBackend([version], { [version]: "early" });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();

  const deferred = await coordinator.check();
  assert.equal(deferred.phase, "deferred");
  assert.equal(deferred.early_access, false);
  assert.equal(deferred.message, `Version ${version} is available to early-access installations first. Choose Check for updates to get this update now.`);
  assert.equal(deferred.can_check, true);
  assert.equal(deferred.can_install, false);

  const manual = await coordinator.check(true);
  assert.equal(manual.phase, "ready");
  assert.equal(manual.target_version, version);
  assert.equal(manual.early_access, false);
});

test("early access takes a release in its early stage and is remembered", async () => {
  const { path, store } = await fixture();
  const runtime = stagedBackend(["0.1.0-beta.9"], { "0.1.0-beta.9": "early" });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const general = await coordinator.check();
  assert.equal(general.phase, "deferred");
  assert.equal(general.early_access, false);
  assert.match(general.message, /early-access/);
  assert.equal((await coordinator.setEarlyAccess(true)).early_access, true);
  assert.equal(JSON.parse(await readFile(path, "utf8")).early_access, true);
  const early = await coordinator.check();
  assert.equal(early.phase, "ready");
  assert.equal(early.target_version, "0.1.0-beta.9");
  const restarted = new UpdateCoordinator(store, runtime);
  assert.equal((await restarted.initialize()).early_access, true);
  await coordinator.setEarlyAccess(false);
  assert.equal(JSON.parse(await readFile(path, "utf8")).early_access, undefined);
});

test("a release still rolling out does not hold back an older one that has reached this installation", async () => {
  const { path, store } = await fixture();
  const runtime = stagedBackend(
    ["0.1.0-beta.11", "0.1.0-beta.10", "0.1.0-beta.9"],
    { "0.1.0-beta.11": "early", "0.1.0-beta.10": "100" }
  );
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const status = await coordinator.check();
  assert.equal(status.phase, "ready");
  assert.equal(status.target_version, "0.1.0-beta.10");
  assert.deepEqual(runtime.fetched, ["0.1.0-beta.11", "0.1.0-beta.10"]);
  // Trust still follows the newest verified release.
  assert.equal(JSON.parse(await readFile(path, "utf8")).highest_trusted_version, "0.1.0-beta.11");
});

test("an older release the newest one withdraws is never taken", async () => {
  const { store } = await fixture();
  const runtime = backend({
    async *findReleases() {
      yield { manifest: releaseManifest("0.1.0-beta.11", { blocked_versions: ["0.1.0-beta.10"] }) };
      yield { manifest: releaseManifest("0.1.0-beta.10") };
    },
    async fetchRollout(manifest) {
      return rolloutFor(manifest.version, manifest.version === "0.1.0-beta.11" ? "early" : "100");
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const status = await coordinator.check();
  assert.equal(status.phase, "deferred");
  assert.equal(status.target_version, "0.1.0-beta.11");
});

test("a rollout document older than one already seen is not trusted", async () => {
  const { store } = await fixture();
  let issuedAt = "2026-11-17T12:00:00.000Z";
  let stage = "held";
  const runtime = backend({
    async *findReleases() {
      yield { manifest: releaseManifest("0.1.0-beta.9") };
    },
    async fetchRollout(manifest) {
      return rolloutFor(manifest.version, stage, issuedAt);
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  assert.match((await coordinator.check()).message, /not rolling out yet/);
  assert.equal((await store.load()).rollout_seen["v0.1.0-beta.9"], issuedAt);
  // A replayed earlier, wider stage must not undo the hold.
  issuedAt = "2026-11-17T06:00:00.000Z";
  stage = "100";
  const replayed = await coordinator.check();
  assert.equal(replayed.phase, "deferred");
  assert.match(replayed.message, /could not be verified/);
});

test("an unreachable rollout service defers automatic checks but not manual ones", async () => {
  const { store } = await fixture();
  const runtime = backend({
    async *findReleases() {
      yield { manifest: releaseManifest("0.1.0-beta.9") };
    },
    async fetchRollout() {
      throw new Error("Update service returned HTTP 503.");
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await coordinator.check()).phase, "deferred");
    assert.equal((await coordinator.check(true)).phase, "ready");
  } finally {
    console.warn = warn;
  }
});

test("after an update, the next optional one waits a day unless early access is on", async () => {
  const { path, store } = await fixture();
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await store.update((state) => {
    state.current_version = { version: "0.1.0-beta.8", since };
  });
  const runtime = stagedBackend(["0.1.0-beta.9"], { "0.1.0-beta.9": "100" });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  const spaced = await coordinator.check();
  assert.equal(spaced.phase, "deferred");
  assert.match(spaced.message, /at most once a day/);
  assert.equal((await coordinator.check(true)).phase, "ready");
  await coordinator.setEarlyAccess(true);
  const early = new UpdateCoordinator(store, stagedBackend(["0.1.0-beta.9"], { "0.1.0-beta.9": "100" }));
  await early.initialize();
  assert.equal((await early.check()).phase, "ready");
  assert.equal(JSON.parse(await readFile(path, "utf8")).current_version.since, since);
});

test("a running version first recorded now starts its spacing at the next update, not this one", async () => {
  const { path, store } = await fixture();
  const coordinator = new UpdateCoordinator(store, stagedBackend(["0.1.0-beta.9"], { "0.1.0-beta.9": "100" }));
  await coordinator.initialize();
  assert.equal((await coordinator.check()).phase, "ready");
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.current_version, { version: "0.1.0-beta.8", since: "1970-01-01T00:00:00.000Z" });
  const updated = new UpdateCoordinator(store, stagedBackend(["0.1.0-beta.10"], { "0.1.0-beta.10": "100" }, { currentVersion: "0.1.0-beta.9" }));
  await updated.initialize();
  assert.equal((await updated.check()).phase, "deferred");
  const recorded = JSON.parse(await readFile(path, "utf8")).current_version;
  assert.equal(recorded.version, "0.1.0-beta.9");
  assert.ok(Date.now() - Date.parse(recorded.since) < 60_000);
});

test("manual and required checks cannot cross the exclusive audience, including after opt-out", async () => {
  const { store } = await fixture();
  const reports = [];
  const runtime = backend({
    reportAudience(id, enabled) { reports.push([id, enabled]); },
    async *findReleases(_signal, enabled) {
      assert.equal(enabled, reports.at(-1)[1]);
      yield { manifest: { ...signedManifest(), early_access_only: true, blocked_versions: [this.currentVersion] } };
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.initialize();
  assert.equal((await coordinator.check(true)).phase, "idle");
  assert.equal((await store.load()).highest_trusted_version, undefined);
  await coordinator.setEarlyAccess(true);
  assert.equal((await coordinator.check()).phase, "ready");
  assert.equal((await coordinator.setEarlyAccess(false)).can_install, false);
  await assert.rejects(coordinator.install(), /No update/);
  assert.equal((await coordinator.check(true)).phase, "idle");
  assert.deepEqual(reports.map(([, enabled]) => enabled), [false, true, true, false, false]);
  assert.equal(new Set(reports.map(([id]) => id)).size, 1);
});

test("an exclusive offer does not raise the rollback floor for general releases after opting out", async () => {
  const { store } = await fixture();
  const runtime = backend({
    async *findReleases(_signal, enabled) {
      if (enabled) yield { manifest: { ...releaseManifest("0.1.0-beta.10"), early_access_only: true } };
      yield { manifest: signedManifest() };
    }
  });
  const coordinator = new UpdateCoordinator(store, runtime);
  await coordinator.setEarlyAccess(true);
  assert.equal((await coordinator.check()).target_version, "0.1.0-beta.10");
  await coordinator.setEarlyAccess(false);
  assert.equal((await store.load()).highest_exclusive_version, "0.1.0-beta.10");
  const general = await coordinator.check();
  assert.equal(general.phase, "ready");
  assert.equal(general.target_version, "0.1.0-beta.9");
});
