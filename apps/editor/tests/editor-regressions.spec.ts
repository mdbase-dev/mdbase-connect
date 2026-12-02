import { draftCheckpoints } from "./draft-checkpoints";
import { expect, test } from "@playwright/test";

import { registerEditor, waitForLocalWorkspace } from "./local-collection";

const fixture = "tests/fixtures/editor-regressions.html";

for (const folder of ["_types", "_mdbase/types", "Schemas/custom", null]) {
  test(`Settings reports the collection's types folder (${folder ?? "missing"})`, async ({ page }) => {
    await page.goto(folder ? `${fixture}?typesFolder=${encodeURIComponent(folder)}` : fixture);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const collection = page.locator("section").filter({ has: page.getByRole("heading", { name: "Collection", exact: true }) });
    await collection.getByText("Details", { exact: true }).click();
    await expect(page.locator(".fact-row").filter({ hasText: "Types folder" })).toContainText(folder ?? "Not reported");
  });
}

for (const folder of ["_mdbase/types", null]) {
  test(`Settings shows the types folder on the bundled browser replica (${folder ?? "default"})`, async ({ context, page }) => {
    await registerEditor(context);
    const query = new URLSearchParams({ scenario: "bundled-settings" });
    if (folder) query.set("typesFolder", folder);
    await page.goto(`${fixture}?${query}`);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const collection = page.locator("section").filter({ has: page.getByRole("heading", { name: "Collection", exact: true }) });
    await collection.getByText("Details", { exact: true }).click();
    await expect(collection.locator(".fact-row").filter({ hasText: "Types folder" })).toContainText(folder ?? "_types");
  });
}

