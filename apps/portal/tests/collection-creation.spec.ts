import { createRequire } from "node:module";
import type { Page } from "@playwright/test";
import { expect, openScenario, test } from "./review/fixture";
import { clock } from "./review/scenarios.mjs";

const { AxeBuilder } = createRequire(new URL("../../editor/package.json", import.meta.url))("@axe-core/playwright");
const endpoint = "**/v1/account/collections";
const name = "Field notes for next season";
const retryCopy = "Your collection may already exist. Retry to finish setting up the same collection.";

async function openCreation(page: Page) {
  await page.getByRole("button", { name: "Add collection", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add collection" });
  await dialog.getByRole("button", { name: /^New collection/ }).click();
  await dialog.getByRole("textbox", { name: "Collection name" }).fill(name);
  return dialog;
}

for (const { profile, limit, used, upgrade } of [
  { profile: "free_v1", limit: 1, used: 1, upgrade: true },
  { profile: "free_v1", limit: 1, used: 10, upgrade: false },
  { profile: "plus_v1", limit: 10, used: 10, upgrade: false },
  { profile: "custom_pro", limit: 25, used: 25, upgrade: false },
  { profile: "custom_team", limit: 250, used: 253, upgrade: false }
]) {
  test(`quota refusal shows ${profile}'s next step with ${used} used and a limit of ${limit}`, async ({ page }) => {
    await page.route(url => url.pathname === "/v1/me", async route => {
      const response = await route.fetch();
      const overview = await response.json();
      overview.subscription = { kind: "entitled", profiles: [profile],
        limits: { max_hosted_collections: limit }, usage: { hosted_collections: used } };
      overview.billing = { available: true, plus: null, plus_limits: { max_hosted_collections: 10 } };
      await route.fulfill({ response, json: overview });
    });
    await page.route(endpoint, route => route.fulfill({
      status: 429, json: { error: { code: "account_collection_quota_exceeded", message: "If you're on Free, upgrade to Plus." } }
    }));
    await openScenario(page, "typical-account");
    const dialog = await openCreation(page);
    await dialog.getByRole("button", { name: "Create", exact: true }).press("Enter");
    await expect(dialog.getByRole("alert")).toContainText(`Your plan allows ${limit} ${limit === 1 ? "collection" : "collections"} to sync. You're using ${used}.`);
    await expect(dialog.getByRole("alert")).toContainText("delete a synced collection you own");
    await expect(dialog.getByRole("link", { name: "Upgrade to Plus" })).toHaveCount(upgrade ? 1 : 0);
    await expect(dialog.getByRole("button", { name: "Retry creation" })).toHaveCount(0);
    const back = dialog.getByRole("button", { name: "Back to collections" });
    await expect(back).toBeFocused();
    if (upgrade) expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await back.press("Enter");
    await expect(page.getByRole("button", { name: "Add collection", exact: true })).toBeFocused();
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const failure of ["server error", "network loss", "timeout"] as const) {
  test(`creation is pending before a ${failure} and safely reuses the request on retry`, async ({ page }) => {
    if (failure === "timeout") await page.clock.install({ time: new Date(clock) });
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const { promise: received, resolve: confirm } = Promise.withResolvers<void>();
    const requests: unknown[] = [];
    await page.route(endpoint, async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length !== 1) return route.continue();
      if (failure !== "server error") {
        // The server commits. The browser never sees that response.
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
      }
      confirm();
      await hold;
      if (failure === "server error") return route.fulfill({ status: 503, json: { error: { code: "busy" } } });
      if (failure === "network loss") return route.abort("failed");
    });
    try {
      await openScenario(page, "typical-account");
      const dialog = await openCreation(page);
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      await received;
      await expect(dialog.getByRole("status")).toHaveText("Creating your collection. This can take a moment.");
      await expect(dialog.getByRole("button", { name: "Creating…" })).toBeDisabled();
      await expect(dialog.getByText(retryCopy)).toHaveCount(0);
      if (failure === "timeout") await page.clock.fastForward(30_000);
      release();
      await expect(dialog.getByRole("status")).toHaveText(retryCopy);
      await expect(dialog.getByText(/refresh before/i)).toHaveCount(0);
      await expect(dialog.getByRole("textbox")).toBeDisabled();
      if (failure === "network loss") {
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
        await page.reload();
        await page.getByRole("button", { name: "Add collection", exact: true }).click();
        await expect(dialog.getByRole("status")).toHaveText(retryCopy);
      }
      const retry = dialog.getByRole("button", { name: "Retry creation" });
      await expect(retry).toBeFocused();
      await retry.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Collections", exact: true }).click();
      await expect(page.getByRole("link", { name, exact: true })).toHaveCount(1);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
    } finally {
      release();
    }
  });
}

test("an immutable request conflict directs the user back to their collections", async ({ page }) => {
  await page.route(endpoint, route => route.fulfill({
    status: 409, json: { error: { code: "creation_intent_mismatch", message: "Retry this same request." } }
  }));
  await openScenario(page, "typical-account");
  const dialog = await openCreation(page);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("This creation request can't be retried. Check your collections before starting another.");
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Retry creation" })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await dialog.getByRole("button", { name: "Back to collections" }).press("Enter");
  await expect(dialog).toBeHidden();
  await page.reload();
  await page.getByRole("button", { name: "Add collection", exact: true }).click();
  await dialog.getByRole("button", { name: /^New collection/ }).click();
  await expect(dialog.getByRole("textbox", { name: "Collection name" })).toHaveValue("");
});

test("Retry in tab A reuses the creation completed by tab B", async ({ page, context }) => {
  const requests: Array<{ request_id: string }> = [];
  await context.route(endpoint, async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length > 1) return route.continue();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await route.fulfill({ status: 503, json: { error: { code: "busy" } } });
  });
  await openScenario(page, "typical-account");
  const first = await openCreation(page);
  await first.getByRole("button", { name: "Create", exact: true }).click();
  const retry = first.getByRole("button", { name: "Retry creation" });
  await expect(retry).toBeEnabled();

  const other = await context.newPage();
  await other.goto("/collections");
  await other.getByRole("button", { name: "Add collection", exact: true }).click();
  await other.getByRole("button", { name: "Retry creation" }).click();
  await expect(other.getByRole("dialog", { name: "Add collection" })).toBeHidden();
  await expect(other.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  await other.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(other.getByRole("link", { name, exact: true })).toHaveCount(1);

  await retry.click();
  await expect(first).toBeHidden();
  expect(requests.map(request => request.request_id)).toEqual(Array(3).fill(requests[0].request_id));
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(page.getByRole("link", { name, exact: true })).toHaveCount(1);
});
