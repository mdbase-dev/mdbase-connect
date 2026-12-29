import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(process.env.DESKTOP_RENDERER_ROOT ?? resolve(import.meta.dirname, "../dist/renderer"));
const baselineRoot = process.env.DESKTOP_BASELINE_RENDERER && resolve(process.env.DESKTOP_BASELINE_RENDERER);
let browser;
let server;
let origin;
before(async () => {
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const baseline = baselineRoot && pathname.startsWith("/baseline/");
    const directory = baseline ? baselineRoot : root;
    const resource = baseline ? pathname.slice("/baseline".length) : pathname;
    const file = resolve(directory, `.${resource === "/" ? "/index.html" : resource}`);
    if (!file.startsWith(`${directory}${sep}`)) { response.writeHead(403).end(); return; }
    try {
      const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".woff": "font/woff" };
      response.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream");
      response.end(await readFile(file));
    } catch { response.writeHead(404).end(); }
  });
  // Port 0: a fixed port in the ephemeral range can already be held by an outbound socket.
  await new Promise((ready, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ready); });
  origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.DESKTOP_CHROMIUM_PATH;
  browser = await chromium.launch({ headless: true, executablePath, chromiumSandbox: !!executablePath });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((done) => server.close(done));
});

// Lean UX checks for the daemon-backed renderer, on a mocked preload API. Pure
// presentation (wording, grouping) is covered by test/daemon-view.test.mjs.
const unavailableUpdate = { phase: "unavailable", current_version: "test", channel: "beta", message: "Development build", can_check: false, can_install: false };

async function desktop({ legacy = false, signedIn = true, collections = [], access = [], devices = [], activity = [], apps = [], updateStatus = unavailableUpdate, delayDevices = false, viewport = { width: 1060, height: 720 }, colorScheme, mockClock = true, url = origin } = {}) {
  const page = await browser.newPage({ viewport, colorScheme, reducedMotion: colorScheme ? "reduce" : undefined });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (mockClock) await page.clock.install();
  await page.addInitScript(({ legacy, signedIn, collections, access, devices, activity, apps, updateStatus, delayDevices }) => {
    const calls = [];
    const record = (name) => async (...args) => { calls.push([name, ...args]); return null; };
    const fixture = {
      calls, collections, access, devices, activity, apps, updateStatus, requireApproval: false,
      account: { configured: signedIn, serverUrl: signedIn ? "https://connect.example.test" : null, online: signedIn, pairing: null, lastError: null },
      status: () => ({ target: "isolated_profile", state_dir: "/disposable", account: {
        signed_in: fixture.account.configured, online: fixture.account.online, environment: "production",
        pairing: fixture.account.pairing ?? undefined, last_error: fixture.account.lastError ?? undefined,
        server: fixture.account.serverUrl ?? undefined, computer_name: fixture.account.computerName ?? undefined
      }, collections: fixture.collections }),
      counts: {}
    };
    window.fixture = fixture;
    // Electron reports a window hidden to the tray as a hidden page.
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => visibility !== "visible" });
    fixture.setVisibility = (next) => { visibility = next; document.dispatchEvent(new Event("visibilitychange")); };
    window.mdbaseConnect = {
      getLocale: async () => localStorage.getItem("fixture:locale") ?? "en",
      setLocale: async (locale) => { calls.push(["setLocale", locale]); localStorage.setItem("fixture:locale", locale); },
      status: async () => structuredClone(fixture.status()),
      updateStatus: async () => fixture.updateStatus,
      checkForUpdates: async () => { calls.push(["checkForUpdates"]); return fixture.updateStatus; },
      installUpdate: async () => { calls.push(["installUpdate"]); return fixture.updateStatus; },
      listCollections: async () => fixture.collections,
      listAccess: async () => structuredClone(fixture.access),
      listApps: async () => {
        if (fixture.failApps) throw new Error(fixture.failApps);
        return { applications: structuredClone(fixture.apps) };
      },
      openApp: record("openApp"),
      openAccount: record("openAccount"),
      getSettings: async () => ({ require_grant_approval: fixture.requireApproval }),
      getLaunchAtLogin: async () => ({ enabled: false, available: false }),
      legacyFolders: async () => !legacy ? { phase: "none" } : !fixture.account.configured ? { phase: "sign_in" } :
        fixture.enrolled ? { phase: "folders", epoch: 3, folders: [{ id: "old", path: "/local/Previous notes" }] } : { phase: "waiting" },
      reconnectFolder: record("reconnectFolder"),
      addCollection: record("addCollection"),
      openCollectionFolder: record("openCollectionFolder"),
      setCollectionEnabled: record("setCollectionEnabled"),
      chooseCreateFolder: async () => {
        if (fixture.failChooseFolder) throw new Error(fixture.failChooseFolder);
        return "/disposable/parent";
      },
      createCollection: async (input) => { calls.push(["createCollection", input]); return { name: input.name }; },
      enableSync: async (...args) => {
        calls.push(["enableSync", ...args]);
        const failure = fixture.failEnableSync;
        fixture.failEnableSync = null;
        if (failure) throw new Error(failure);
        return null;
      },
      collectionTimezone: async (id, timezone) => {
        calls.push(["collectionTimezone", id, timezone ?? null]);
        if (timezone !== undefined) {
          if (!["Australia/Melbourne", "Europe/London"].includes(timezone)) throw new Error("Enter a valid IANA time zone.");
          fixture.timezone = timezone;
        }
        return { timezone: fixture.timezone ?? null, detected_timezone: "Australia/Melbourne" };
      },
      collectionModeStatus: async (collectionId) => {
        calls.push(["collectionModeStatus", collectionId]);
        return typeof fixture.modeStatus === "function"
          ? fixture.modeStatus(collectionId)
          : fixture.modeStatus ?? { current_mode: "cloud_copy", execution_available: false, change: null };
      },
      changeCollectionMode: async (...args) => {
        calls.push(["changeCollectionMode", ...args]);
        return typeof fixture.changeMode === "function"
          ? fixture.changeMode(...args)
          : { phase: "finishing" };
      },
      removeCollection: record("removeCollection"),
      syncFiles: async () => fixture.syncFiles ?? { include: ["image", "audio", "video", "pdf", "other"], exclude: [] },
      setSyncFiles: async (id, files) => { calls.push(["setSyncFiles", id, files]); fixture.syncFiles = files; return files; },
      listHolds: async () => {
        if (fixture.failHolds) throw new Error(fixture.failHolds);
        if (fixture.delayNextHoldRead) {
          fixture.delayNextHoldRead = false;
          return new Promise(resolve => { fixture.completeHoldRead = resolve; });
        }
        return (fixture.holds ?? []).map(h => ({ choice_revision: h.id, ...h }));
      },
      resolveHold: async (id, hold, how, revision) => {
        calls.push(["resolveHold", id, hold, how]);
        const current = fixture.holds.find(h => h.id === hold);
        if (revision !== (current?.choice_revision ?? current?.id)) throw new Error("The versions changed. Review the file again before choosing.");
        fixture.holds = (fixture.holds ?? []).filter((h) => h.id !== hold);
        return null;
      },
      listActivity: async () => {
        if (fixture.failActivity) throw new Error("Activity unavailable");
        return structuredClone(fixture.activity ?? []);
      },
      updateCollection: async (id, changes) => { calls.push(["updateCollection", id, changes]); if (fixture.failUpdate) throw new Error(fixture.failUpdate); return { ...fixture.collections[0], ...changes }; },
      renameComputer: async (name) => { calls.push(["renameComputer", name]); fixture.account = { ...fixture.account, computerName: name }; return { name }; },
      approveAccess: record("approveAccess"),
      acknowledgeAccess: record("acknowledgeAccess"),
      revokeAccess: record("revokeAccess"),
      denyAccess: record("denyAccess"),
      listPendingDevices: async () => {
        if (delayDevices && !fixture.releaseDevices) await new Promise(resolve => { fixture.releaseDevices = resolve; });
        return structuredClone(fixture.devices ?? []);
      },
      approveDevice: async (...args) => { calls.push(["approveDevice", ...args]); fixture.devices = []; return {}; },
      askAgain: record("askAgain"),
      rejectDevice: record("rejectDevice"),
      signIn: async () => {
        calls.push(["signIn"]);
        if (fixture.failSignIn) throw new Error(fixture.failSignIn);
        fixture.account = { ...fixture.account, pairing: "https://connect.example.test/pair/same-request", lastError: null };
        return { verificationUri: fixture.account.pairing, expiresIn: 600 };
      },
      reopenSignIn: async () => {},
      onNavigate: () => () => {}, onUpdateStatus: () => () => {}
    };
    for (const [name, method] of Object.entries(window.mdbaseConnect)) {
      window.mdbaseConnect[name] = (...args) => { fixture.counts[name] = (fixture.counts[name] ?? 0) + 1; return method(...args); };
    }
  }, { legacy, signedIn, collections, access, devices, activity, apps, updateStatus, delayDevices });
  await page.goto(url);
  await page.getByText(signedIn ? "Connected securely" : "Not signed in", { exact: true }).first().waitFor().catch(error => { throw new Error(`${error.message}\nRenderer errors: ${errors.join("; ")}`); });
  const calls = (name) => page.evaluate((name) => window.fixture.calls.filter((call) => call[0] === name).map((call) => call.slice(1)), name);
  return { page, errors, calls };
}

