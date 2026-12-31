import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { endpoint, fakeClock, fakeControl, loadMain, random, readiness, seeds, status } from "./fixtures/seeded-desktop.mjs";

const collectionId = "12345678-1234-1234-1234-123456789abc";
const approval = "https://connect.mdbase.dev/pair?request_id=desktop-test";
const tick = () => {
  let prevented = false;
  return { preventDefault() { prevented = true; }, get prevented() { return prevented; } };
};

async function desktop(t, hidden, updateResponses = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), "mdbase-main-"));
  const resources = join(root, "mdbase-next");
  await fs.mkdir(resources);
  await fs.writeFile(join(resources, "VERSION"), readiness.binary_version);
  await fs.writeFile(join(resources, "mdbase.exe"), "");
  const daemonStateDir = join(root, "daemon");
  const clock = fakeClock();
  const app = new EventEmitter();
  const autoUpdater = new EventEmitter();
  const renderer = new EventEmitter();
  const handlers = new Map();
  const outbound = [];
  const commands = [];
  const opened = [];
  const fetches = [];
  const subscribed = Promise.withResolvers();
  const boot = Promise.withResolvers();
  let menu;
  let window;
  let tray;
  let api;
  let sender;
  let current = { ...status, account: { ...status.account, environment: "production" } };
  let verificationUri = approval;
  let online = true;
  let deferRequests = false;
  let confirmation = 1;
  const dialogs = [];
  const pending = [];

  const transport = fakeControl(({ method, params }, respond) => {
    if (method === "status.subscribe") {
      subscribed.resolve(() => respond(current));
      return;
    }
    outbound.push({ method, params });
    if (deferRequests) pending.push(() => respond({ method, params }));
    else respond(method === "status" ? current : { method, params });
  });

  Object.assign(app, {
    whenReady: () => ({ then: (callback) => { boot.resolve(Promise.resolve().then(callback)); } }),
    isPackaged: true,
    getPath: () => root,
    getVersion: () => "0.2.0",
    getPreferredSystemLanguages: () => ["en"],
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient() {},
    quit: () => app.emit("before-quit", tick())
  });
  class Window extends EventEmitter {
    constructor(options) {
      super();
      window = this;
      this.options = options;
      this.visible = false;
      this.focuses = 0;
      this.destroyed = false;
      this.loading = true;
      this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        isDestroyed: () => this.destroyed,
        isLoading: () => this.loading,
        getURL: () => this.url,
        setWindowOpenHandler: (handler) => { this.openHandler = handler; },
        send: (channel, payload) => {
          this.messages.push([channel, payload]);
          renderer.emit(channel, { privateEvent: true }, payload);
        }
      });
    }
    loadFile(path) {
      this.url = pathToFileURL(path).href;
      this.webContents.mainFrame.url = this.url;
    }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() { this.focuses++; }
    isDestroyed() { return this.destroyed; }
  }
  const electron = {
    app, autoUpdater, BrowserWindow: Window,
    Tray: class extends EventEmitter {
      constructor() { super(); tray = this; }
      setToolTip() {}
      setContextMenu(value) { menu = value; }
    },
    Menu: { buildFromTemplate: (items) => items },
    nativeImage: { createFromBitmap: () => ({}) },
    nativeTheme: { shouldUseDarkColors: false },
    dialog: { showMessageBox: async (_window, options) => { dialogs.push(options); return { response: confirmation }; }, showErrorBox: (title, detail) => assert.fail(`${title}: ${detail}`) },
    shell: { openExternal: async (url) => { opened.push(url); } },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, "mdbaseConnect"); api = value; } },
    ipcRenderer: Object.assign(renderer, {
      invoke: async (channel, ...args) => handlers.get(channel)(sender, ...args)
    })
  };
  const childProcess = {
    execFile(binary, args, _options, callback) {
      assert.equal(binary, join(resources, "mdbase.exe"));
      const command = args.join(" ");
      let result;
      switch (command) {
        case "--json paths":
          result = { target: "installed_service", state_dir: daemonStateDir, control: endpoint };
          break;
        case "--json service status":
          result = { registration: "installed", binary_version: readiness.binary_version, readiness };
          break;
        case "--json account sign-in":
          commands.push(command);
          result = { verification_uri: verificationUri, expires_in: 30 };
          break;
        case "--json account sign-out":
          commands.push(command);
          result = {};
          break;
        default: assert.fail(`unexpected CLI command ${command}`);
      }
      queueMicrotask(() => callback(null, JSON.stringify(result)));
    }
  };
  t.after(async () => {
    app.quit();
    await fs.rm(root, { recursive: true, force: true });
  });
  // Doctor reports are fire-and-forget. Keep their writes off disk while the
  // updater's own state still goes through the real filesystem.
  const reportFilesystem = { ...fs };
  for (const method of ["mkdir", "writeFile", "rename"]) {
    reportFilesystem[method] = async (path, ...args) => {
      if (!path.startsWith(daemonStateDir + sep)) return fs[method](path, ...args);
    };
  }
  loadMain("entry", {
    electron, "node:net": transport.net, "node:child_process": childProcess,
    "node:fs/promises": reportFilesystem,
    "./update-signature": { verify: async () => {} }
  }, {
    ...clock.globals,
    process: {
      ...process, platform: "win32", arch: "x64", resourcesPath: root,
      env: {}, argv: hidden ? ["app", "--hidden"] : ["app"],
      stdout: new EventEmitter(), stderr: new EventEmitter()
    },
    async fetch(url) {
      const body = updateResponses[String(url)];
      if (body === undefined) {
        assert.match(String(url), /\/git-upload-pack$/);
        fetches.push(online);
        if (!online) throw new TypeError("fetch failed");
      }
      const response = body === null ? new Response(null, { status: 404 }) : new Response(body ?? "0000");
      Object.defineProperty(response, "url", { value: url });
      return response;
    }
  });
  const finishStartup = await subscribed.promise;
  loadMain("preload", { electron });
  const trusted = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  sender = trusted;

  return {
    api, app, autoUpdater, clock, boot: boot.promise, finishStartup, trusted, window, tray,
    handlers, outbound, opened, commands, fetches, pending, dialogs,
    set confirmation(value) { confirmation = value; },
    get menu() { return menu; },
    get sender() { return sender; },
    set sender(value) { sender = value; },
    set verificationUri(value) { verificationUri = value; },
    set deferRequests(value) { deferRequests = value; },
    push(account, collections) {
      current = { ...current, account: { ...current.account, ...account }, collections };
      online = current.account.online;
      transport.push(current);
    }
  };
}