test("opens the newest persisted note when there is no remembered tab", async ({ context, page }) => {
  await registerEditor(context);
  await page.goto(fixture + "?scenario=newest-note");
  await waitForLocalWorkspace(page);
  await expect(page.getByRole("status", { name: "Saved only in this browser" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note body" })).toHaveText("Body of second");
});

test("an open Private collection guides its owner to delete on the owning computer", async ({ page }) => {
  await page.goto(`${fixture}?scenario=private-delete`);
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("review");
  await page.getByRole("button", { name: "Test notes", exact: true }).click();
  await page.getByRole("button", { name: "More for Test notes" }).click();
  await page.getByRole("menuitem", { name: "Delete collection…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete on the owning computer" });
  await expect(dialog.getByText(/use the mdbase CLI on the computer that holds it/)).toBeVisible();
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Delete collection", exact: true })).toHaveCount(0);
});

test("a Private collection waiting to open explains that it will continue", async ({ page }) => {
  await page.goto(`${fixture}?scenario=private-wait`);
  await expect(page.getByRole("heading", { name: "Waiting for your computer to serve this collection" })).toBeVisible();
  await expect(page.getByText(/this app connects as soon as it can/i)).toBeVisible();
  await page.getByRole("button", { name: "Resume serving" }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("review");
});

test("an open Private collection explains a disconnect and keeps the same note open", async ({ page }) => {
  await page.goto(`${fixture}?scenario=private-reconnect`);
  const title = page.getByRole("textbox", { name: "Note title" });
  await expect(title).toHaveValue("review");
  await page.getByRole("button", { name: "Stop serving" }).click();
  const advice = page.getByText(/open the mdbase desktop app on a computer that has it/i);
  await expect(advice).toBeVisible();
  await expect(title).toHaveValue("review");
  await page.getByRole("button", { name: "Resume serving" }).click();
  await expect(advice).toHaveCount(0);
  await expect(title).toHaveValue("review");
});

test("two tabs of the same Editor build share their workspace across reloads", async ({ context, page }) => {
  await registerEditor(context);
  const workspace = (tab: typeof page) => tab.getByText("Saved only in this browser", { exact: true });
  const url = `${fixture}?scenario=tabs`;
  await page.goto(url);
  await expect(workspace(page)).toBeVisible({ timeout: 15_000 });
  const other = await context.newPage();
  await other.goto(url);
  await expect(workspace(other)).toBeVisible();
  await other.reload();
  await expect(workspace(other)).toBeVisible();
  await expect(workspace(page)).toBeVisible();
  await page.reload();
  await expect(workspace(page)).toBeVisible();
  await expect(workspace(other)).toBeVisible();
  await page.close();
  await expect(workspace(other)).toBeVisible();
  const leaders = await other.evaluate(async () =>
    (await navigator.locks.query()).held?.filter(({ name }) => name?.startsWith("mdbn-app-tabs/") && name.endsWith("/leader")).length);
  expect(leaders).toBe(1);
});

test("an already-open second Editor tab resumes editing after re-approval", async ({ context, page }) => {
  const other = await context.newPage();
  await page.goto(`${fixture}?scenario=reauth-leader`);
  await other.goto(`${fixture}?scenario=reauth-follower`);
  const note = (tab: typeof page) => tab.getByRole("textbox", { name: "Note body" });
  await expect(note(page)).toBeEditable();
  await expect(note(other)).toHaveText("Before re-approval");
  const navigations: string[] = [];
  const errors: string[] = [];
  other.on("framenavigated", frame => { if (frame === other.mainFrame()) navigations.push(frame.url()); });
  other.on("pageerror", error => errors.push(error.message));

  await page.evaluate(() => {
    const channel = new BroadcastChannel("editor-reapproval-fixture");
    channel.postMessage("removed");
    channel.close();
  });
  await expect(note(other)).toHaveCount(0);
  const popup = other.waitForEvent("popup");
  await other.getByRole("button", { name: "Request access again" }).click();
  const portal = await popup;
  await portal.getByRole("button", { name: "Approve access" }).click();
  await expect(note(other)).toBeEditable();
  await expect(note(page)).toBeEditable();
  await note(other).fill("Saved after re-approval");
  type FixtureWindow = Window & { reapprovalFixture: import("@mdbase-dev/sdk/testing").TestApp };
  await expect.poll(() => other.evaluate(() =>
    (window as FixtureWindow).reapprovalFixture.replica().allRecords[0].body)).toBe("Saved after re-approval");
  expect(await other.evaluate(() => (window as FixtureWindow).reapprovalFixture.controls.observedActions()
    .filter(call => call.action === "assess").length)).toBe(1);
  expect(navigations).toEqual([]);
  expect(errors).toEqual([]);
});

test("history recognizes this Editor and describes the earliest external version", async ({ page }) => {
  await page.goto(fixture);
  await page.getByRole("button", { name: "Version history", exact: true }).click();
  const history = page.getByRole("complementary", { name: "Version history" });
  await expect(history.getByText("You, in mdbase editor", { exact: true })).toBeVisible();
  await expect(history.getByText("You, on the web", { exact: true })).toBeVisible();
  await expect(history.getByText("Edited outside mdbase")).toBeVisible();
  await expect(history.getByText("This is the earliest version mdbase has for this note.")).toBeVisible();
  await expect(history.getByText(/no longer kept|history goes back/i)).toHaveCount(0);
});

test("closing Properties acknowledges an invalid edit and retains the saved value", async ({ page }) => {
  await page.goto(fixture);
  const properties = page.getByRole("button", { name: "Note properties", exact: true });
  await properties.click();
  const rating = page.getByRole("textbox", { name: "rating" });
  await rating.fill("9");
  await rating.press("Tab");
  await expect(page.getByText("Enter 5 or less.")).toBeVisible();
  await page.getByRole("button", { name: "Close properties" }).click();
  await expect(page.getByText("Invalid property edits were discarded.")).toBeVisible();
  await properties.click();
  await expect(rating).toHaveValue("3");
  await rating.fill("5");
  await rating.press("Tab");
  await page.getByRole("button", { name: "Close properties" }).click();
  await properties.click();
  await expect(rating).toHaveValue("5");
});

test("the self-hosted form reports invalid codes and sends a full pasted code", async ({ page, context, baseURL }) => {
  // The direct SDK requires an HTTPS app origin. Serve the built fixture there
  // through Playwright, using only the local test server for bytes.
  const origin = "https://editor-direct.test";
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: new URL(url.pathname + url.search, baseURL).href }) });
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const submitted: (string | Buffer)[] = [];
  await page.routeWebSocket("wss://server.example/_mdbase/pair", (socket) => {
    socket.onMessage((message) => {
      submitted.push(message);
      socket.close();
    });
  });
  await page.goto(`${origin}/${fixture}?scenario=pairing`);
  await page.getByLabel("Server address or invitation link").fill("https://server.example");
  const code = page.getByLabel("8-digit pairing code");
  const submit = page.getByRole("button", { name: "Pair and open collection" });
  for (const input of ["", "12345", "12 34 56", "123456789"]) {
    await code.fill(input);
    await submit.click();
    await expect(page.getByRole("alert")).toHaveText("Enter the eight-digit pairing code.");
    await expect(code).toBeFocused();
    await expect(code).toHaveAccessibleDescription("Enter the eight-digit pairing code.");
    expect(submitted).toEqual([]);
  }
  const grouped = "12 34-5678";
  await page.evaluate((text) => navigator.clipboard.writeText(text), grouped);
  await code.selectText();
  await code.press("Control+v");
  await expect(code).toHaveValue(grouped);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await submit.click();
  await expect.poll(() => submitted).toEqual(["12345678"]);
});