test("a beta upgrade explains sign-in once and offers local recovery only after enrollment", async () => {
  const { page, errors, calls } = await desktop({ signedIn: false, legacy: true });
  try {
    const explanation = page.getByText("This computer used an older version of Connect.", { exact: false });
    await explanation.waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Sign in with your browser" }).waitFor();
    assert.equal(await explanation.count(), 0);
    await page.getByRole("button", { name: "Sign in with your browser" }).click();
    await page.evaluate(() => { window.fixture.account = { configured: true, serverUrl: "https://connect.example.test", online: true }; });
    await page.clock.runFor(5000);
    const folder = page.getByText("/local/Previous notes", { exact: true });
    assert.equal(await folder.count(), 0);
    await page.evaluate(() => { window.fixture.setVisibility("hidden"); window.fixture.enrolled = true; });
    const reads = await page.evaluate(() => window.fixture.counts.legacyFolders);
    await page.clock.runFor(10000);
    assert.equal(await page.evaluate(() => window.fixture.counts.legacyFolders), reads);
    await page.evaluate(() => window.fixture.setVisibility("visible"));
    await folder.waitFor();
    await page.getByText("After reconnecting your folders,", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await folder.waitFor({ state: "hidden" });
    assert.deepEqual(await calls("reconnectFolder"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("renderer loads real locale chunks and restores the preload language preference", async () => {
  const { page, errors, calls } = await desktop();
  try {
    await page.locator(".product-sidebar-link").filter({ hasText: "Settings" }).click();
    const picker = page.locator('select:has(option[value="ja"])');
    assert.deepEqual(await picker.locator("option").evaluateAll(options => options.map(option => option.value)),
      ["en", "fr", "de", "es", "ja", "ko", "pt", "ru", "zh", "it"]);
    await picker.selectOption("it");
    await page.waitForFunction(() => document.documentElement.lang === "it");
    await picker.selectOption("ja");
    await page.waitForFunction(() => document.documentElement.lang === "ja");
    assert.deepEqual(await calls("setLocale"), [["it"], ["ja"]]);
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.reload();
    await page.waitForFunction(() => document.documentElement.lang === "ja");
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

const nav = (page, name) => page.locator(".product-sidebar-link").filter({ hasText: name });

for (const phase of ["external", "ready"]) {
  test(`a ${phase} update keeps Check for updates next to its install action in Settings`, async () => {
    const installLabel = phase === "external" ? "Open release page" : "Install 0.1.0-beta.9";
    const message = phase === "external"
      ? "Version 0.1.0-beta.9 is available through the signed package channel. Download and install the package manually."
      : "Version 0.1.0-beta.9 is verified and ready to install.";
    const { page, errors, calls } = await desktop({
      updateStatus: {
        phase,
        current_version: "0.1.0-beta.8",
        channel: "beta",
        target_version: "0.1.0-beta.9",
        checked_at: "2026-11-09T00:00:00.000Z",
        message,
        install_labels: { settings: installLabel, tray: phase === "external" ? "Open release page for 0.1.0-beta.9" : installLabel },
        can_check: true,
        can_install: true
      }
    });
    const dialogs = [];
    page.on("dialog", (dialog) => { dialogs.push(dialog.type()); void dialog.dismiss(); });
    try {
      await nav(page, "Settings").click();
      await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
      const install = page.getByRole("button", { name: installLabel, exact: true });
      const check = page.getByRole("button", { name: "Check for updates", exact: true });
      await page.getByRole("status").filter({ hasText: message }).waitFor();
      await install.waitFor();
      await check.waitFor();
      assert.equal(await install.isEnabled(), true);
      assert.equal(await check.isEnabled(), true);
      await page.setViewportSize({ width: 820, height: 720 });
      const bounds = await page.locator(".setting-row").filter({ has: check }).evaluate((row) => {
        const version = document.createRange();
        version.selectNodeContents(row.querySelector("strong"));
        return { versionRight: version.getBoundingClientRect().right, actionsLeft: row.querySelector(".update-actions").getBoundingClientRect().left };
      });
      assert.ok(bounds.versionRight <= bounds.actionsLeft, `version overlaps update actions: ${JSON.stringify(bounds)}`);
      await check.click();
      await page.waitForFunction(() => window.fixture.calls.some((call) => call[0] === "checkForUpdates"));
      await page.waitForFunction(() => !document.querySelector(".update-actions button:disabled"));
      assert.equal((await calls("checkForUpdates")).length, 1);
      await check.click();
      await page.waitForFunction(() => window.fixture.calls.filter((call) => call[0] === "checkForUpdates").length === 2 && !document.querySelector(".update-actions button:disabled"));
      assert.equal(await install.count(), 1);
      assert.equal(await check.count(), 1);
      assert.deepEqual(await calls("installUpdate"), []);
      await install.click();
      await page.waitForFunction(() => window.fixture.calls.some((call) => call[0] === "installUpdate"));
      assert.equal((await calls("installUpdate")).length, 1);
      assert.equal(await page.getByRole("alert").count(), 0);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

async function collectionAction(page, name, card = page.locator(".collection-card")) {
  await card.getByRole("button", { name: /^Actions for / }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function screenshot(page, name) {
  if (process.env.CONNECTOR_UX_SHOTS) await page.screenshot({ path: `${process.env.CONNECTOR_UX_SHOTS}/${name}.png`, fullPage: true });
}

const collection = (overrides = {}) => ({
  id: "c-notes", name: "Notes", root: "/disposable/a/very/long/path/that/should/never/push/the/layout/wider/than/the/window/Notes",
  mode: "local", origin: "local", log: "none", state: "ready", notices: [], ...overrides
});

for (const theme of ["light", "dark"]) {
  test(`desktop parity: home apps, collection search and overflow in ${theme}`, async () => {
    const { page, errors, calls } = await desktop({
      collections: [collection(), collection({ id: "c-work", name: "Work" })],
      apps: [
        { id: "editor", name: "Editor", distribution: "web", homepage: "https://editor.mdbase.dev/", icon: "https://editor.mdbase.dev/icon.svg", collections: [{ id: "c-notes", name: "Notes" }] },
        { id: "board", name: "Board", distribution: "web", homepage: "https://board.example/", icon: "https://board.example/icon.png", collections: [] }
      ]
    });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      const current = nav(page, "Home");
      for (let attempt = 0; attempt < 40 && !await current.evaluate(element => element === document.activeElement); attempt++) await page.keyboard.press("Tab");
      assert.equal(await current.evaluate(element => element === document.activeElement), true);
      const selection = await current.evaluate(element => {
        const style = getComputedStyle(element);
        return { border: style.borderLeftWidth, shadow: style.boxShadow, before: getComputedStyle(element, "::before").content,
          background: style.backgroundColor, outline: style.outlineStyle };
      });
      assert.equal(selection.border, "0px");
      assert.equal(selection.shadow, "none");
      assert.equal(selection.before, "none");
      assert.notEqual(selection.background, "rgba(0, 0, 0, 0)");
      assert.equal(selection.outline, "solid");
      assert.equal(await page.getByRole("heading", { name: "Home", exact: true }).count(), 1);
      const yours = page.getByRole("region", { name: "Your apps" });
      await yours.getByText("Editor", { exact: true }).waitFor();
      // Official apps draw their bundled mark; others load their manifest icon and fall back to a letter when it fails.
      assert.equal(await yours.locator(".app-tile").filter({ hasText: "Editor" }).locator(".app-mark.is-bundled svg").count(), 1);
      await yours.locator(".app-tile").filter({ hasText: "Board" }).locator(".app-mark[data-tone]").filter({ hasText: "B" }).waitFor();
      assert.equal(await page.locator("img.app-mark").count(), 0);
      assert.deepEqual(await page.getByRole("region", { name: "More apps from mdbase" }).locator(".app-tile strong").allTextContents(),
        ["Reader", "Writer", "Journal", "TaskNotes"]);
      assert.equal(await page.locator(".mcp-connect-row").getByText("Claude, ChatGPT & Codex", { exact: true }).count(), 1);
      assert.equal(await page.locator(".mcp-connect-row").getByText("https://mcp.mdbase.dev/mcp", { exact: true }).count(), 1);
      assert.equal(await page.getByRole("link", { name: /^Notes .*Editor$/ }).count(), 1);
      await screenshot(page, `parity-home-${theme}`);
      await yours.getByRole("button", { name: "Open Editor" }).click();
      await page.waitForFunction(() => window.fixture.calls.some(call => call[0] === "openApp"));
      assert.deepEqual(await calls("openApp"), [["https://editor.mdbase.dev/"]]);
      await page.getByRole("link", { name: /^Work / }).click();
      await page.getByRole("heading", { name: "Collections", exact: true }).waitFor();
      for (const name of ["Collections", "Apps", "Activity", "Settings"]) {
        await nav(page, name).click();
        await page.getByRole("heading", { name, exact: true }).waitFor();
      }
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Commands" });
      await palette.getByText("Commands", { exact: true }).last().waitFor();
      assert.ok((await palette.locator(".mdbase-command-results").boundingBox()).height > 152, "palette opens with its results already laid out");
      await palette.getByRole("combobox").fill("Work");
      await palette.getByRole("option", { name: /Work/ }).waitFor();
      await screenshot(page, `parity-palette-${theme}`);
      await page.keyboard.press("Enter");
      assert.deepEqual(await calls("openCollectionFolder"), [["c-work"]]);
      await palette.waitFor({ state: "detached" });
      await page.keyboard.press("?");
      const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      await help.waitFor();
      assert.equal(new Set(await help.locator("dd").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().x))).size, 1);
      await screenshot(page, `parity-shortcuts-${theme}`);
      await page.getByRole("tooltip").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("tooltip").waitFor({ state: "detached" });
      assert.equal(await help.isVisible(), true);
      await page.keyboard.press("Escape");
      await help.waitFor({ state: "detached" });
      await nav(page, "Collections").click();
      const card = page.locator(".collection-card").filter({ has: page.getByRole("heading", { name: "Notes", exact: true }) });
      assert.equal(await card.getByRole("button").count(), 1);
      const trigger = card.getByRole("button", { name: "Actions for Notes" });
      await screenshot(page, `parity-collections-${theme}`);
      await trigger.click();
      const menu = page.getByRole("menu", { name: "Notes" });
      await menu.getByRole("menuitem", { name: "Open folder", exact: true }).waitFor();
      await screenshot(page, `parity-menu-${theme}`);
      await page.keyboard.press("Escape");
      assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
      await collectionAction(page, "Pause", card);
      assert.deepEqual(await calls("setCollectionEnabled"), [["c-notes", false]]);
      await collectionAction(page, "Remove", card);
      const confirm = page.getByRole("dialog", { name: /^Remove Notes/ });
      assert.deepEqual(await calls("removeCollection"), []);
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await confirm.waitFor({ state: "hidden" });
      assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
      await collectionAction(page, "Remove", card);
      await confirm.getByRole("button", { name: "Remove", exact: true }).click();
      await page.getByText("Notes was removed. Its files were not touched.", { exact: true }).waitFor();
      assert.deepEqual(await calls("removeCollection"), [["c-notes"]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test("removal waits for the daemon and reports a failure without removing the row", async () => {
  const { page, errors } = await desktop({ collections: [collection()] });
  try {
    await nav(page, "Collections").click();
    await page.evaluate(() => {
      window.mdbaseConnect.removeCollection = () => new Promise((_resolve, reject) => {
        window.fixture.rejectRemoval = () => reject(new Error("The collection could not be removed."));
      });
    });
    await collectionAction(page, "Remove");
    const dialog = page.getByRole("dialog", { name: /^Remove Notes/ });
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await dialog.getByRole("button", { name: "Removing…", exact: true }).waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isDisabled(), true);
    assert.equal(await page.locator(".collection-card").count(), 1);
    await page.evaluate(() => window.fixture.rejectRemoval());
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("alert").filter({ hasText: "The collection could not be removed." }).waitFor();
    assert.equal(await page.locator(".collection-card").count(), 1);
    assert.equal(await page.getByText("Notes was removed. Its files were not touched.", { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("ready synced collections do not offer the unavailable turn-off action", async () => {
  const { page, errors } = await desktop({ signedIn: true, collections: [collection({ mode: "synced", log: "hosted", sync: { pending: 0, holds: 0, unresolved: 0, connection: "online" } })] });
  try {
    await nav(page, "Collections").click();
    await page.locator(".collection-card").waitFor();
    await page.getByRole("button", { name: "Actions for Notes" }).click();
    assert.equal(await page.getByRole("menuitem", { name: "Turn off sync" }).count(), 0);
    assert.equal(await page.getByRole("menuitem", { name: "Turn on sync" }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

const entry = (overrides = {}) => ({
  grant: "g1", collection: "c-notes", app_id: "reader", app_name: "Reader", client_pk: "pk", capabilities: ["read", "write"],
  state: "active", first_seen_ms: Date.now(), acknowledged: true, ...overrides
});

for (const theme of ["light", "dark"]) {
  test(`W25 two-line collection slots and shared disclosures in ${theme}`, async () => {
    const { page, errors } = await desktop({
      collections: [collection(), collection({ id: "c-team", name: "Team library", mode: "synced", sync: { pending: 0, holds: 0, unresolved: 0, connection: "online" } })],
      access: [entry()]
    });
    try {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      for (const width of [1440, 820]) {
        await page.setViewportSize({ width, height: width === 820 ? 580 : 900 });
        await nav(page, "Collections").click();
        const geometry = await page.locator(".collection-card").evaluateAll(rows => rows.map(row => {
          const name = row.querySelector("h3").getBoundingClientRect();
          const path = row.querySelector(".collection-card-main code").getBoundingClientRect();
          const status = row.querySelector(".collection-card-status").getBoundingClientRect();
          const menu = row.querySelector(".collection-menu-trigger").getBoundingClientRect();
          return { height: row.getBoundingClientRect().height, nameY: name.y - row.getBoundingClientRect().y, pathX: path.x, pathY: path.y - row.getBoundingClientRect().y, nameX: name.x, statusX: status.x, menuX: menu.x };
        }));
        assert.equal(geometry[0].statusX, geometry[1].statusX);
        assert.equal(geometry[0].menuX, geometry[1].menuX);
        assert.equal(geometry[0].nameX, geometry[0].pathX);
        assert.ok(geometry[0].pathY > geometry[0].nameY);
        assert.ok(geometry.every(row => row.height < 80));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await screenshot(page, `w25-collections-${width}-${theme}`);
      }
      await nav(page, "Apps").click();
      const summary = page.locator(".application-grant-group > summary");
      assert.equal(await summary.locator("b:not(.new-access)").count(), 0);
      assert.equal(await summary.evaluate(element => getComputedStyle(element, "::after").rotate), "-45deg");
      await summary.click();
      await page.waitForFunction(() => getComputedStyle(document.querySelector(".application-grant-group > summary"), "::after").rotate === "45deg");
      await screenshot(page, `w25-apps-${theme}`);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test("W25 growing lists filter, return focus to their results and advertise only available filters", async () => {
  const { page, errors, calls } = await desktop({
    collections: Array.from({ length: 12 }, (_, index) => collection({ id: `c-${index}`, name: `Collection ${index}` })),
    access: [...Array.from({ length: 12 }, (_, index) => entry({ grant: `g-${index}`, app_id: `app-${index}`, app_name: `App ${index}` })), entry({ grant: "pending", app_name: "Reader", state: "pending_approval" })],
    devices: [{ collection: "c-0", device: "d-laptop", name: "Laptop", kind: "desktop", sas: "012345" }],
    activity: Array.from({ length: 12 }, (_, index) => ({ at_ms: Date.now() - index * 1000, kind: "collection_added", collection_name: `Collection ${index}` }))
  });
  try {
    for (const [route, label, rows, query] of [
      ["Collections", "Filter collections", ".collection-card", "Collection 11"],
      ["Apps", "Filter apps", ".application-grant-group", "App 11"],
      ["Activity", "Filter activity", ".activity-list > li", "Collection 11"]
    ]) {
      await nav(page, route).click();
      await page.keyboard.press("?");
      const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      await help.getByText("Filter the current list", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await help.waitFor({ state: "hidden" });
      await page.keyboard.press("/");
      const filter = page.getByRole("searchbox", { name: label });
      assert.equal(await filter.getAttribute("class"), "mdbase-field");
      assert.equal(await filter.evaluate(element => element === document.activeElement), true);
      for (const key of ["ArrowDown", "Enter"]) {
        await filter.fill(query);
        assert.equal(await page.locator(rows).count(), 1);
        await page.keyboard.press(key);
        assert.equal(await page.locator(rows).first().evaluate(element => element.contains(document.activeElement)), true);
        await page.keyboard.press("/");
      }
      await filter.fill("no matching result");
      assert.equal(await page.locator(rows).count(), 0);
      await page.keyboard.press("Escape");
      assert.equal(await filter.inputValue(), "");
      assert.equal(await filter.evaluate(element => element === document.activeElement), true);
      await page.keyboard.press("Escape");
      assert.equal(await page.locator(rows).first().evaluate(element => element.contains(document.activeElement)), true);
      await page.keyboard.press("j");
      assert.equal(await filter.inputValue(), "");
      await screenshot(page, `w25-filter-${route}`);
    }
    assert.deepEqual(await calls("approveAccess"), []);
    assert.deepEqual(await calls("approveDevice"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("shared keyboard shortcuts navigate, filter and move list focus without approving", async () => {
  const { page, errors, calls } = await desktop({ collections: Array.from({ length: 14 }, (_, index) => collection({ id: `c-${index}`, name: `Notes ${String(index).padStart(2, "0")}` })) });
  try {
    await page.keyboard.press("g");
    await page.keyboard.press("c");
    await page.getByRole("heading", { name: "Collections", exact: true }).waitFor();
    await page.keyboard.press("j");
    assert.equal(await page.locator(".collection-card").nth(0).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("j");
    assert.equal(await page.locator(".collection-card").nth(1).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("k");
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Commands", exact: true });
    await palette.waitFor();
    assert.equal(await palette.locator(".mdbase-command-group").first().innerText(), "Notes 00");
    assert.match(await palette.getByRole("option").first().innerText(), /Notes 00/);
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "hidden" });
    assert.equal(await page.locator(".collection-card").nth(0).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.getByRole("menu", { name: "Notes 00" }).waitFor();
    assert.equal(await page.getByRole("menuitem", { name: "Open folder", exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Escape");
    await page.getByRole("menu").waitFor({ state: "hidden" });
    await page.keyboard.press("/");
    const filter = page.getByRole("searchbox", { name: "Filter collections" });
    assert.equal(await filter.evaluate(element => element === document.activeElement), true);
    await filter.fill("Notes 13");
    assert.equal(await page.locator(".collection-card").count(), 1);
    await page.keyboard.type("ga?/");
    assert.equal(await page.getByRole("heading", { name: "Collections", exact: true }).count(), 1);
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await filter.inputValue(), "");
    assert.equal(await filter.evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".collection-card").first().evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("j");
    assert.equal(await page.locator(".collection-card").nth(1).evaluate(element => element === document.activeElement), true);
    assert.equal(await filter.inputValue(), "");
    await page.keyboard.press("g");
    await page.keyboard.press("a");
    await page.getByRole("heading", { name: "Apps", exact: true }).waitFor();
    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await page.keyboard.press("g");
    await page.keyboard.press("l");
    await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
    await page.keyboard.press("?");
    const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await help.waitFor();
    assert.match(await help.innerText(), /G C/);
    assert.match(await help.innerText(), /G A/);
    assert.match(await help.innerText(), /G S/);
    assert.match(await help.innerText(), /G L/);
    assert.equal(await help.getByText("Filter the current list", { exact: true }).count(), 0);
    await page.keyboard.press("g");
    await page.keyboard.press("c");
    assert.equal(await page.getByRole("heading", { name: "Activity", exact: true }).count(), 1);
    await page.keyboard.press("Escape");
    await help.waitFor({ state: "hidden" });
    await page.keyboard.press("Control+/");
    await help.waitFor();
    assert.deepEqual(await calls("approveAccess"), []);
    assert.deepEqual(await calls("approveDevice"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

for (const theme of ["light", "dark"]) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`round 9 focused collection leads and opens from its palette group ${viewport.width} ${theme}`, async () => {
      const { page, errors, calls } = await desktop({ collections: [collection({ id: "first", name: "First notes" }), collection({ id: "second", name: "Second notes" })] });
      try {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: theme });
        await page.keyboard.press("g"); await page.keyboard.press("c");
        await page.getByRole("heading", { name: "Collections", exact: true }).waitFor();
        await page.keyboard.press("j"); await page.keyboard.press("j");
        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Commands", exact: true });
        await palette.waitFor();
        assert.equal(await palette.locator(".mdbase-command-group").first().innerText(), "Second notes");
        assert.match(await palette.getByRole("option").first().innerText(), /Second notes/);
        await page.keyboard.press("Enter");
        await palette.waitFor({ state: "hidden" });
        assert.deepEqual(await calls("openCollectionFolder"), [["second"]]);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
    test(`W19 palette reviews pending approvals at ${viewport.width} in ${theme}`, async () => {
      const { page, errors, calls } = await desktop({
        collections: [collection()],
        access: [entry({ state: "pending_approval", fingerprint: "abcd1234" })],
        devices: [{ collection: "c-notes", device: "d-laptop", name: "Laptop", kind: "desktop", sas: "012345" }]
      });
      try {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: theme });
        assert.equal(await page.locator(".mdbase-motion-keys-first").count(), 0);
        assert.equal(await page.locator(".product-brand-mark").first().evaluate(element => getComputedStyle(element.querySelector("rect")).opacity), "1");
        for (const [name, route, command] of [["Reader", "Apps", "approval:g1"], ["Laptop", "Collections", "device:c-notes/d-laptop"]]) {
          await page.keyboard.press("Control+k");
          const palette = page.getByRole("dialog", { name: "Commands" });
          await palette.getByRole("option", { name: new RegExp(`Review ${name}`) }).waitFor();
          assert.match(await palette.getByRole("option").first().innerText(), /Review Reader/);
          await palette.evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
          assert.equal(await palette.getByRole("option").first().evaluate(element => {
            const bounds = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
          }), true);
          await screenshot(page, `w25-palette-first-${viewport.width}-${theme}`);
          await palette.getByRole("combobox").fill(name);
          await palette.evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
          await screenshot(page, `w19-palette-${name}-${viewport.width}-${theme}`);
          await page.keyboard.press("Enter");
          await palette.waitFor({ state: "hidden" });
          await page.getByRole("heading", { name: route, exact: true }).waitFor();
          await page.waitForFunction(command => document.activeElement?.getAttribute("data-command") === command, command);
          const prompt = page.locator(".approval-prompt").filter({ hasText: name });
          await prompt.getByRole("button", { name: name === "Reader" ? "Approve…" : "Allow", exact: true }).waitFor();
          await screenshot(page, `w19-review-${name}-${viewport.width}-${theme}`);
          assert.deepEqual(await calls("approveAccess"), []);
          assert.deepEqual(await calls("approveDevice"), []);
          assert.deepEqual(await calls("denyAccess"), []);
          assert.deepEqual(await calls("rejectDevice"), []);
        }
        await page.keyboard.press("Control+k");
        await page.keyboard.press("Control+k");
        await page.getByRole("dialog", { name: "Commands" }).waitFor({ state: "hidden" });
        assert.equal(await page.locator(".approval-prompt").evaluate(element => element === document.activeElement), true);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
  }
}

test("a window hidden to the tray makes no daemon calls; showing it refreshes once and polling resumes", async () => {
  const { page, errors } = await desktop({ collections: [collection()] });
  const counts = () => page.evaluate(() => ({ ...window.fixture.counts }));
  const polled = ["status", "listAccess", "listPendingDevices", "listApps"];
  try {
    await page.clock.runFor(5_000);
    await page.evaluate(() => window.fixture.setVisibility("hidden"));
    const hidden = await counts();
    await page.clock.runFor(120_000);
    assert.deepEqual(await counts(), hidden);
    await page.evaluate(() => window.fixture.setVisibility("visible"));
    const shown = await counts();
    for (const name of polled) assert.equal(shown[name] - hidden[name], 1, `${name} once on showing`);
    await page.clock.runFor(5_000);
    const resumed = await counts();
    for (const name of ["status", "listAccess", "listPendingDevices"]) assert.equal(resumed[name] - shown[name], 1, `${name} resumed`);
    for (const name of ["listCollections", "getSettings", "getLaunchAtLogin", "listActivity"]) assert.equal(resumed[name], undefined, `${name} was not needed on Home`);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("slow device approval reads never overlap or delay the connection and collection snapshots", async () => {
  const { page, errors } = await desktop({ collections: [collection()], delayDevices: true });
  try {
    await nav(page, "Collections").click();
    await page.getByRole("heading", { name: "Notes", exact: true }).waitFor();
    await page.evaluate(() => {
      window.fixture.collections[0].name = "Renamed notes";
      window.fixture.devices = [{ collection: "c-notes", device: "d1", name: "Laptop", kind: "desktop" }];
    });
    await page.clock.runFor(15_000);
    await page.getByRole("heading", { name: "Renamed notes", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.fixture.counts.listPendingDevices), 1);
    await page.evaluate(() => window.fixture.releaseDevices());
    await page.locator(".approval-prompt").filter({ hasText: "Laptop" }).waitFor();
    await page.clock.runFor(5_000);
    assert.equal(await page.evaluate(() => window.fixture.counts.listPendingDevices), 2);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

for (const theme of ["light", "dark"]) {
  test(`large collection lists stay bounded and searchable by keyboard in ${theme}`, async () => {
    const collections = Array.from({ length: 1000 }, (_, index) =>
      collection({ id: `c-${index}`, name: `Notes ${String(index).padStart(3, "0")}`, mode: "synced" }));
    const { page, errors } = await desktop({ collections });
    try {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      assert.equal(await page.locator(".home-collections li").count(), 12);
      const all = page.getByRole("button", { name: "View all collections" });
      await all.focus();
      await page.keyboard.press("Enter");
      await page.getByText("Page 1 of 25", { exact: true }).waitFor();
      assert.equal(await page.locator(".collection-card").count(), 40);
      await page.waitForFunction(() => window.fixture.counts.collectionModeStatus > 0);
      assert.ok(await page.evaluate(() => window.fixture.counts.collectionModeStatus < 40), "offscreen cards do not spawn mode-status reads");
      const next = page.getByRole("button", { name: "Next page" });
      await next.focus();
      await page.keyboard.press("Enter");
      const focused = page.locator(".collection-card:focus");
      assert.match(await focused.innerText(), /Notes 040/);
      assert.notEqual(await focused.evaluate(element => getComputedStyle(element).outlineStyle), "none");
      const filter = page.getByRole("searchbox", { name: "Filter collections" });
      await filter.fill("Notes 999");
      assert.equal(await page.locator(".collection-card").count(), 1);
      await page.getByRole("heading", { name: "Notes 999" }).waitFor();
      await filter.fill("not a match");
      await page.getByRole("status").filter({ hasText: "No collections match your filter." }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test("collection filters and the open command palette follow daemon renames", async () => {
  const { page, errors, calls } = await desktop({
    collections: Array.from({ length: 12 }, (_, index) =>
      collection({ id: `c-${index}`, name: `Notes ${index}`, root: `/disposable/notes-${index}` }))
  });
  try {
    await nav(page, "Collections").click();
    const filter = page.getByRole("searchbox", { name: "Filter collections" });
    await filter.fill("/disposable/notes-8");
    const card = page.locator(".collection-card");
    await card.getByRole("heading", { name: "Notes 8", exact: true }).waitFor();
    await page.evaluate(() => { window.fixture.collections[8].root = "/disposable/relocated"; });
    await page.clock.runFor(5_000);
    await page.getByText("No collections match your filter.", { exact: true }).waitFor();
    await filter.fill("/DISPOSABLE/RELOCATED");
    await card.getByRole("heading", { name: "Notes 8", exact: true }).waitFor();

    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Commands", exact: true });
    const query = palette.getByRole("combobox");
    await query.fill("relocated");
    await palette.getByRole("option").filter({ hasText: "Notes 8" }).waitFor();
    await page.evaluate(() => { window.fixture.collections[8].name = "Renamed notes"; });
    await page.clock.runFor(5_000);
    await palette.getByRole("option").filter({ hasText: "Renamed notes" }).waitFor();
    await query.press("Enter");
    assert.deepEqual(await calls("openCollectionFolder"), [["c-8"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("the mark builds only during sign-in and reduced motion stays static", async () => {
  const { page, errors } = await desktop({ signedIn: false });
  try {
    assert.equal(await page.locator(".mdbase-motion-keys-first").count(), 1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await page.locator(".mdbase-motion-keys-first rect").evaluateAll(elements => elements.every(element => getComputedStyle(element).animationName === "none")), true);
    await page.evaluate(() => { window.fixture.account.configured = true; });
    await page.clock.runFor(5_000);
    assert.equal(await page.locator(".mdbase-motion-keys-first").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

for (const theme of ["light", "dark"]) {
  for (const viewport of [{ width: 1060, height: 720 }, { width: 820, height: 580 }]) {
    test(`desktop finish: surfaces, locations and approvals at ${viewport.width} in ${theme}`, async () => {
      const { page, errors, calls } = await desktop({
        collections: [collection()],
        access: [entry({ state: "pending_approval", fingerprint: "abcd1234" })],
        devices: [{ collection: "c-notes", device: "d-laptop", name: "Laptop", kind: "desktop", sas: "012345" }]
      });
      try {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await page.evaluate(() => { window.fixture.account.computerName = "Studio workstation"; });
        await page.clock.runFor(5_000);
        const surfaces = await page.evaluate(() => ({
          sidebar: getComputedStyle(document.querySelector(".product-sidebar")).backgroundColor,
          canvas: getComputedStyle(document.querySelector("main")).backgroundColor,
          border: getComputedStyle(document.querySelector(".product-sidebar")).borderRightWidth
        }));
        assert.notEqual(surfaces.sidebar, surfaces.canvas);
        assert.equal(surfaces.border, "1px");
        for (const [control, heading] of [[page.getByRole("link", { name: /^Notes / }), "Collections"], [page.getByRole("button", { name: "Review", exact: true }), "Apps"]]) {
          await control.focus();
          await page.keyboard.press("Enter");
          await page.getByRole("heading", { name: heading, exact: true }).waitFor();
          await nav(page, "Home").click();
        }
        await screenshot(page, `finish-home-${viewport.width}-${theme}`);
        for (const route of ["Collections", "Apps"]) {
          await nav(page, route).click();
          const prompt = page.locator(".approval-prompt");
          await prompt.waitFor();
          const layout = await prompt.evaluate(element => {
            const identity = element.querySelector(".grant-identity").getBoundingClientRect();
            const actions = element.querySelector(".decision-actions").getBoundingClientRect();
            const buttons = [...element.querySelectorAll("button")].map(button => button.getBoundingClientRect().toJSON());
            return { identity: identity.toJSON(), actions: actions.toJSON(), buttons };
          });
          assert.ok(Math.abs(layout.identity.width - layout.actions.width) < 1);
          assert.ok(layout.actions.top >= layout.identity.bottom);
          assert.equal(layout.buttons.length, 2);
          assert.ok(Math.abs(layout.buttons[0].top - layout.buttons[1].top) < 1);
          assert.ok(layout.buttons.every(button => button.width < 160));
          assert.ok(Math.abs(layout.buttons[1].right - layout.actions.right) < 1);
          assert.equal(await page.evaluate(() => document.querySelector("main").scrollWidth > document.querySelector("main").clientWidth), false);
          if (route === "Collections") {
            const card = page.locator(".collection-card");
            await card.getByRole("img", { name: "Studio workstation", exact: true }).waitFor();
            assert.equal(await card.locator(".collection-card-main > svg").count(), 1);
            assert.equal(await card.locator(".collection-card-main > .status-glyph").count(), 0);
            assert.equal(await card.locator(".collection-card-main code").first().innerText(), collection().root);
          }
          await screenshot(page, `finish-${route.toLowerCase()}-${viewport.width}-${theme}`);
        }
        assert.deepEqual(await calls("approveAccess"), []);
        assert.deepEqual(await calls("approveDevice"), []);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
  }
}

test("app approval remains pending until acknowledged and a failure never claims access", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()], access: [entry({ state: "pending_approval" })] });
  try {
    await nav(page, "Apps").click();
    const prompt = page.locator(".approval-prompt");
    await page.evaluate(() => {
      window.mdbaseConnect.approveAccess = grant => new Promise((resolve, reject) => {
        window.fixture.calls.push(["approveAccess", grant]);
        window.fixture.finishApproval = () => { window.fixture.access = [{ ...window.fixture.access[0], state: "active" }]; resolve(null); };
        window.fixture.failApproval = () => reject(new Error("Approval could not be recorded."));
      });
    });
    assert.deepEqual(await calls("approveAccess"), []);
    await prompt.getByRole("button", { name: "Approve…" }).click();
    await page.waitForFunction(() => typeof window.fixture.failApproval === "function");
    assert.equal(await prompt.getByRole("button", { name: "Approve…" }).isDisabled(), true);
    assert.equal(await prompt.getByRole("button", { name: "Decline" }).isDisabled(), true);
    assert.equal(await page.getByText("Reader can now use Notes.", { exact: true }).count(), 0);
    assert.equal(await page.locator(".application-grant-group").count(), 0);
    await page.evaluate(() => window.fixture.failApproval());
    await page.getByRole("alert").filter({ hasText: "Approval could not be recorded." }).waitFor();
    assert.equal(await prompt.isVisible(), true);
    assert.equal(await page.getByText("Reader can now use Notes.", { exact: true }).count(), 0);
    await prompt.getByRole("button", { name: "Approve…" }).click();
    await page.waitForFunction(() => window.fixture.calls.filter(call => call[0] === "approveAccess").length === 2);
    await page.evaluate(() => window.fixture.finishApproval());
    await page.getByText("Reader can now use Notes.", { exact: true }).waitFor();
    await prompt.waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("adding a collection asks for sign-in first; one sign-in survives navigation and approval needs no restart", async () => {
  const { page, errors, calls } = await desktop({ signedIn: false });
  try {
    await nav(page, "Collections").click();
    await page.getByRole("button", { name: "Add existing", exact: true }).click();
    await page.getByText("Sign in first, then add your collection.", { exact: true }).waitFor();
    assert.equal((await calls("addCollection")).length, 0);
    await page.getByRole("button", { name: "Sign in with your browser" }).click();
    await page.getByText("Waiting for browser approval", { exact: true }).waitFor();
    await nav(page, "Settings").click();
    await screenshot(page, "sign-in-navigation");
    assert.equal(await page.getByText("Waiting for browser approval", { exact: true }).isVisible(), true);
    await page.evaluate(() => { window.fixture.account = { configured: true, serverUrl: "https://connect.example.test", online: true, pairing: null, lastError: null }; });
    await page.clock.runFor(5_000);
    await nav(page, "Collections").click();
    await page.getByRole("button", { name: "Sign in with your browser" }).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Add existing", exact: true }).click();
    assert.equal((await calls("signIn")).length, 1);
    assert.equal((await calls("addCollection")).length, 1);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("adding a folder finds it beyond the current filter and offers sync without enabling it", async () => {
  const collections = Array.from({ length: 41 }, (_, i) => collection({ id: String(i), name: `Area ${i}` }));
  const { page, errors, calls } = await desktop({ collections });
  try {
    await nav(page, "Collections").click();
    const filter = page.getByRole("searchbox", { name: "Filter collections" });
    await filter.fill("Area 2");
    await page.evaluate((added) => {
      window.mdbaseConnect.addCollection = async () => {
        window.fixture.collections.push(added);
        return added;
      };
    }, collection());
    await page.getByRole("button", { name: "Add existing", exact: true }).click();
    const card = page.locator('.collection-card[data-command="collection:c-notes"]');
    await card.waitFor();
    assert.equal(await filter.inputValue(), "");
    assert.equal(await card.evaluate(element => element === document.activeElement), true);
    await card.getByRole("button", { name: "Turn on sync" }).click();
    await page.getByRole("dialog", { name: "Turn on sync for Notes" }).waitFor();
    assert.deepEqual(await calls("enableSync"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a failed sign-in shows the daemon's reason and offers a fresh one", async () => {
  const { page, errors } = await desktop({ signedIn: false });
  try {
    await page.getByRole("button", { name: "Sign in with your browser" }).click();
    await page.getByText("Waiting for browser approval", { exact: true }).waitFor();
    await page.evaluate(() => { window.fixture.account = { ...window.fixture.account, pairing: null, lastError: "sign_in_expired" }; });
    await page.clock.runFor(5_000);
    await page.getByText("The sign-in request expired. Start again.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Sign in with your browser" }).click();
    await page.getByText("Waiting for browser approval", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("create needs a name and a location, and sends both", async () => {
  const { page, errors, calls } = await desktop();
  try {
    await nav(page, "Collections").click();
    await page.getByRole("button", { name: "Create", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: "Create collection" });
    await dialog.getByLabel("Collection name").fill("[test] Workouts");
    assert.equal(await submit.isDisabled(), true, "no location chosen yet");
    const picker = dialog.locator(".folder-picker");
    await picker.click();
    await picker.getByText("/disposable/parent", { exact: true }).waitFor();
    await submit.click();
    await page.getByText("[test] Workouts was created.", { exact: true }).waitFor();
    assert.deepEqual(await calls("createCollection"), [[{ parent: "/disposable/parent", name: "[test] Workouts" }]]);
    await nav(page, "Settings").click();
    assert.equal(await page.getByText("[test] Workouts was created.", { exact: true }).count(), 0, "confirmations do not follow you to other views");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("turning on sync offers private only as an advanced choice and removal is confirmed; long paths stay inside the minimum window", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await page.setViewportSize({ width: 820, height: 580 });
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card").filter({ hasText: "Notes" });
    await card.locator(".collection-card-status").getByText("Ready", { exact: true }).waitFor();
    assert.equal(await card.locator(".collection-card-status small").innerText(), "On this computer only");
    await screenshot(page, "collections-minimum");
    assert.equal(await page.locator(".content").evaluate((element) => element.scrollWidth > element.clientWidth), false);
    await collectionAction(page, "Turn on sync", card);
    const dialog = page.getByRole("dialog");
    const encrypt = dialog.getByRole("checkbox", { name: "Encrypt end to end so mdbase cannot read it" });
    assert.equal(await encrypt.isVisible(), false, "private sync is behind Advanced");
    await dialog.getByText("Advanced", { exact: true }).click();
    assert.equal(await encrypt.isChecked(), false, "a cloud copy is the default");
    await encrypt.check();
    await dialog.getByRole("button", { name: "Turn on sync" }).click();
    await page.getByText("Private sync is on for Notes. Files already in the folder upload in the background.", { exact: true }).waitFor();
    assert.deepEqual(await calls("enableSync"), [["c-notes", "private"]]);
    await collectionAction(page, "Remove", card);
    const confirmation = page.getByRole("dialog", { name: /^Remove / });
    await confirmation.getByText(/^Remove Notes from mdbase/).waitFor();
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(await calls("removeCollection"), [], "cancelling the confirmation keeps the collection");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("synced collections choose which files sync; local-only ones do not offer it", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection({ mode: "synced" }), collection({ id: "c-local", name: "Local", root: "/disposable/Local" })] });
  try {
    await page.evaluate(() => { window.fixture.syncFiles = { include: ["image", "pdf", "other"], exclude: ["Archive"], max_size: 50_000_000 }; });
    await nav(page, "Collections").click();
    const local = page.locator(".collection-card").filter({ hasText: "Local" });
    await local.getByRole("button", { name: /^Actions for / }).click();
    assert.equal(await page.getByRole("menuitem", { name: "Synced files", exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    const card = page.locator(".collection-card").filter({ hasText: "Notes" });
    await collectionAction(page, "Synced files", card);
    const panel = card.locator(".sync-files");
    const video = panel.getByRole("checkbox", { name: "Video", exact: true });
    await video.waitFor();
    assert.equal(await video.isChecked(), false);
    assert.equal(await panel.getByRole("checkbox", { name: "Images", exact: true }).isChecked(), true);
    assert.equal(await panel.getByRole("textbox").inputValue(), "Archive");
    const size = panel.getByRole("spinbutton", { name: "Size limit in megabytes" });
    assert.equal(await size.inputValue(), "50");
    await screenshot(page, "synced-files");
    assert.equal(await panel.getByRole("button", { name: "Save" }).isDisabled(), false);
    await video.check();
    await panel.getByRole("checkbox", { name: "PDFs", exact: true }).uncheck();
    await panel.getByRole("textbox").fill("Archive\n  Recordings/Raw \n\n");
    await size.fill("");
    assert.equal(await panel.getByRole("button", { name: "Save" }).isDisabled(), true, "an empty size limit cannot be saved");
    await panel.getByRole("checkbox", { name: "Leave out files larger than" }).uncheck();
    await panel.getByRole("button", { name: "Save" }).click();
    await page.getByText("File sync settings for Notes were saved.", { exact: true }).waitFor();
    assert.deepEqual(await calls("setSyncFiles"), [["c-notes", { include: ["image", "video", "other"], exclude: ["Archive", "Recordings/Raw"] }]]);
    assert.equal(await panel.count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a failed turn-on of sync is explained inside the dialog, which stays open for a retry", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card").filter({ hasText: "Notes" });
    await collectionAction(page, "Turn on sync", card);
    const dialog = page.getByRole("dialog");
    await page.evaluate(() => {
      window.fixture.failEnableSync = "Error invoking remote method 'connect:collections:sync-enable': DaemonControlError: this build has no authenticated trust for synced collections";
    });
    await dialog.getByRole("button", { name: "Turn on sync" }).click();
    const alert = dialog.getByRole("alert");
    await alert.waitFor();
    assert.match(await alert.innerText(), /^This version of mdbase can't turn on sync\. Update mdbase, then try again\. The folder and its files are unchanged\.$/);
    assert.equal(await dialog.isVisible(), true);
    await dialog.getByRole("button", { name: "Turn on sync" }).click();
    await page.getByText("Sync is on for Notes. Files already in the folder upload in the background.", { exact: true }).waitFor();
    await dialog.waitFor({ state: "detached" });
    assert.equal((await calls("enableSync")).length, 2);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

for (const theme of ["light", "dark"]) {
  test(`paused source recovery is visible and historical details stay collapsed in ${theme}`, async () => {
    const { page, errors, calls } = await desktop({ collections: [collection({ state: "paused", notices: [
      { code: "resource_ingest_deferred", path: "mdbase.yaml", message: "Awaiting resource ingestion at the last failure." },
      { code: "resource_ingest_deferred", path: "_types/note.md", message: "Awaiting resource ingestion at the last failure." },
      { code: "resource_ingest_paths_omitted", message: "2 more paths were omitted." },
      { code: "sync_unreachable", message: "The sync service is unavailable." }
    ] })] });
    try {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.setViewportSize({ width: 430, height: 760 });
      await page.clock.runFor(500);
      await page.keyboard.press("g"); await page.keyboard.press("c");
      const card = page.locator(".collection-card");
      const resume = card.getByRole("button", { name: "Resume", exact: true });
      await resume.waitFor();
      await page.clock.runFor(500);
      assert.equal(await resume.isEnabled(), true);
      assert.equal(await card.getByText("Resume this collection to check its files before turning on sync.").isVisible(), true);
      assert.equal(await card.getByText("The sync service is unavailable.").isVisible(), true);
      assert.equal(await card.getByText("Awaiting resource ingestion at the last failure.").first().isVisible(), false);
      assert.deepEqual(await calls("setCollectionEnabled"), []);
      assert.deepEqual(await calls("enableSync"), []);
      await screenshot(page, `paused-source-${theme}`);
      await card.getByText("Technical details", { exact: true }).click();
      await page.clock.runFor(500);
      await card.getByText("From the last sync attempt, not a current file check.").waitFor();
      assert.equal(await card.locator(".collection-history li").count(), 3);
      assert.equal(await card.locator(".collection-history code").first().innerText(), "mdbase.yaml");
      const widths = await card.evaluate(element => ({ scroll: element.scrollWidth, client: element.clientWidth }));
      assert.ok(widths.scroll <= widths.client + 1, JSON.stringify(widths));
      await screenshot(page, `paused-source-details-${theme}`);
      await card.getByRole("button", { name: /^Actions for / }).click();
      await page.getByRole("menuitem", { name: "Details", exact: true }).waitFor();
      assert.equal(await page.getByRole("menuitem", { name: "Resume", exact: true }).count(), 0);
      await page.keyboard.press("Escape");
      await page.evaluate(() => {
        window.mdbaseConnect.setCollectionEnabled = async (...args) => {
          window.fixture.calls.push(["setCollectionEnabled", ...args]);
          window.fixture.collections[0].state = "ready";
        };
      });
      await resume.click();
      await resume.waitFor({ state: "detached" });
      assert.deepEqual(await calls("setCollectionEnabled"), [["c-notes", true]]);
      assert.deepEqual(await calls("enableSync"), []);
      assert.deepEqual(await calls("removeCollection"), []);
      await collectionAction(page, "Turn on sync", card);
      await page.getByRole("dialog").getByRole("button", { name: "Turn on sync", exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test("a refused source capture returns to the retained collection instead of offering another sync attempt", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await nav(page, "Collections").click();
    await collectionAction(page, "Turn on sync");
    const dialog = page.getByRole("dialog");
    await page.evaluate(() => {
      window.mdbaseConnect.enableSync = async (...args) => {
        window.fixture.calls.push(["enableSync", ...args]);
        window.fixture.collections[0].state = "paused";
        throw new Error("Source capture did not complete; the original collection remains paused. Resolve the incident or original pending outcome before resuming.");
      };
    });
    await dialog.getByRole("button", { name: "Turn on sync", exact: true }).click();
    await dialog.getByRole("button", { name: "Back to collection", exact: true }).waitFor();
    assert.match(await dialog.getByRole("alert").innerText(), /^Sync setup stopped, and the collection is paused\./);
    assert.equal(await dialog.getByRole("button", { name: "Turn on sync", exact: true }).count(), 0);
    assert.equal(await dialog.getByText("Advanced", { exact: true }).count(), 0);
    assert.deepEqual(await calls("setCollectionEnabled"), []);
    await page.waitForFunction(() => !document.querySelector('[role="dialog"] button.mdbase-button.is-primary')?.disabled);
    await screenshot(page, "source-capture-stopped");
    await dialog.getByRole("button", { name: "Back to collection", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    const resume = page.locator(".collection-card").getByRole("button", { name: "Resume", exact: true });
    await page.evaluate(() => {
      window.mdbaseConnect.setCollectionEnabled = (...args) => {
        window.fixture.calls.push(["setCollectionEnabled", ...args]);
        return new Promise((_resolve, reject) => { window.fixture.rejectResume = () => reject(new Error("The original pending change still needs attention.")); });
      };
    });
    await resume.click();
    assert.equal(await resume.isDisabled(), true);
    assert.equal((await calls("enableSync")).length, 1);
    await page.evaluate(() => window.fixture.rejectResume());
    await page.getByRole("alert").filter({ hasText: "The original pending change still needs attention." }).waitFor();
    assert.equal(await resume.isEnabled(), true);
    assert.deepEqual(await calls("setCollectionEnabled"), [["c-notes", true]]);
    assert.equal((await calls("enableSync")).length, 1);
    assert.deepEqual(await calls("removeCollection"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("turning on cloud-copy sync only needs the current collection holds", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await page.evaluate(() => {
      // The 0.2.8 daemon rejects the retired RPC if the desktop asks for it.
      window.mdbaseConnect.migrationStatus = async () => { throw new Error("unknown method migrate.status"); };
    });
    await nav(page, "Collections").click();
    await collectionAction(page, "Turn on sync");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Turn on sync" }).click({ timeout: 5_000 });
    await page.getByText("Sync is on for Notes. Files already in the folder upload in the background.", { exact: true }).waitFor();
    assert.deepEqual(await calls("enableSync"), [["c-notes", "cloud-copy"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a failed hold check can be retried without leaving sync setup", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await page.evaluate(() => { window.fixture.failHolds = "Could not read held files."; });
    await nav(page, "Collections").click();
    await collectionAction(page, "Turn on sync");
    const dialog = page.getByRole("dialog");
    const sync = dialog.getByRole("button", { name: "Turn on sync" });
    await dialog.getByRole("alert").filter({ hasText: "Could not read held files." }).waitFor();
    assert.equal(await dialog.getByText("Loading…", { exact: true }).count(), 0);
    assert.equal(await sync.isDisabled(), true);
    assert.deepEqual(await calls("enableSync"), []);
    await page.evaluate(() => { window.fixture.failHolds = null; });
    await dialog.getByRole("button", { name: "Try again", exact: true }).click();
    await sync.click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await calls("enableSync"), [["c-notes", "cloud-copy"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("held file pages work in both review surfaces and resolve the focused file in sync setup", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection({ sync: { holds: 61 } })], colorScheme: "dark" });
  try {
    await page.evaluate(holds => { window.fixture.holds = holds; }, heldFiles(61, Date.now()));
    await nav(page, "Collections").click();
    await collectionAction(page, "Review 61 files");
    const inline = page.locator(".collection-card .collection-holds");
    assert.equal(await inline.getByRole("listitem").count(), 60);
    await inline.getByRole("button", { name: "Next page" }).click();
    await inline.getByText("Inbox/plan-60.md", { exact: true }).waitFor();
    await collectionAction(page, "Hide 61 files");

    await collectionAction(page, "Turn on sync");
    const dialog = page.getByRole("dialog");
    const sync = dialog.getByRole("button", { name: "Turn on sync" });
    const pagination = dialog.getByRole("navigation", { name: "Held file pages" });
    const next = pagination.getByRole("button", { name: "Next page" });
    const target = await next.boundingBox();
    assert.ok(target.width >= 44 && target.height >= 44);
    await next.focus();
    await page.keyboard.press("Enter");
    await pagination.getByRole("status").filter({ hasText: "Page 2 of 2" }).waitFor();
    const last = dialog.getByRole("listitem");
    assert.match(await last.innerText(), /Inbox\/plan-60\.md/);
    assert.equal(await last.evaluate(row => document.activeElement === row && row.matches(":focus-visible")), true);
    assert.equal(await sync.isDisabled(), true);
    await page.keyboard.press("Tab");
    const keep = last.getByRole("button", { name: "Keep this computer's" });
    assert.equal(await keep.evaluate(button => document.activeElement === button), true);
    await page.keyboard.press("Enter");
    await pagination.waitFor({ state: "detached" });
    assert.equal(await dialog.getByRole("listitem").count(), 60);
    assert.equal(await sync.isDisabled(), true);
    assert.deepEqual(await calls("resolveHold"), [["c-notes", "hold-60", "keep_mine"]]);
    assert.deepEqual(await calls("enableSync"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a stale hold read cannot enable sync after a newer read found a hold", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await page.evaluate(() => { window.fixture.delayNextHoldRead = true; });
    await nav(page, "Collections").click();
    await collectionAction(page, "Turn on sync");
    const dialog = page.getByRole("dialog");
    await page.waitForFunction(() => typeof window.fixture.completeHoldRead === "function");
    await page.evaluate(() => {
      window.fixture.collections[0].sync = { holds: 1 };
      window.fixture.holds = [{ id: "late-hold", path: "late.md", reason: "read_only", since: Date.now(), saves: 1 }];
    });
    await page.clock.runFor(5_000);
    const heldFile = dialog.getByText("late.md", { exact: true });
    await heldFile.waitFor();
    await page.evaluate(() => window.fixture.completeHoldRead([]));
    await page.clock.runFor(32);
    assert.equal(await dialog.getByRole("button", { name: "Turn on sync" }).isDisabled(), true);
    assert.equal(await heldFile.isVisible(), true);
    assert.deepEqual(await calls("enableSync"), []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("current holds are resolved one by one before sync turns on", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await page.evaluate(() => {
      window.fixture.holds = [{ id: "held:1", path: "Inbox/plan.md", reason: "conflict", since: Date.now(), saves: 0, has_theirs: true, binary: false }];
    });
    await nav(page, "Collections").click();
    await collectionAction(page, "Turn on sync");
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Inbox/plan.md", { exact: true }).waitFor();
    const confirm = dialog.getByRole("button", { name: "Turn on sync" });
    assert.equal(await confirm.isDisabled(), true, "held files are resolved first");
    await dialog.getByRole("button", { name: "Keep both" }).click();
    await dialog.getByText("Inbox/plan.md", { exact: true }).waitFor({ state: "detached" });
    assert.equal(await confirm.isDisabled(), false);
    await confirm.click();
    await page.getByText("Sync is on for Notes. Files already in the folder upload in the background.", { exact: true }).waitFor();
    assert.deepEqual(await calls("resolveHold"), [["c-notes", "held:1", "keep_both"]]);
    assert.deepEqual(await calls("enableSync"), [["c-notes", "cloud-copy"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("access: pending approvals, new-access notices and revocation reach the daemon", async () => {
  const access = [
    entry({ grant: "pending", app_id: "planner", app_name: "Planner", state: "pending_approval", first_seen_ms: Date.UTC(2026, 0, 1) }),
    entry({ grant: "new", acknowledged: false, first_seen_ms: Date.UTC(2026, 0, 2, 0, 1) }),
    entry({ grant: "log", collection: "c-private", app_name: "Journal", state: "pending_approval", source: "log", terms_unavailable: true })
  ];
  const { page, errors, calls } = await desktop({ collections: [collection(), collection({ id: "c-private", name: "Diary", mode: "synced_e2e" })], access });
  try {
    await page.clock.setFixedTime(new Date(Date.UTC(2026, 0, 2)));
    assert.equal(await nav(page, "Apps").innerText(), "Apps\n3");
    await nav(page, "Apps").click();
    const journal = page.locator(".approval-prompt").filter({ hasText: "Journal wants to use Diary" });
    await journal.getByText("mdbase could not fetch what this app is asking for", { exact: false }).waitFor();
    assert.equal(await journal.getByRole("button", { name: "Approve…" }).isDisabled(), true);
    const planner = page.locator(".approval-prompt").filter({ hasText: "Planner wants to use Notes" });
    await planner.getByText("If you approve, Planner will be able to read records and create and edit records in Notes", { exact: false }).waitFor();
    await planner.getByText("Asked yesterday", { exact: true }).waitFor();
    const approve = planner.getByRole("button", { name: "Approve…" });
    await approve.focus();
    await page.keyboard.press("Enter");
    assert.deepEqual(await calls("approveAccess"), [["pending"]]);
    const reader = page.locator(".application-grant-group").filter({ hasText: "Reader" });
    await reader.getByText("Connected in 1 minute", { exact: true }).waitFor();
    await reader.getByText("Can read records and create and edit records", { exact: true }).waitFor();
    await reader.getByText("Notes", { exact: true }).waitFor();
    await reader.getByRole("button", { name: "Mark as seen" }).click();
    assert.deepEqual(await calls("acknowledgeAccess"), [["new"]]);
    await reader.getByRole("button", { name: "Revoke" }).click();
    assert.match(await page.getByRole("dialog").getAttribute("class"), /mdbase-confirm-dialog/, "revoke uses the shared confirmation surface");
    await page.getByRole("dialog").getByRole("button", { name: "Revoke access" }).click();
    await page.getByText("Reader can no longer use Notes through this computer.", { exact: true }).waitFor();
    assert.deepEqual(await calls("revokeAccess"), [["new"]]);
    await screenshot(page, "access");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("grant permissions follow the selected language in both requests and connected apps", async () => {
  const { page, calls, errors } = await desktop({ collections: [collection()], access: [
    entry({ capabilities: [], acknowledged: false }),
    entry({ grant: "pending", state: "pending_approval", capabilities: ["read"] })
  ] });
  try {
    await nav(page, "Settings").click();
    await page.locator('select:has(option[value="ja"])').selectOption("ja");
    await nav(page, "アプリ").click();
    const request = page.locator(".approval-prompt");
    assert.match(await request.innerText(), /レコードを読み取る/);
    assert.match(await page.locator(".application-grant-group").innerText(), /まだ何もしない/);
    const approve = request.getByRole("button", { name: /承認/ });
    await approve.focus();
    await page.keyboard.press("Enter");
    assert.deepEqual(await calls("approveAccess"), [["pending"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("compare complete Apps markup across grant counts", { skip: !process.env.DESKTOP_GRANT_PARITY, timeout: 180_000 }, async () => {
  assert.ok(baselineRoot);
  for (const size of [0, 32, 1000, 10000]) {
    const access = Array.from({ length: size }, (_, i) => entry({
      grant: `g-${i}`, app_id: `app-${i % 32}`, app_name: `App ${i % 32}`,
      first_seen_ms: Date.UTC(2026, 0, 1), acknowledged: i % 3 !== 0,
      state: i % 11 === 0 ? "pending_approval" : "active",
      capabilities: [[], ["read"], ["files", "future_action"], ["write", "read", "write"]][i % 4]
    }));
    const digests = [];
    for (const url of [`${origin}/baseline/`, origin]) {
      const { page, errors } = await desktop({ url, collections: [collection()], access });
      try {
        await page.clock.setFixedTime(new Date(Date.UTC(2026, 0, 2)));
        await page.evaluate(() => window.fixture.setVisibility("hidden"));
        await nav(page, "Apps").evaluate(button => button.click());
        const section = page.locator("main .workspace-stack");
        await section.getByText("Connected apps", { exact: true }).waitFor();
        assert.equal(await section.locator(".grant-review").count(), size);
        const digest = await section.evaluate(async element => {
          const bytes = new TextEncoder().encode(element.outerHTML);
          return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
        });
        digests.push(digest);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    }
    assert.deepEqual(digests[1], digests[0], `Apps DOM at ${size} grants`);
  }
});

test("access: markup-shaped app names are shown literally in the key check", async () => {
  const name = "<0/> <b>Planner</b>";
  const access = [
    entry({ grant: "keyed", app_name: name, state: "pending_approval", fingerprint: "abcd1234" }),
    entry({ grant: "unkeyed", collection: "c-private", app_name: name, state: "pending_approval" })
  ];
  const { page, errors } = await desktop({ collections: [collection(), collection({ id: "c-private", name: "Diary" })], access });
  try {
    await nav(page, "Apps").click();
    await page.getByText(`Check that ${name} shows the same key.`, { exact: true }).waitFor();
    await page.getByText(`mdbase shows the app's key when you approve. Check that ${name} shows the same key.`, { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("another computer shows its comparison code and is allowed with one click, without typing", async () => {
  const { page, errors, calls } = await desktop({
    collections: [collection({ id: "c-private", name: "Diary", mode: "synced_e2e" })],
    devices: [{ collection: "c-private", collection_name: "Diary", device: "d-laptop", name: "Laptop", kind: "desktop", sas: "012345" }]
  });
  try {
    await nav(page, "Collections").click();
    const prompt = page.locator(".approval-prompt").filter({ hasText: "Laptop wants to open Diary" });
    await prompt.waitFor();
    assert.equal(await nav(page, "Collections").innerText(), "Collections\n1");
    assert.equal(await prompt.locator("input").count(), 0);
    await prompt.getByText("Only allow if this matches the code on Laptop", { exact: true }).waitFor();
    await prompt.getByText("012 345", { exact: true }).waitFor();
    assert.equal(await prompt.getByRole("button", { name: "Deny" }).count(), 1);
    const spacing = await page.locator(".device-requests").evaluate(element => ({
      gap: element.getBoundingClientRect().top - document.querySelector(".topbar").getBoundingClientRect().bottom,
      counts: element.querySelectorAll(".section-heading .count").length
    }));
    assert.equal(spacing.gap, 32);
    assert.equal(spacing.counts, 0);
    await screenshot(page, "device-approval");
    await prompt.getByRole("button", { name: "Allow" }).focus();
    await page.keyboard.press("Enter");
    await page.getByText("Laptop can now open Diary.", { exact: true }).waitFor();
    assert.deepEqual(await calls("approveDevice"), [["c-private", "d-laptop", "012345"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("Allow waits for a revealed code while Deny remains available", async () => {
  const { page, errors, calls } = await desktop({
    devices: [{ collection: "c-private", collection_name: "Diary", device: "d-laptop", name: "Laptop", kind: "desktop", sas: null }]
  });
  try {
    await nav(page, "Collections").click();
    const prompt = page.locator(".approval-prompt");
    await prompt.getByText("Preparing comparison code…", { exact: true }).waitFor();
    assert.equal(await prompt.getByRole("button", { name: "Allow", exact: true }).isDisabled(), true);
    assert.equal(await prompt.getByRole("button", { name: "Deny", exact: true }).isDisabled(), false);
    assert.deepEqual(await calls("approveDevice"), []);
    await prompt.getByRole("button", { name: "Deny", exact: true }).click();
    assert.deepEqual(await calls("rejectDevice"), [["c-private", "d-laptop"]]);
    await page.evaluate(() => { window.fixture.devices[0].sas = "123456"; });
    await page.clock.runFor(5_000);
    await prompt.getByText("123 456", { exact: true }).waitFor();
    assert.equal(await prompt.getByRole("button", { name: "Allow", exact: true }).isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a timed-out computer asks again only on keyboard activation", async () => {
  const { page, calls, errors } = await desktop({
    collections: [collection({ id: "c-private", mode: "synced_e2e", state: "opening", sync: { last_error: "waiting_for_key" }, approval_loading: true })]
  });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card");
    const ask = card.getByRole("button", { name: "Ask again", exact: true });
    await card.getByRole("status").getByText("Checking approval status…").waitFor();
    assert.equal(await ask.count(), 0);
    await page.evaluate(() => {
      const collection = window.fixture.collections[0];
      collection.approval_loading = false;
      collection.approval_paused = true;
    });
    await page.clock.runFor(5_000);
    await ask.waitFor({ timeout: 3000 });
    assert.match(await card.getByRole("status").innerText(), /30 minutes/);
    await page.clock.runFor(30_000);
    assert.deepEqual(await calls("askAgain"), []);
    await ask.focus();
    await page.keyboard.press("Enter");
    assert.deepEqual(await calls("askAgain"), [["c-private"]]);
    await page.evaluate(() => { window.fixture.collections[0].approval_paused = false; });
    await page.clock.runFor(5_000);
    await card.getByText("Preparing comparison code…").waitFor();
    assert.equal(await ask.count(), 0);
    await page.evaluate(() => {
      window.fixture.collections[0].notices = [{
        code: "approval_request_missing", message: "This computer no longer has the saved approval request."
      }];
    });
    await page.clock.runFor(5_000);
    await card.getByText("This computer no longer has the saved approval request.", { exact: true }).waitFor();
    assert.equal(await ask.count(), 0);
    assert.equal(await card.getByText("Preparing comparison code…").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a waiting computer shows its comparison code and clears it after approval", async () => {
  const { page, errors } = await desktop({
    collections: [collection({ mode: "synced_e2e", state: "opening", sync: { last_error: "waiting_for_key" }, approval_code: null })]
  });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card");
    assert.equal(await card.locator(".approval-code").count(), 0);
    await page.evaluate(() => { window.fixture.collections[0].approval_code = "012345"; });
    await page.clock.runFor(5_000);
    await card.getByText("Check this code matches on your other computer:", { exact: true }).waitFor();
    await card.getByText("012 345", { exact: true }).waitFor();
    await screenshot(page, "waiting-device-approval");
    await page.evaluate(() => { window.fixture.collections[0].approval_code = null; });
    await page.clock.runFor(5_000);
    await card.getByText("Preparing comparison code…", { exact: true }).waitFor();
    assert.equal(await card.locator(".approval-code").count(), 0);
    await page.evaluate(() => { window.fixture.collections[0].approval_code = "654321"; });
    await page.clock.runFor(5_000);
    await card.getByText("654 321", { exact: true }).waitFor();
    await page.evaluate(() => { Object.assign(window.fixture.collections[0], { state: "ready", reason: null, approval_code: null }); });
    await page.clock.runFor(5_000);
    assert.equal(await card.locator(".approval-code").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a computer of another account is named generically", async () => {
  const { page, errors } = await desktop({
    collections: [collection({ id: "c-private", name: "Diary", mode: "synced_e2e" })],
    devices: [{ collection: "c-private", collection_name: "Diary", device: "d-other", kind: "desktop" }]
  });
  try {
    await nav(page, "Collections").click();
    await page.locator(".approval-prompt").filter({ hasText: "Another computer wants to open Diary" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a stopped daemon never leaves a stale connected indicator, and recovery is automatic", async () => {
  const { page, errors } = await desktop({ collections: [collection()] });
  try {
    await page.getByText("Connected securely", { exact: true }).first().waitFor();
    await page.evaluate(() => { window.mdbaseConnect.status = async () => { throw new Error("Error invoking remote method 'connect:status': Error: connect ECONNREFUSED"); }; });
    await page.clock.runFor(5_000);
    await page.getByRole("status").filter({ hasText: "mdbase is not running on this computer." }).waitFor();
    assert.equal(await page.getByText("Connected securely", { exact: true }).count(), 0);
    assert.equal(await page.locator(".product-sidebar-status .status-glyph").getAttribute("data-state"), "attention");
    await nav(page, "Settings").click();
    await page.getByText("Saved app access still works on this computer", { exact: true }).waitFor();
    await page.evaluate(() => { window.mdbaseConnect.status = async () => window.fixture.status(); });
    await page.clock.runFor(5_000);
    await page.getByText("Connected securely", { exact: true }).first().waitFor();
    assert.equal(await page.getByText("Saved app access still works on this computer", { exact: true }).count(), 0);
    await nav(page, "Collections").click();
    await page.locator(".collection-card").first().waitFor();
    assert.equal(await page.getByText("mdbase is not running on this computer.").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a stopped daemon never leaves a stale collection status on Home or Collections", async () => {
  const { page, errors } = await desktop({ collections: [
    collection({ mode: "synced", sync: { pending: 0, holds: 0, unresolved: 0, connection: "online" } }),
    collection({ id: "c-work", name: "Work", state: "paused" })
  ] });
  try {
    await page.getByRole("link", { name: /^Notes Up to date/ }).waitFor();
    await page.evaluate(() => { window.mdbaseConnect.status = async () => { throw new Error("connect ECONNREFUSED"); }; });
    await page.clock.runFor(5_000);
    await page.getByRole("link", { name: /^Notes Not running/ }).waitFor();
    await nav(page, "Collections").click();
    assert.deepEqual(await page.locator(".collection-card-status > span").allInnerTexts(), ["Not running", "Not running"]);
    assert.equal(await page.getByRole("button", { name: "Resume", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Add existing", exact: true }).isDisabled(), true);
    await page.evaluate(() => { window.mdbaseConnect.status = async () => window.fixture.status(); });
    await page.clock.runFor(5_000);
    await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
    assert.deepEqual(await page.locator(".collection-card-status > span").allInnerTexts(), ["Up to date", "Paused"]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("Home lists collections that need attention first and opens the chosen one, on its own page", async () => {
  const many = Array.from({ length: 45 }, (_, index) => collection({ id: `c-${index}`, name: `Area ${String(index).padStart(2, "0")}` }));
  many[43] = collection({ id: "c-43", name: "Area 43", mode: "synced", state: "unavailable", reason: "folder_missing",
    notices: [{ code: "folder_missing", message: "The folder /disposable/Area 43 is missing. Reconnect the drive or remove the collection." }] });
  const { page, errors } = await desktop({ collections: many });
  try {
    await page.locator(".product-sidebar-status").getByText("1 collection needs attention", { exact: true }).waitFor();
    const rows = page.locator(".home-collections strong");
    assert.deepEqual((await rows.allInnerTexts()).slice(0, 3), ["Area 43", "Area 00", "Area 01"]);
    await page.getByRole("link", { name: /^Area 43 / }).click();
    await page.getByText("Page 2 of 2", { exact: true }).waitFor();
    const row = page.locator('.collection-card[data-command="collection:c-43"]');
    assert.equal(await row.evaluate((element) => element === document.activeElement), true);
    const box = await row.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 720, JSON.stringify(box));
    // The status already says the folder is missing.
    assert.equal(await row.getByText("is missing", { exact: false }).count(), 1);
    await nav(page, "Home").click();
    await nav(page, "Collections").click();
    await page.getByText("Page 1 of 2", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("pausing and resuming say so on the row, and a failure stays in view from the end of the list", async () => {
  const synced = { mode: "synced", sync: { pending: 0, holds: 0, unresolved: 0, connection: "online" } };
  const { page, errors, calls } = await desktop({ collections: Array.from({ length: 20 }, (_, index) => collection({ id: `c-${index}`, name: `Area ${String(index).padStart(2, "0")}`, ...synced })) });
  try {
    await nav(page, "Collections").click();
    await page.evaluate(() => {
      window.mdbaseConnect.setCollectionEnabled = (id, enabled) => {
        window.fixture.calls.push(["setCollectionEnabled", id, enabled]);
        return new Promise((resolve, reject) => { window.fixture.settle = (state, error) => {
          if (error) return reject(new Error(error));
          window.fixture.collections.find((entry) => entry.id === id).state = state;
          resolve(null);
        }; });
      };
    });
    const card = page.locator(".collection-card").last();
    const status = card.locator(".collection-card-status > span");
    await collectionAction(page, "Pause", card);
    await status.getByText("Pausing…", { exact: true }).waitFor();
    await page.evaluate(() => window.fixture.settle("paused"));
    await status.getByText("Paused", { exact: true }).waitFor();
    await card.getByText("It does not sync, and apps cannot use it, until you resume it.", { exact: true }).waitFor();
    await card.getByRole("button", { name: "Resume", exact: true }).click();
    await status.getByText("Resuming…", { exact: true }).waitFor();
    await page.evaluate(() => window.fixture.settle(null, "The drive did not answer."));
    await status.getByText("Paused", { exact: true }).waitFor();
    const alert = page.getByRole("alert").filter({ hasText: "The drive did not answer." });
    await alert.waitFor();
    assert.ok(await page.locator(".content").evaluate((element) => element.scrollTop) > 0);
    const box = await alert.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 720, JSON.stringify(box));
    assert.deepEqual(await calls("setCollectionEnabled"), [["c-19", false], ["c-19", true]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("files waiting for a decision are reviewed from the row; daemon commands stay in Technical details", async () => {
  const { page, errors } = await desktop({ collections: [
    collection({ mode: "synced", sync: { pending: 0, holds: 1, unresolved: 0, connection: "online" } }),
    collection({ id: "c-work", name: "Work", mode: "synced", state: "failed", reason: "sync_integrity",
      notices: [{ code: "sync_integrity", message: "Sync stopped after a consistency check failed. To retry now, run `mdbase collection resume c-work`." }] })
  ] });
  try {
    await page.evaluate(() => { window.fixture.holds = [{ id: "h1", path: "plan.md", reason: "conflict", since: Date.now(), saves: 1, has_theirs: true, binary: false }]; });
    await nav(page, "Collections").click();
    const [held, stopped] = [page.locator(".collection-card").first(), page.locator(".collection-card").last()];
    assert.equal(await held.locator(".collection-card-status > span").innerText(), "Needs review");
    await held.getByRole("button", { name: "Review 1 file", exact: true }).click();
    await held.getByText("plan.md", { exact: true }).waitFor();
    await stopped.getByRole("button", { name: "Resume", exact: true }).waitFor();
    const command = stopped.getByText("mdbase collection resume", { exact: false });
    assert.equal(await command.isVisible(), false);
    await stopped.getByText("Technical details", { exact: true }).click();
    await command.waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("daemon errors are shown without Electron's IPC method name", async () => {
  const { page, errors } = await desktop();
  try {
    await page.evaluate(() => {
      window.mdbaseConnect.addCollection = async () => { throw new Error("Error invoking remote method 'connect:collections:add': DaemonControlError: That folder is already a collection."); };
    });
    await nav(page, "Collections").click();
    await page.getByRole("button", { name: "Add existing", exact: true }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByRole("alert").locator("span").innerText(), "That folder is already a collection.");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("collection details keep the draft when saving fails, then save name and description", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card").filter({ hasText: "Notes" });
    await collectionAction(page, "Details", card);
    await card.getByLabel("Name").fill("Journal");
    await card.getByLabel("Description").fill("Daily notes");
    await page.evaluate(() => { window.fixture.failUpdate = "Error invoking remote method 'connect:collections:update': DaemonControlError: a collection name is 1 to 100 characters"; });
    await card.getByRole("button", { name: "Save details" }).click();
    await card.getByRole("alert").filter({ hasText: "a collection name is 1 to 100 characters" }).waitFor();
    assert.equal(await card.getByLabel("Description").inputValue(), "Daily notes");
    await page.evaluate(() => { window.fixture.failUpdate = null; });
    await card.getByRole("button", { name: "Save details" }).click();
    await page.getByText("Journal was saved.", { exact: true }).waitFor();
    assert.deepEqual((await calls("updateCollection")).at(-1), ["c-notes", { name: "Journal", description: "Daily notes" }]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("collection settings offer the device time zone and validate deliberate changes", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection()] });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card").filter({ hasText: "Notes" });
    await collectionAction(page, "Collection settings", card);
    await card.getByText("No time zone is set for this collection.").waitFor();
    await card.getByText("Times without an offset will be read in the new time zone.").waitFor();
    assert.deepEqual(await calls("collectionTimezone"), [["c-notes", null]]);
    await card.getByRole("button", { name: "Use Australia/Melbourne" }).click();
    await card.getByText("Current time zone is Australia/Melbourne.").waitFor();
    assert.equal(await card.getByRole("button", { name: "Use Australia/Melbourne" }).count(), 0);
    await card.getByLabel("Time zone").fill("Mars/Olympus");
    await card.getByRole("button", { name: "Save time zone" }).click();
    await card.getByRole("alert").filter({ hasText: "Enter a valid IANA time zone." }).waitFor();
    await card.getByLabel("Time zone").fill("Europe/London");
    await card.getByRole("button", { name: "Save time zone" }).click();
    await card.getByText("Current time zone is Europe/London.").waitFor();
    assert.deepEqual(await calls("collectionTimezone"), [
      ["c-notes", null], ["c-notes", "Australia/Melbourne"], ["c-notes", "Mars/Olympus"], ["c-notes", "Europe/London"],
    ]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("settings renames this computer; activity lists recent changes", async () => {
  const { page, errors, calls } = await desktop();
  try {
    await page.evaluate(() => {
      window.fixture.account = { ...window.fixture.account, computerName: "laptop" };
      window.fixture.activity = [
        { at_ms: Date.now(), kind: "app_revoked", app_name: "Reader", collection_name: "Notes" },
        { at_ms: Date.now() - 60_000, kind: "collection_added", collection_name: "Notes" }
      ];
    });
    await page.clock.runFor(5_000);
    await nav(page, "Settings").click();
    await page.getByText("laptop", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Rename" }).click();
    await page.getByLabel("Computer name").fill("Studio iMac");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("This computer is now called Studio iMac.", { exact: true }).waitFor();
    assert.deepEqual(await calls("renameComputer"), [["Studio iMac"]]);
    await nav(page, "Activity").click();
    const items = page.locator(".activity-list li span");
    assert.deepEqual(await items.allInnerTexts(), ["You revoked Reader on Notes", "Notes was added"]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("activity distinguishes no filter matches from an unavailable history", async () => {
  const at = Date.now() - 60_000;
  const { page, errors } = await desktop({
    activity: Array.from({ length: 10 }, (_, index) => ({ at_ms: at, kind: "collection_added", collection_name: `Notes ${index}` }))
  });
  try {
    await nav(page, "Activity").click();
    const filter = page.getByRole("searchbox", { name: "Filter activity" });
    const first = await page.getByText("Notes 8 was added", { exact: true }).elementHandle();
    await filter.fill("NOTES 8");
    assert.equal(await page.locator(".activity-list li").count(), 1);
    assert.equal(await first.evaluate(element => element.isConnected), true);
    await filter.fill("missing");
    await page.getByRole("status").filter({ hasText: "No activity matches your filter." }).waitFor();
    await page.getByRole("button", { name: "Clear filter" }).click();
    assert.equal(await page.locator(".activity-list li").count(), 10);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("collection notices list skipped files and reuse the hold review list", async () => {
  const skipped = [
    { code: "unsupported_entry", path: "notes/latin.md", message: "Not valid UTF-8; note is not synced." },
    { code: "unsupported_entry", path: "notes/linked.md", message: "Symlink not followed." },
    { code: "name_collision", path: "note.md", message: "Case or Unicode name collision with Note.md; file held." }
  ];
  const { page, errors } = await desktop({ collections: [collection({ notices: [...skipped, { code: "file_held", path: "held.md", message: "Changed here and elsewhere; file held." }] })] });
  try {
    await nav(page, "Collections").click();
    for (const notice of skipped) {
      const row = page.locator(".collection-notice").filter({ hasText: notice.path });
      await row.waitFor();
      assert.equal(await row.locator("code").innerText(), notice.path);
      assert.ok((await row.innerText()).includes(notice.message));
    }
    assert.equal(await page.locator(".collection-notice").filter({ hasText: "held.md" }).count(), 0);
    await page.evaluate(() => { window.fixture.collections[0].notices.shift(); });
    await page.clock.runFor(5_000);
    assert.equal(await page.locator(".collection-notice").count(), 2);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a refused upload points the collection card at the owner's plan", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection({ notices: [
    { code: "quota_exceeded", path: "scans/big.pdf", message: "Server storage is full; this file has not synced." }
  ] })] });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card");
    await card.getByText("Storage for this collection is full", { exact: false }).waitFor();
    assert.equal(await card.locator(".collection-notice code").innerText(), "scans/big.pdf");
    await card.getByRole("button", { name: "Manage in mdbase" }).click();
    assert.deepEqual(await calls("openAccount"), [[]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("deleted collection keeps skipped-file details without repeating the deletion notice", async () => {
  const { page, errors } = await desktop({ collections: [collection({
    mode: "synced", log: "hosted", state: "failed", reason: "collection_deleted",
    notices: [
      { code: "collection_deleted", message: "This collection was deleted by its owner. Your local files are untouched." },
      { code: "unsupported_entry", path: "notes/latin.md", message: "Not valid UTF-8; note is not synced." }
    ]
  })] });
  try {
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card");
    await card.getByText("Collection deleted", { exact: false }).waitFor();
    assert.equal((await card.innerText()).match(/deleted by its owner/g)?.length, 1);
    const notice = card.locator(".collection-notice");
    assert.equal(await notice.locator("code").innerText(), "notes/latin.md");
    assert.ok((await notice.innerText()).includes("Not valid UTF-8"));
    await card.getByRole("button", { name: "Actions for Notes" }).click();
    assert.equal(await page.getByRole("menuitem", { name: "Remove", exact: true }).count(), 1);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a stale answer refreshes the choice even when the hold count stays the same", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection({ sync: { holds: 1 } })] });
  try {
    await page.evaluate(() => {
      window.fixture.holds = [{ id: "note", choice_revision: "a".repeat(64), path: "first.md", reason: "conflict", since: Date.now(), saves: 1, has_theirs: true, binary: false }];
    });
    await nav(page, "Collections").click();
    await collectionAction(page, "Review 1 file");
    await page.getByText("first.md", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.fixture.holds = [{ ...window.fixture.holds[0], choice_revision: "b".repeat(64), path: "second.md" }];
    });
    await page.getByRole("button", { name: "Take the other version" }).click();
    await page.getByRole("alert").filter({ hasText: "The versions changed" }).waitFor();
    await page.getByText("second.md", { exact: true }).waitFor();
    assert.deepEqual(await calls("resolveHold"), [["c-notes", "note", "take_theirs"]]);
    await page.getByRole("button", { name: "Keep both", exact: true }).click();
    await page.getByText("second.md", { exact: true }).waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("an unknown-provenance hold explains where to resolve it and when to move the edit", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection({ sync: { holds: 1 } })] });
  try {
    await page.evaluate(() => {
      window.fixture.holds = [{ id: "moved-note", path: "Renamed/note.md", reason: "unknown_provenance", since: Date.now(), saves: 1, has_theirs: true, binary: false }];
    });
    await nav(page, "Collections").click();
    await collectionAction(page, "Review 1 file");
    const hold = page.getByRole("listitem").filter({ hasText: "Renamed/note.md" });
    await hold.getByText(/mdbase could not tell which version this file was based on/).waitFor();
    await hold.getByText(/This hold exists only on this computer\. If another computer edited the file, it won’t show this hold\./).waitFor();
    await hold.getByText(/Choose Keep both here to preserve both versions\. Once the computers agree, move the preserved edit to the intended folder if it is still in the old folder\./).waitFor();
    await hold.getByRole("button", { name: "Keep both", exact: true }).click();
    await page.getByText("Nothing is waiting.", { exact: true }).waitFor();
    assert.deepEqual(await calls("resolveHold"), [["c-notes", "moved-note", "keep_both"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("a view-only new file can be discarded without a synced version", async () => {
  const { page, errors, calls } = await desktop({ collections: [collection({ sync: { holds: 1 } })] });
  try {
    await page.evaluate(() => {
      window.fixture.holds = [{ id: "viewer:1", path: "new.md", reason: "read_only", since: Date.now(), saves: 1, has_theirs: false, binary: false }];
    });
    await nav(page, "Collections").click();
    await collectionAction(page, "Review 1 file");
    await page.getByText("new.md", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Keep both", exact: true }).count(), 1);
    const discard = page.getByRole("button", { name: "Discard local changes", exact: true });
    await discard.click();
    const confirmation = page.getByRole("dialog", { name: /^Discard / });
    await confirmation.getByText(/new\.md.*haven't been synced/).waitFor();
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await confirmation.waitFor({ state: "detached" });
    assert.deepEqual(await calls("resolveHold"), []);
    await discard.click();
    await confirmation.getByRole("button", { name: "Discard", exact: true }).click();
    await page.getByText("Nothing is waiting.", { exact: true }).waitFor();
    assert.deepEqual(await calls("resolveHold"), [["c-notes", "viewer:1", "take_theirs"]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("storage mode lives in its own section, flags pending portal switches, and refreshes the badge on completion", async () => {
  const { page, errors } = await desktop({ collections: [collection({ mode: "synced", log: "hosted" })] });
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => {
      window.fixture.modeStatus = {
        current_mode: "cloud_copy",
        execution_available: true,
        change: { request_id: "req-portal", source_mode: "cloud_copy", target_mode: "private", phase: "waiting_for_device" }
      };
      window.fixture.changeMode = async () => {
        window.fixture.modeStatus = {
          current_mode: "cloud_copy",
          execution_available: true,
          change: { request_id: "req-portal", source_mode: "cloud_copy", target_mode: "private", phase: "finishing" }
        };
        return { phase: "finishing" };
      };
    });
    await nav(page, "Collections").click();
    const card = page.locator(".collection-card").filter({ hasText: "Notes" });
    await card.getByText("A storage mode switch is waiting for confirmation on this computer.", { exact: true }).waitFor();
    const flagAlignment = await card.evaluate((el) => ({
      nameX: el.querySelector(".collection-card-main h3").getBoundingClientRect().x,
      flagTextX: el.querySelector(".collection-mode-pending .collection-status-detail").getBoundingClientRect().x,
      flagBtnX: el.querySelector(".collection-mode-pending .collection-mode-action").getBoundingClientRect().x
    }));
    assert.ok(Math.abs(flagAlignment.flagTextX - flagAlignment.nameX) < 1, `pending flag text must align with name column: ${JSON.stringify(flagAlignment)}`);
    assert.ok(Math.abs(flagAlignment.flagBtnX - flagAlignment.nameX) < 1, `pending flag button must align with name column: ${JSON.stringify(flagAlignment)}`);
    await screenshot(page, "desktop-pending-mode-flag");

    // Details has only Name/Description — no Storage mode control or adjacent Cancel buttons.
    await collectionAction(page, "Details", card);
    const details = card.locator(".collection-details");
    await details.getByRole("button", { name: "Save details", exact: true }).waitFor();
    assert.equal(await details.locator(".mdbase-collection-mode").count(), 0, "Storage mode must stay out of Details");
    assert.equal(await details.getByRole("button", { name: "Cancel switch" }).count(), 0);
    await details.getByRole("button", { name: "Cancel", exact: true }).click();

    // Clicking Review switch opens Storage mode in its own section.
    await card.getByRole("button", { name: "Review switch", exact: true }).click();
    const panel = card.locator(".collection-mode-panel");
    await panel.getByRole("button", { name: "Continue on this device", exact: true }).waitFor();
    await screenshot(page, "desktop-mode-panel");

    // Confirm on this device -> enters finishing, then poll detects completion and refreshes collection badge.
    await panel.getByRole("button", { name: "Continue on this device", exact: true }).click();
    await panel.getByText(/Switching to Private — finishing/).waitFor();
    await page.evaluate(() => {
      window.fixture.collections[0].mode = "synced_e2e";
      window.fixture.modeStatus = { current_mode: "private", execution_available: true, change: null };
    });
    await page.clock.fastForward(3_000);
    await card.locator(".collection-card-status small").filter({ hasText: "Private sync (end-to-end encrypted)" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

const axePath = process.env.DESKTOP_AXE_PATH;
for (const colorScheme of ["light", "dark"]) {
  for (const width of [820, 1440]) {
    test(`desktop WCAG AA at ${width} in ${colorScheme}`, { skip: !axePath }, async () => {
      const viewport = { width, height: 900 };
      const { page, errors } = await desktop({
        viewport, colorScheme,
        collections: [collection({ sync: { holds: 61 } }), collection({ id: "c-work", name: "Work", mode: "synced", log: "hosted" })],
        access: [entry({ acknowledged: false }), entry({ grant: "pending", app_id: "planner", app_name: "Planner", state: "pending_approval", terms_unavailable: true })],
        devices: [{ collection: "c-notes", device: "d-laptop", name: "Laptop", kind: "desktop", sas: "012345" }],
        activity: Array.from({ length: 12 }, (_, index) => ({ at_ms: Date.now() - index * 60_000, kind: "collection_added", collection_name: "Notes" })),
        updateStatus: { ...unavailableUpdate, phase: "failed", can_check: true, message: "Could not reach the update service. Check your connection and try again." }
      });
      const failures = [];
      async function auditControlContrast(surface, control, hasPlaceholder = false) {
        const contrast = await control.evaluate((element, placeholder) => {
          const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
          const luminance = (color) => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3).map(value => {
              const channel = value / 255;
              return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const background = luminance(getComputedStyle(element.closest("dialog, main")).backgroundColor);
          const ratio = color => {
            const foreground = luminance(color);
            return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
          };
          return {
            border: ratio(getComputedStyle(element).borderTopColor),
            placeholder: placeholder ? ratio(getComputedStyle(element, "::placeholder").color) : null
          };
        }, hasPlaceholder);
        if (contrast.border < 3 || (contrast.placeholder !== null && contrast.placeholder < 4.5)) failures.push({ surface, contrast });
      }
      async function audit(surface, target = page) {
        const violations = await target.evaluate(async () => (await window.axe.run({
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }
        })).violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })) })));
        if (violations.length) failures.push({ surface, violations });
      }
      async function closeDialog() {
        const dialog = page.getByRole("dialog");
        await page.keyboard.press("Escape");
        // A tooltip on the dialog's focused close button can consume the first Escape.
        if (await dialog.isVisible()) await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
      }
      try {
        page.setDefaultTimeout(5_000);
        const axeSource = await readFile(axePath, "utf8");
        await page.evaluate(axeSource);
        await page.evaluate(holds => {
          holds[0] = { ...holds[0], path: "new.md", reason: "read_only", has_theirs: false };
          window.fixture.holds = holds;
          window.fixture.modeStatus = {
            current_mode: "cloud_copy", execution_available: true,
            change: { request_id: "mode", source_mode: "cloud_copy", target_mode: "private", phase: "waiting_for_device" }
          };
        }, heldFiles(61, Date.now()));
        await audit("Home");
        await page.locator(".sidebar-search").click();
        await page.getByRole("dialog", { name: "Commands" }).waitFor();
        await audit("Command palette");
        await closeDialog();
        await page.keyboard.press("?");
        await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
        await audit("Keyboard shortcuts");
        await closeDialog();

        await nav(page, "Collections").click();
        await audit("Collections and device approval");
        await page.evaluate(devices => window.fixture.devices.push(...devices), pendingDevices(20, 1));
        await page.clock.runFor(5_000);
        await page.locator(".device-requests").getByRole("button", { name: "Next page" }).click();
        await audit("Device request pages");
        await page.evaluate(() => { window.fixture.devices.length = 1; });
        await page.clock.runFor(5_000);
        const notes = page.locator(".collection-card").filter({ has: page.getByRole("heading", { name: "Notes", exact: true }) });
        await notes.getByRole("button", { name: "Actions for Notes" }).click();
        await page.getByRole("menu").waitFor();
        await audit("Collection menu");
        await page.keyboard.press("Escape");

        await collectionAction(page, "Details", notes);
        await page.getByRole("button", { name: "Save details" }).waitFor();
        await audit("Collection details");
        await notes.getByRole("button", { name: "Cancel" }).click();
        await collectionAction(page, "Collection settings", notes);
        await notes.getByText("Time zone", { exact: true }).waitFor();
        await audit("Collection settings");
        await page.getByRole("button", { name: "Create", exact: true }).click();
        await page.getByRole("dialog", { name: "Create a collection" }).waitFor();
        await audit("Create collection");
        await auditControlContrast("Collection name", page.getByRole("textbox", { name: "Collection name" }), true);
        await page.evaluate(() => { window.fixture.failChooseFolder = "Could not open the folder chooser."; });
        await page.locator(".folder-picker").click();
        await page.getByRole("dialog").getByRole("alert").waitFor();
        await audit("Folder chooser failure");
        await closeDialog();
        await collectionAction(page, "Turn on sync", notes);
        await page.getByRole("dialog").getByText("new.md", { exact: true }).waitFor();
        await page.getByRole("dialog").getByText("Advanced", { exact: true }).click();
        await audit("Turn on sync and review holds");
        await auditControlContrast("Private sync checkbox", page.getByRole("dialog").getByRole("checkbox"));
        await closeDialog();
        await collectionAction(page, "Review 61 files", notes);
        await notes.getByRole("navigation", { name: "Held file pages" }).waitFor();
        await audit("Held file pages");
        await notes.getByRole("button", { name: "Discard local changes" }).click();
        await page.getByRole("dialog").waitFor();
        await audit("Discard held changes");
        await closeDialog();
        await collectionAction(page, "Remove", notes);
        await page.getByRole("dialog").waitFor();
        await audit("Remove collection");
        await closeDialog();
        const work = page.locator(".collection-card").filter({ has: page.getByRole("heading", { name: "Work", exact: true }) });
        await collectionAction(page, "Synced files", work);
        await work.locator(".sync-files fieldset").waitFor();
        await audit("Synced files");
        await work.getByRole("button", { name: "Review switch" }).click();
        await work.getByRole("region", { name: "Collection storage mode" }).waitFor();
        await audit("Pending storage mode switch");

        await nav(page, "Apps").click();
        await audit("Apps and unavailable approval terms");
        await page.getByRole("button", { name: "Revoke", exact: true }).click();
        await page.getByRole("dialog").waitFor();
        await audit("Revoke app access");
        await closeDialog();

        await nav(page, "Activity").click();
        await page.getByRole("searchbox", { name: "Filter activity" }).waitFor();
        await audit("Recent activity");
        await auditControlContrast("Activity filter", page.getByRole("searchbox", { name: "Filter activity" }), true);
        await page.evaluate(() => { window.fixture.failActivity = true; });
        await page.clock.runFor(5_000);
        await page.getByText("Activity is unavailable", { exact: true }).waitFor();
        await audit("Activity unavailable");

        await nav(page, "Settings").click();
        await page.getByRole("button", { name: "Check for updates" }).waitFor();
        await audit("Settings and update connectivity failure");
        const approval = page.getByRole("switch", { name: "Ask before new apps connect" });
        await approval.waitFor();
        await auditControlContrast("App approval switch", approval);
        await page.getByRole("button", { name: "Sign out on this computer…" }).click();
        await page.getByRole("dialog").waitFor();
        await audit("Sign out");
        await closeDialog();
        await page.evaluate(() => {
          const { account, collections } = window.fixture;
          Object.assign(account, { online: false, lastError: "system_clock_wrong" });
          collections[1].sync = { pending: 0, holds: 0, unresolved: 0, connection: "offline" };
        });
        await page.clock.runFor(5_000);
        await page.locator(".product-sidebar-status").getByText("Offline", { exact: true }).waitFor();
        await audit("Offline and account recovery");
        await page.evaluate(() => {
          window.fixture.account.lastError = null;
          window.fixture.collections[1].sync.connection = "connecting";
        });
        await page.clock.runFor(5_000);
        await page.getByText("Connecting securely…", { exact: true }).waitFor();
        await audit("Reconnecting");
        await page.evaluate(() => { window.mdbaseConnect.status = async () => { throw new Error("Daemon disconnected"); }; });
        await page.clock.runFor(5_000);
        await page.getByText(/mdbase is not running on this computer/).waitFor();
        await audit("Daemon disconnected");

        await page.evaluate(() => { window.fixture.failApps = "The app list is temporarily unavailable."; });
        await nav(page, "Home").click();
        await page.getByRole("alert").filter({ hasText: "Your apps could not be listed." }).waitFor();
        await audit("App discovery unavailable");

        const signedOut = await desktop({ signedIn: false, viewport, colorScheme });
        try {
          await signedOut.page.evaluate(axeSource);
          await audit("Signed out", signedOut.page);
          await signedOut.page.evaluate(() => { window.fixture.failSignIn = "Secure storage is unavailable"; });
          await signedOut.page.getByRole("button", { name: "Sign in with your browser" }).click();
          await signedOut.page.getByRole("alert").waitFor();
          await audit("Sign-in failure", signedOut.page);
          await signedOut.page.evaluate(() => { window.fixture.failSignIn = null; });
          await signedOut.page.getByRole("button", { name: "Sign in with your browser" }).click();
          await signedOut.page.getByText("Waiting for browser approval", { exact: true }).waitFor();
          await audit("Waiting for browser approval", signedOut.page);
          assert.deepEqual(signedOut.errors, []);
        } finally { await signedOut.page.close(); }

        assert.deepEqual(errors, []);
        assert.deepEqual(failures, [], JSON.stringify(failures, null, 2));
      } finally { await page.close(); }
    });
  }
}

test("profile collection and activity filters", { skip: !process.env.DESKTOP_PROFILE, timeout: 120_000 }, async () => {
  const now = Date.UTC(2026, 0, 1, 12);
  const scenarios = [
    ...[12, 5_000, 10_000].map((size) => ({ route: "Collections", label: "Filter collections", row: ".collection-card", size, options: {
      collections: Array.from({ length: size }, (_, index) => collection({ id: `c-${index}`, name: `Notes ${String(index).padStart(4, "0")}` }))
    } })),
    ...[10, 100, 200].map((size) => ({ route: "Activity", label: "Filter activity", row: ".activity-list li", size, options: {
      activity: Array.from({ length: size }, (_, index) => ({ at_ms: now - index * 1_000, kind: "collection_added", collection_name: `Notes ${String(index).padStart(4, "0")}` }))
    } }))
  ];
  for (const { route, label, row, size, options } of scenarios) {
    const variants = [];
    try {
      for (const revision of baselineRoot ? ["baseline", "candidate"] : ["candidate"]) {
        const { page } = await desktop({ ...options, mockClock: false, url: revision === "baseline" ? `${origin}/baseline/` : origin });
        await page.evaluate(now => { Date.now = () => now; }, now);
        const search = page.getByRole("searchbox", { name: label });
        variants.push({ revision, page, search, samples: [] });
        await nav(page, route).click();
        await search.waitFor();
        await page.evaluate(async () => {
          await document.fonts.ready;
          window.fixture.setVisibility("hidden");
        });
      }
      async function measure(search) {
        return search.evaluate(async (input, { row, size, all }) => {
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          const section = input.closest("section");
          async function inputToLayout(value, count) {
            const start = performance.now();
            await new Promise((resolve) => {
              const observer = new MutationObserver(() => {
                if (section.querySelectorAll(row).length !== count) return;
                observer.disconnect();
                resolve();
              });
              observer.observe(section, { childList: true, subtree: true, characterData: true });
              set.call(input, value);
              input.dispatchEvent(new Event("input", { bubbles: true }));
            });
            section.getBoundingClientRect();
            return performance.now() - start;
          }
          let total = 0;
          for (let step = 0; step < 8; step++) {
            const name = `Notes ${String(size - 1 - step).padStart(4, "0")}`;
            total += await inputToLayout(name, 1);
            total += await inputToLayout("", all);
          }
          return total;
        }, { row, size, all: route === "Collections" ? Math.min(40, size) : size });
      }
      // Alternate revision order to limit scheduling and warm-up bias.
      for (let run = 0; run < 28; run++) {
        for (const variant of run % 2 === 0 ? variants : variants.toReversed()) {
          await variant.page.bringToFront();
          const elapsed = await measure(variant.search);
          if (run >= 4) variant.samples.push(elapsed);
        }
      }
      for (const { revision, page, samples } of variants) {
        const sorted = [...samples].sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        const median = (sorted[middle - 1] + sorted[middle]) / 2;
        console.log(JSON.stringify({ route, size, revision, elements: await page.locator("*").count(), renderedRows: await page.locator(row).count(), samples, median, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] }));
      }
    } finally { await Promise.all(variants.map(({ page }) => page.close())); }
  }
});

test("profile device requests, held files and visible polling", { skip: !process.env.DESKTOP_PROFILE, timeout: 180_000 }, async () => {
  for (const size of [5, 100]) {
    const variants = [];
    try {
      for (const revision of baselineRoot ? ["baseline", "candidate"] : ["candidate"]) {
        const { page } = await desktop({
          collections: [collection()],
          devices: Array.from({ length: size }, (_, index) => ({
            collection: "c-notes", device: `d-${index}`, name: `Computer ${index}`, kind: "desktop", sas: "012345"
          })),
          url: revision === "baseline" ? `${origin}/baseline/` : origin
        });
        await page.evaluate((size) => {
          window.fixture.holds = Array.from({ length: size }, (_, index) => ({
            id: `held:${index}`, path: `Inbox/plan-${index}.md`, reason: "conflict",
            since: Date.now(), saves: 0, has_theirs: true, binary: false
          }));
        }, size);
        await page.getByText("Connected securely", { exact: true }).first().waitFor();
        await page.clock.runFor(5_000);
        const cdp = await page.context().newCDPSession(page);
        variants.push({ revision, page, cdp, samples: [] });
      }
      for (let run = 0; run < 14; run++) {
        for (const { page, cdp, samples } of run % 2 === 0 ? variants : variants.toReversed()) {
          let started = performance.now();
          await nav(page, "Collections").click();
          await page.getByText("Computer 0 wants to open Notes", { exact: true }).waitFor();
          const devicesMs = performance.now() - started;
          started = performance.now();
          await collectionAction(page, "Turn on sync");
          const dialog = page.getByRole("dialog");
          await dialog.getByText("Inbox/plan-0.md", { exact: true }).waitFor();
          const holdsMs = performance.now() - started;
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          await nav(page, "Home").click();
          const readMemory = async () => {
            await cdp.send("HeapProfiler.collectGarbage");
            return {
              heap: (await cdp.send("Runtime.getHeapUsage")).usedSize,
              listeners: (await cdp.send("Memory.getDOMCounters")).jsEventListeners
            };
          };
          const before = await readMemory();
          const statusCount = () => page.evaluate(() => window.fixture.counts.status);
          const calls = await statusCount();
          // Five virtual minutes of visible polling in each sample.
          await page.clock.runFor(300_000);
          assert.equal((await statusCount()) - calls, 60);
          const after = await readMemory();
          if (run >= 4) samples.push({ devicesMs, holdsMs, heapDeltaKiB: (after.heap - before.heap) / 1024,
            listenerDelta: after.listeners - before.listeners });
        }
      }
      for (const { revision, samples } of variants) {
        const summary = {};
        for (const key of Object.keys(samples[0])) {
          const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
          summary[key] = { median: (values[4] + values[5]) / 2, p95: values[9] };
        }
        console.log(JSON.stringify({ revision, size, samples, summary }));
      }
    } finally { await Promise.all(variants.map(({ page }) => page.close())); }
  }
});

function heldFiles(size, now) {
  return Array.from({ length: size }, (_, index) => ({
    id: `hold-${index}`, path: `Inbox/plan-${index}.md`, reason: "conflict",
    since: now - index * 1_000, saves: 1, has_theirs: index % 2 === 0, binary: false
  }));
}

test("profile collection sync refresh", { skip: !process.env.DESKTOP_REFRESH_PROFILE, timeout: 180_000 }, async () => {
  assert.ok(process.env.DESKTOP_CHROMIUM_PATH, "Use a Chromium executable with the sandbox enabled.");
  assert.ok(baselineRoot, "Set DESKTOP_BASELINE_RENDERER to the baseline build.");
  const sizes = process.env.DESKTOP_REFRESH_PROFILE === "small"
    ? [[12, 60]]
    : [[12, 60], [3_000, 100], [5_000, 5_000], [10_000, 10_000]];
  for (const [size, activitySize] of sizes) {
    const collections = Array.from({ length: size }, (_, index) => {
      const name = `Notes ${String(index).padStart(5, "0")}`;
      return collection({
        id: `c-${index}`, name, root: `/disposable/notes/${name}`, mode: "synced", log: "hosted",
        sync: { pending: 0, holds: 0, unresolved: 0, connection: "online" }
      });
    });
    const now = Date.UTC(2026, 0, 1);
    const activity = Array.from({ length: activitySize }, (_, index) => ({
      at_ms: now - index * 1_000, kind: "collection_added", collection_name: `Notes ${index}`
    }));
    const variants = [];
    try {
      for (const revision of ["baseline", "candidate"]) {
        const { page, errors } = await desktop({
          collections, activity, mockClock: false, colorScheme: "light",
          url: revision === "baseline" ? `${origin}/baseline/` : origin
        });
        const cdp = await page.context().newCDPSession(page);
        variants.push({ revision, page, cdp, errors, samples: [] });
        await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
        await page.evaluate(async (now) => {
          Date.now = () => now;
          window.fixture.setVisibility("hidden");
          await document.fonts.ready;
        }, now);
      }
      for (let pair = 0; pair < 28; pair++) {
        for (const variant of pair % 2 ? variants.toReversed() : variants) {
          await variant.page.bringToFront();
          const cpu = async () => {
            const { metrics } = await variant.cdp.send("Performance.getMetrics");
            return metrics.find(({ name }) => name === "TaskDuration").value * 1_000;
          };
          const cpuBefore = await cpu();
          const result = await variant.page.evaluate(async ({ size, capture }) => {
            const content = document.querySelector("main");
            const navigate = (label) => {
              [...document.querySelectorAll(".product-sidebar-link")].find(link => link.firstElementChild.textContent === label).click();
            };
            async function toLayout(action, done) {
              const started = performance.now();
              await new Promise(resolve => {
                const observer = new MutationObserver(() => {
                  if (!done()) return;
                  observer.disconnect();
                  resolve();
                });
                observer.observe(content, { childList: true, subtree: true, characterData: true });
                action();
              });
              content.getBoundingClientRect();
              return performance.now() - started;
            }
            const refresh = (pending) => toLayout(() => {
              window.fixture.collections[0].sync.pending = pending;
              window.fixture.collections[size - 1].sync.pending = pending;
              window.fixture.setVisibility("visible");
              window.fixture.setVisibility("hidden");
            }, () => document.querySelector(".collection-card-status span")?.textContent === (pending ? "Syncing…" : "Up to date"));
            const refreshBurst = async () => {
              let total = 0;
              for (const pending of [1, 0, 1, 0]) total += await refresh(pending);
              return total / 4;
            };
            const setFilter = (input, value) => {
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
              input.dispatchEvent(new Event("input", { bubbles: true }));
            };
            const collectionRows = () => [...document.querySelectorAll(".collection-card")].map(row => row.outerHTML);
            const openCollections = await toLayout(() => navigate("Collections"), () =>
              document.querySelectorAll(".collection-card").length === Math.min(40, size));
            const unfilteredRefresh = await refreshBurst();
            const rows = capture ? collectionRows() : undefined;
            const firstFilter = await toLayout(() => setFilter(document.querySelector('input[type="search"]'), "Notes 00000"), () =>
              document.querySelectorAll(".collection-card").length === 1);
            const filteredRefresh = await refreshBurst();
            const filteredRows = capture ? collectionRows() : undefined;
            await toLayout(() => navigate("Home"), () => !!document.querySelector(".home-collections"));
            return { samples: { openCollections, unfilteredRefresh, firstFilter, filteredRefresh }, rows, filteredRows };
          }, { size, capture: pair === 4 });
          const rendererCpu = (await cpu()) - cpuBefore;
          if (pair >= 4) variant.samples.push({ ...result.samples, rendererCpu });
          if (pair === 4) variant.output = { rows: result.rows, filteredRows: result.filteredRows };
        }
      }
      // Check large Activity DOMs after the timed samples to keep their layout
      // and garbage collection out of the collection refresh measurements.
      for (const { revision, page, samples, errors, output } of variants) {
        await nav(page, "Activity").click();
        const rows = page.locator(".activity-list li");
        await rows.nth(activitySize - 1).waitFor({ state: "attached" });
        assert.equal(await rows.count(), activitySize);
        output.activity = await page.locator(".activity-list").evaluate(list => list.outerHTML);
        await nav(page, "Settings").click();
        output.settings = await page.locator("main").innerText();
        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Commands", exact: true });
        const options = palette.getByRole("option");
        await options.first().waitFor();
        output.palette = await options.allTextContents();
        const last = `Notes ${String(size - 1).padStart(5, "0")}`;
        await palette.getByRole("combobox").fill(last);
        await options.filter({ hasText: last }).waitFor();
        output.searchedPalette = await options.allTextContents();
        assert.deepEqual(errors, []);
        assert.deepEqual(output, variants[0].output, `${revision} changed the rendered rows or Settings output`);
        const summary = Object.fromEntries(Object.keys(samples[0]).map(metric => {
          const sorted = samples.map(sample => sample[metric]).sort((a, b) => a - b);
          return [metric, { median: (sorted[11] + sorted[12]) / 2, p95: sorted[22] }];
        }));
        console.log(JSON.stringify({ revision, size, activitySize, samples, summary }));
      }
    } finally {
      await Promise.all(variants.map(({ page }) => page.close()));
    }
  }
});

test("profile held file review", { skip: !process.env.DESKTOP_HOLDS_PROFILE, timeout: 360_000 }, async () => {
  const now = Date.UTC(2026, 0, 1, 12);
  for (const [collectionCount, holdCount] of [[12, 60], [5_000, 5_000], [10_000, 10_000]]) {
    const variants = [];
    try {
      for (const revision of baselineRoot ? ["baseline", "candidate"] : ["candidate"]) {
        const { page, errors } = await desktop({
          collections: [collection(), ...Array.from({ length: collectionCount - 1 }, (_, index) =>
            collection({ id: `other-${index}`, name: `Other ${index}` }))],
          url: baselineRoot && revision === "baseline" ? `${origin}/baseline/` : origin,
          colorScheme: "light", mockClock: false
        });
        const variant = { revision, page, errors, samples: [] };
        variants.push(variant);
        await page.evaluate(({ now, holds }) => {
          Date.now = () => now;
          window.fixture.holds = holds;
          // The real preload transfers a fresh array to the renderer.
          window.mdbaseConnect.listHolds = async () => structuredClone(holds);
          window.fixture.setVisibility("hidden");
        }, { now, holds: heldFiles(holdCount, now) });
        await nav(page, "Collections").click();
        await page.evaluate(() => document.fonts.ready);
        variant.card = page.locator(".collection-card").filter({ has: page.getByRole("heading", { name: "Notes", exact: true }) });
      }
      const row = "dialog[open] .collection-holds li";
      for (let pair = 0; pair < 28; pair++) {
        for (const variant of pair % 2 ? variants.toReversed() : variants) {
          const { page, card, revision, samples } = variant;
          await page.bringToFront();
          await card.getByRole("button", { name: "Actions for Notes" }).click();
          const measured = await page.getByRole("menuitem", { name: "Turn on sync" }).evaluate(async (item, row) => {
            return new Promise(resolve => {
              const observer = new MutationObserver(() => {
                const first = document.querySelector(row);
                if (!first) return;
                observer.disconnect();
                first.getBoundingClientRect();
                resolve(performance.now() - start);
              });
              observer.observe(document.body, { childList: true, subtree: true });
              const start = performance.now();
              item.click();
            });
          }, row);
          if (pair >= 4) samples.push(measured);
          if (pair === 4) {
            variant.rows = await page.locator(row).count();
            variant.output = await page.evaluate(({ row, holdCount }) => {
              const output = [];
              const nextPage = document.querySelector(".collection-holds nav button:last-child");
              do {
                output.push(...Array.from(document.querySelectorAll(row), item => item.textContent));
                if (!nextPage || nextPage.disabled) break;
                nextPage.click();
              } while (output.length < holdCount);
              return output;
            }, { row, holdCount });
            assert.equal(variant.output.length, holdCount, revision);
          }
          await page.locator("dialog[open] .mdbase-dialog-header button").evaluate(button => button.click());
          await page.locator("dialog.modal").waitFor({ state: "detached" });
        }
      }
      for (const { revision, rows, output, samples, errors } of variants) {
        assert.deepEqual(errors, []);
        assert.deepEqual(output, variants[0].output, `${revision} changed held-file order, copy or actions`);
        const sorted = samples.toSorted((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
        console.log(JSON.stringify({ collectionCount, holdCount, revision, rows, samples, median, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] }));
      }
    } finally {
      await Promise.all(variants.map(({ page }) => page.close()));
    }
  }
});

function pendingDevices(count, collectionCount) {
  return Array.from({ length: count }, (_, index) => ({
    collection: `c-${index % collectionCount}`, device: `d-${index}`, name: `Computer ${index}`,
    kind: "desktop", sas: index % 7 === 0 ? null : String(index).padStart(6, "0")
  }));
}

test("device request pages preserve keyboard review, live codes and the selected device", async () => {
  const { page, calls, errors } = await desktop({
    collections: [collection({ id: "c-0" })], devices: pendingDevices(41, 1)
  });
  try {
    const requests = page.locator(".device-requests");
    const next = requests.getByRole("button", { name: "Next page" });
    await next.focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.command), "device:c-0/d-20");
    await nav(page, "Settings").click();
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Commands" });
    await palette.getByRole("combobox").fill("Computer 40");
    await palette.getByRole("option", { name: /Review Computer 40/ }).waitFor();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement.dataset.command === "device:c-0/d-40");
    await requests.getByText("Page 3 of 3").waitFor();
    assert.deepEqual(await calls("approveDevice"), []);
    assert.deepEqual(await calls("rejectDevice"), []);
    await page.evaluate(() => { window.fixture.devices[40].sas = null; });
    await page.clock.runFor(5_000);
    const allow = requests.getByRole("button", { name: "Allow", exact: true });
    assert.equal(await allow.isDisabled(), true);
    await page.evaluate(() => { window.fixture.devices.pop(); });
    await page.clock.runFor(5_000);
    await requests.getByText("Page 2 of 2").waitFor();
    assert.equal(await requests.locator(".approval-prompt").count(), 20);
    const last = requests.locator(".approval-prompt").last();
    await last.getByRole("button", { name: "Allow", exact: true }).click();
    assert.deepEqual(await calls("approveDevice"), [["c-0", "d-39", "000039"]]);
    await requests.waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("profile navigation to pending device requests", { skip: !process.env.DESKTOP_DEVICE_PROFILE, timeout: 600_000 }, async () => {
  assert.ok(process.env.DESKTOP_CHROMIUM_PATH && baselineRoot, "Set the sandboxed Chromium executable and baseline renderer.");
  for (const [collectionCount, deviceCount] of [[12, 60], [3000, 3000], [5000, 5000], [10000, 10000]]) {
    const collections = Array.from({ length: collectionCount }, (_, index) => collection({
      id: `c-${index}`, name: `Notes ${index}`, root: `/notes/${index}`
    }));
    const variants = [];
    try {
      for (const revision of ["baseline", "candidate"]) {
        const { page, errors } = await desktop({ collections, devices: pendingDevices(deviceCount, collectionCount),
          mockClock: false, colorScheme: "light", url: revision === "baseline" ? `${origin}/baseline/` : origin });
        variants.push({ revision, page, errors, samples: [] });
        await page.locator(".device-requests .approval-prompt").first().waitFor();
        await page.evaluate(async () => {
          window.fixture.setVisibility("hidden");
          await document.fonts.ready;
        });
      }
      for (let run = 0; run < 28; run++) {
        for (const { page, samples } of run % 2 === 0 ? variants : variants.toReversed()) {
          await page.bringToFront();
          await nav(page, "Settings").evaluate(button => button.click());
          await page.locator(".setting-row").first().waitFor();
          const elapsed = await nav(page, "Collections").evaluate(async button => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const main = document.querySelector("main");
            const start = performance.now();
            await new Promise(resolve => {
              const observer = new MutationObserver(() => {
                if (!main.querySelector(".approval-prompt") || !main.querySelector(".collection-card")) return;
                observer.disconnect();
                resolve();
              });
              observer.observe(main, { childList: true, subtree: true });
              button.click();
            });
            main.getBoundingClientRect();
            return performance.now() - start;
          });
          if (run >= 4) samples.push(elapsed);
        }
      }
      const digests = [];
      for (const { revision, page, errors, samples } of variants) {
        // Include every command ID, accessible control, disabled state and comparison code in daemon order.
        const result = await page.locator(".device-requests").evaluate(async section => {
          const rows = [];
          const next = [...section.querySelectorAll("nav button")].find(button => button.textContent === "Next page");
          do {
            rows.push(...Array.from(section.querySelectorAll(".approval-prompt"), row => row.outerHTML));
            if (!next || next.disabled) break;
            next.click();
          } while (true);
          const bytes = new TextEncoder().encode(rows.join("\n"));
          return { rows: rows.length, digest: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(",") };
        });
        assert.equal(result.rows, deviceCount);
        digests.push(result.digest);
        assert.deepEqual(errors, []);
        const sorted = samples.toSorted((a, b) => a - b);
        console.log(JSON.stringify({ collectionCount, deviceCount, revision, rows: result.rows, samples,
          median: (sorted[11] + sorted[12]) / 2, p95: sorted[22] }));
      }
      assert.equal(digests[0], digests[1], "all device prompts and commands match in order");
    } finally { await Promise.all(variants.map(({ page }) => page.close())); }
  }
});