test("the tray names the release page and version for a manual package update", { timeout: 10_000 }, async (t) => {
  const version = "0.2.1";
  const tag = `v${version}`;
  const repo = "https://github.com/mdbase-dev/mdbase-connect";
  const releasePage = `${repo}/releases/tag/${tag}`;
  const manifestUrl = `${repo}/releases/download/${tag}/mdbase-connect-channel-v1.json`;
  const ref = `${"a".repeat(40)} refs/tags/${tag}\n`;
  const packetLength = (Buffer.byteLength(ref) + 4).toString(16).padStart(4, "0");
  const artifactUrl = `${repo}/releases/download/${tag}/fixture.exe`;
  const d = await desktop(t, false, {
    [`${repo}.git/git-upload-pack`]: `${packetLength}${ref}0000`,
    [`${manifestUrl}.sigstore.json`]: "{}",
    [`https://updates.mdbase.dev/desktop/v1/rollout/${tag}.json`]: null,
    [manifestUrl]: JSON.stringify({
      schema_version: 1, version, tag, channel: "stable", published_at: "2026-12-01T00:00:00.000Z",
      release_url: releasePage, notes: "Synthetic release.", rollout: { percentage: 100, seed: tag }, blocked_versions: [],
      targets: { "win32-x64": { mode: "manual", action_url: releasePage, artifacts: [
        { name: "fixture.exe", kind: "exe", url: artifactUrl, sigstore_url: `${artifactUrl}.sigstore.json`, sha256: "c".repeat(64), size: 42 }
      ] } }
    })
  });
  d.finishStartup();
  await d.boot;
  const offer = await d.api.checkForUpdates();
  assert.equal(offer.phase, "external", offer.message);
  const open = d.menu.find((entry) => entry.label === `Open release page for ${version}`);
  assert.ok(open?.enabled);
  open.click();
  await setImmediate();
  assert.deepEqual(d.opened, [releasePage]);
});