test("the initial and reloaded 10k inventories each report a first page and a complete scan", async ({ page }) => {
  await page.goto(`${fixture}?scenario=large-inventory`);
  const editor = page.frameLocator('iframe[title="Editor"]');
  const marks = () => editor.locator("body").evaluate(() =>
    performance.getEntriesByType("mark").filter(mark => mark.name.startsWith("mdbase:editor:inventory:"))
      .map(mark => [mark.name, (mark as PerformanceMark).detail]));
  const expected = [
    ["mdbase:editor:inventory:start", { records: 0 }],
    ["mdbase:editor:inventory:first-page", { records: 500 }],
    ["mdbase:editor:inventory:complete", { records: 10_000 }]
  ];
  await expect.poll(marks, { timeout: 20_000 }).toEqual(expected);
  const frame = page.frames().find(frame => frame.url().includes("scenario=offline-editor"))!;
  await Promise.all([frame.waitForNavigation(), frame.evaluate(() => location.reload())]);
  await expect.poll(marks, { timeout: 20_000 }).toEqual(expected);
});

for (const reload of [true, false]) {
  test(`an offline edit survives a rejected write in Chromium (reload ${reload})`, async ({ page, context }) => {
    type ReplicaWindow = Window & { offlineFixture: import("@mdbase-dev/sdk/testing").TestApp };
    await page.goto(`${fixture}?scenario=offline-replica`);
    const editor = page.frameLocator('iframe[title="Editor"]');
    const body = editor.getByRole("textbox", { name: "Note body" });
    await expect(body).toHaveText("Base text");
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/mdbase-shell-sw.js", { type: "module" });
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await context.setOffline(true);
    await page.evaluate(() => (window as ReplicaWindow).offlineFixture.replica().setOnline(false));
    await body.fill("Browser offline edit");
    await expect.poll(async () => (await page.evaluate(draftCheckpoints))
      .some(row => row.body === "Browser offline edit" && !!row.capture)).toBe(true);
    await expect(editor.getByText("Saved on this device · syncs automatically when online", { exact: true }).first()).toBeVisible();
    if (reload) {
      const navigation = page.waitForEvent("framenavigated", frame => frame.url().endsWith("?scenario=offline-editor"));
      await editor.locator("body").evaluate(() => location.reload());
      const reloaded = await navigation;
      expect(await reloaded.evaluate(() => navigator.onLine)).toBe(false);
      await expect(body).toHaveText("Browser offline edit");
      await expect(body).not.toBeEditable();
      await expect(editor.getByRole("status", { name: "Unsaved draft found" })).toBeVisible();
    }
    const [checkpoint] = await page.evaluate(draftCheckpoints);
    await context.setOffline(false);
    await page.evaluate(mutationId => {
      const replica = (window as ReplicaWindow).offlineFixture.replica();
      replica.reject(mutationId, { code: "conflict", reason: "revision", recovery: "refresh", message: "Concurrent change" });
      replica.editElsewhere(replica.allRecords[0].id, { body: "Concurrent remote edit" });
      replica.setOnline(true);
    }, checkpoint.capture!.ref.mutationId);
    await expect(body).toHaveText("Browser offline edit");
    if (reload) {
      const recovery = editor.getByRole("status", { name: "Unsaved draft found" });
      await recovery.getByText("Review recovered text").click();
      await expect(recovery).toContainText("Concurrent remote edit");
      await recovery.getByRole("button", { name: "Restore unsaved edits" }).click();
    } else {
      await editor.getByRole("button", { name: "Keep my edits" }).click();
    }
    await expect.poll(() => page.evaluate(() =>
      (window as ReplicaWindow).offlineFixture.replica().allRecords[0].body)).toBe("Browser offline edit");
  });
}

test("a clipboard paste over the SDK budget leaves the editor and the replica unchanged", async ({ page, context }) => {
  type ReplicaWindow = Window & { offlineFixture: import("@mdbase-dev/sdk/testing").TestApp };
  await page.goto("tests/fixtures/editor-regressions.html?scenario=offline-replica");
  const app = page.frameLocator('iframe[title="Editor"]');
  const body = app.getByRole("textbox", { name: "Note body", exact: true });
  await expect(body).toBeEditable();
  const before = await body.innerText();
  const stored = () => page.evaluate(() => (window as ReplicaWindow).offlineFixture.replica().allRecords[0].body);
  const original = await stored();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await page.evaluate(() => navigator.clipboard.writeText("a".repeat(8_388_609)));
  await body.focus();
  await body.press("End");
  await body.press("Control+v");
  await expect(app.getByText("This note is too large or too many notes are open.")).toBeVisible();
  expect((await body.innerText()).length).toBe(before.length);
  expect(await body.innerText()).toBe(before);
  expect(await stored()).toBe(original);
  await body.fill("Admitted next");
  await expect.poll(stored).toBe("Admitted next");
});