for (const seed of seeds) {
  test(`preload and IPC admission under concurrent requests (seed ${seed.toString(16)})`, { timeout: 10_000 }, async (t) => {
    const pick = random(seed);
    const d = await desktop(t, false);
    const { api, window } = d;
    assert.deepEqual(window.openHandler(), { action: "deny" });
    const navigation = tick();
    window.webContents.emit("will-navigate", navigation, "https://example.invalid/");
    assert.equal(navigation.prevented, true);

    const malformed = [
      [null, /Invalid collection input/],
      [[], /Invalid collection input/],
      [{ collectionId, enabled: "true" }, /Invalid collection input/],
      [{ collectionId: 42, enabled: false }, /Invalid collection ID/]
    ];
    const reject = /Untrusted renderer/;
    for (let i = 0; i < 24; i++) {
      const guard = i % 6;
      d.sender = d.trusted;
      window.webContents.mainFrame.url = `${window.url}#/access`;
      if (guard === 0) d.sender = { ...d.trusted, senderFrame: null };
      if (guard === 1) d.sender = { ...d.trusted, senderFrame: { url: window.url } };
      if (guard === 2) d.sender = { ...d.trusted, sender: {} };
      if (guard === 3) window.webContents.mainFrame.url = `https://example.invalid/${pick(99)}`;
      if (guard === 4) window.webContents.mainFrame.url = `${window.url}?copy=${pick(99)}`;
      window.destroyed = guard === 5;
      const channel = [...d.handlers.keys()][pick(d.handlers.size)];
      await assert.rejects(async () => d.handlers.get(channel)(d.sender), reject, channel);
      await assert.rejects(api.status(), reject);
    }
    d.sender = d.trusted;
    window.destroyed = false;
    window.webContents.mainFrame.url = `${window.url}#/collections`;
    for (const [payload, error] of malformed) {
      await assert.rejects(d.handlers.get("connect:collections:set-enabled")(d.trusted, payload), error);
    }
    assert.deepEqual(d.outbound, []);
    assert.deepEqual(d.commands, []);

    const enabled = Boolean(pick(2));
    const requests = [
      api.status(),
      api.setCollectionEnabled(collectionId, enabled),
      api.signOut()
    ];
    const completed = Promise.all(requests);
    await setImmediate();
    assert.deepEqual(d.outbound, [], "startup must hold all three IPC requests");
    assert.deepEqual(d.commands, []);
    d.deferRequests = true;
    d.finishStartup();
    await d.boot;
    await setImmediate();
    assert.equal(d.pending.length, 2);
    for (const reply of d.pending.reverse()) reply();
    const method = enabled ? "collection.resume" : "collection.pause";
    const mutation = { method, params: { collection: collectionId } };
    assert.deepEqual(await completed, [{ method: "status", params: {} }, mutation, undefined]);
    assert.deepEqual(d.outbound, [{ method: "status", params: {} }, mutation]);
    assert.deepEqual(d.commands, ["--json account sign-out"]);
    d.deferRequests = false;

    const denied = ["https://example.invalid/pair", "http://connect.mdbase.dev/pair", "file:///tmp/pair"];
    for (let i = 0; i < denied.length; i++) {
      d.verificationUri = denied[(seed + i) % denied.length];
      await assert.rejects(api.signIn(), /pages open only/);
    }
    assert.deepEqual(d.opened, []);
    d.verificationUri = approval;
    assert.deepEqual(await api.signIn(), { verificationUri: approval, expiresIn: 30 });
    assert.deepEqual(d.opened, [approval]);

    d.app.quit();
    await assert.rejects(api.status(), /quitting/);
    await assert.rejects(api.signOut(), /quitting/);
    assert.equal(d.commands.length, 5);
  });

  test(`update, deep-link, window and tray transitions (seed ${seed.toString(16)})`, { timeout: 15_000 }, async (t) => {
    const pick = random(seed);
    const hidden = Boolean(seed & 1);
    const d = await desktop(t, hidden);
    const { api, window } = d;
    const routes = [];
    const updates = [];
    const unsubscribeNavigation = api.onNavigate((...args) => routes.push(args));
    const unsubscribeUpdates = api.onUpdateStatus((...args) => updates.push(args));
    const model = { visible: !hidden, loading: true, queued: [], routes: [], signed_in: false, online: true, collections: [] };
    const health = () => d.menu.find((entry) => entry.enabled === false && entry.label?.startsWith("mdbase"))?.label;
    assert.equal(health(), "mdbase starting");
    assert.equal(window.options.paintWhenInitiallyHidden, !hidden);
    assert.equal(window.visible, false);
    window.emit("ready-to-show");
    d.finishStartup();
    await d.boot;

    // Each run covers both network outcomes before varying the rest of the schedule.
    const actions = ["offline", "scheduled-check", "online", "check", "toggle-account", "collection", "toggle-account", "queue-link", "queue-link", "loaded", "paired"];
    const choices = ["toggle-account", "toggle-online", "collection", "check", "queue-link", "paired", "invalid-link", "close", "tray", "activate", "second-instance"];
    for (let step = 0; step < 48; step++) {
      const action = actions[step] ?? choices[pick(choices.length)];
      const context = `step ${step} (${action})`;
      const previousFocuses = window.focuses;
      let shouldFocus = false;
      switch (action) {
        case "offline": model.online = false; break;
        case "online": model.online = true; break;
        case "toggle-online": model.online = !model.online; break;
        case "toggle-account": model.signed_in = !model.signed_in; break;
        case "collection":
          model.collections = [{ id: collectionId, name: "Sample", state: pick(2) ? "ready" : "paused" }];
          break;
        case "scheduled-check":
        case "check": {
          const before = d.fetches.length;
          const from = updates.length;
          let results;
          if (action === "scheduled-check") {
            const finished = Promise.withResolvers();
            const unsubscribe = api.onUpdateStatus((value) => {
              if (value.phase !== "checking") finished.resolve(value);
            });
            d.clock.fire(30_000);
            results = [await finished.promise];
            unsubscribe();
          } else {
            results = await Promise.all([api.checkForUpdates(), api.checkForUpdates()]);
          }
          assert.deepEqual(d.fetches.slice(before), [model.online], context);
          const expected = model.online ? "idle" : "failed";
          assert.deepEqual(results.map(({ phase }) => phase), results.map(() => expected),
            `${context}: ${results[0].message}`);
          assert.deepEqual(updates.slice(from).map(([event]) => event.phase), ["checking", expected], context);
          assert.ok(updates.slice(from).every((args) => args.length === 1), "preload strips the Electron event");
          assert.deepEqual(await api.updateStatus(), results[0], context);
          assert.equal(results[0].can_install, false, context);
          assert.equal(d.menu.find(({ label }) => label === "Check for updates")?.enabled, true, context);
          break;
        }
        case "queue-link":
        case "paired":
        case "second-instance": {
          const id = `request ${step}/${pick(999)}`;
          const route = action === "paired" ? "paired" : `access:${id}`;
          const link = action === "paired"
            ? "mdbase-connect://paired"
            : `mdbase-connect://authorize?request_id=${encodeURIComponent(id)}`;
          const event = tick();
          if (action === "second-instance") d.app.emit("second-instance", event, ["app", link]);
          else d.app.emit("open-url", event, link);
          assert.equal(event.prevented, action !== "second-instance", context);
          model.visible = true;
          shouldFocus = true;
          (model.loading ? model.queued : model.routes).push([route]);
          break;
        }
        case "loaded":
          model.loading = window.loading = false;
          model.routes.push(...model.queued);
          window.webContents.emit("did-finish-load");
          break;
        case "invalid-link":
          d.app.emit("open-url", tick(), "https://example.invalid/authorize");
          break;
        case "close": {
          const event = tick();
          window.emit("close", event);
          assert.equal(event.prevented, true, context);
          model.visible = false;
          break;
        }
        case "tray": d.tray.emit("double-click"); model.visible = true; break;
        case "activate": d.app.emit("activate"); model.visible = true; break;
      }

      d.push({ signed_in: model.signed_in, online: model.online }, model.collections);
      assert.equal(window.visible, model.visible, context);
      assert.equal(window.focuses > previousFocuses, shouldFocus, context);
      assert.deepEqual(routes, model.routes, context);
      assert.equal(health(), model.signed_in ? "mdbase ready" : "mdbase ready (not signed in)", context);
      const snapshot = await api.status();
      assert.equal(snapshot.account.online, model.online, context);
      assert.equal(snapshot.account.signed_in, model.signed_in, context);
      assert.deepEqual(snapshot.collections, model.collections, context);
    }
    unsubscribeNavigation();
    unsubscribeUpdates();
    const updateCount = updates.length;
    d.app.emit("open-url", tick(), "mdbase-connect://paired");
    await api.checkForUpdates();
    assert.deepEqual(routes, model.routes);
    assert.equal(updates.length, updateCount);
    d.autoUpdater.emit("before-quit-for-update");
    const closing = tick();
    window.emit("close", closing);
    assert.equal(closing.prevented, false);
  });
}

test("reconnect sends only the individually confirmed local folder", async t => {
  const d = await desktop(t, false);
  d.finishStartup();
  await d.boot;
  const folder = { id: collectionId, path: "/research/Original notes" };
  assert.equal(await d.api.reconnectFolder(folder, 3), false);
  assert.equal(d.dialogs[0].defaultId, 1);
  assert.ok(d.dialogs[0].detail.includes(folder.path));
  assert.deepEqual(d.outbound.filter(x => x.method === "collection.recover_legacy_folder"), []);
  d.confirmation = 0;
  assert.equal(await d.api.reconnectFolder(folder, 3), true);
  assert.deepEqual(d.outbound.filter(x => x.method === "collection.recover_legacy_folder"),
    [{ method: "collection.recover_legacy_folder", params: { folder, epoch: 3 } }]);
});

test("only opted-in installations can open the separately published native preview", async (t) => {
  const repo = "https://github.com/mdbase-dev/mdbase-connect";
  const tag = "blood-desktop-v0.1.0";
  const ref = `${"a".repeat(40)} refs/tags/${tag}\n`;
  const packetLength = (Buffer.byteLength(ref) + 4).toString(16).padStart(4, "0");
  const d = await desktop(t, false, {
    [`${repo}.git/git-upload-pack`]: `${packetLength}${ref}0000`,
    [`${repo}/releases/download/${tag}/SHA256SUMS`]: "c".repeat(64) + "  mdbase-blood-0.1.0-win32-x64.zip\n",
    "https://usage-ingest.mdbase.dev/v1/desktop-audience": ""
  });
  d.finishStartup();
  await d.boot;
  assert.equal(await d.api.bloodPreview(), false);
  await d.api.setEarlyAccess(true);
  assert.equal(await d.api.bloodPreview(), true);
  await d.api.openBloodPreview("https://example.invalid/");
  await d.api.setEarlyAccess(false);
  await d.api.openBloodPreview();
  assert.deepEqual(d.opened, [`${repo}/releases/tag/${tag}`]);
});
