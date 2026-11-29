import { createRequire } from "node:module";
import type { Page } from "@playwright/test";
import { expect, openScenario, test } from "./review/fixture";
import { authorizationId, clock, scenarios } from "./review/scenarios.mjs";

// Use the workspace's existing axe installation for browser checks.
const { AxeBuilder } = createRequire(new URL("../../editor/package.json", import.meta.url))("@axe-core/playwright");
test.describe.configure({ mode: "parallel" });

async function auditPage(page: Page, state: string, width: number) {
  await page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  const audit = await new AxeBuilder({ page }).analyze();
  expect.soft(audit.violations.map(rule => ({ id: rule.id, nodes: rule.nodes.map(node => ({ target: node.target, summary: node.failureSummary })) })), state).toEqual([]);
  // Axe's text checks do not cover placeholder pseudo-elements or control borders.
  const controlContrast = await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const paint = (color: string) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
    const luminance = () => {
      const channels = ctx.getImageData(0, 0, 1, 1).data.slice(0, 3);
      const linear = Array.from(channels, channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const contrast = (foreground: number, background: number) =>
      (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    const results: { control: string; feature: string; ratio: number }[] = [];
    const modal = document.querySelector("dialog:modal");
    // Language selectors use a visible value and chevron in the borderless footer.
    const bordered = ".mdbase-field, .mdbase-select:not(.theme-select), .mdbase-checkbox, .mdbase-switch";
    const selector = `${bordered}, input:placeholder-shown, textarea:placeholder-shown`;
    for (const control of (modal ?? document).querySelectorAll<HTMLElement>(selector)) {
      if (!control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || control.matches(":disabled, [aria-disabled=true]")) continue;
      const layers: string[] = [];
      for (let node = control.parentElement; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
      const paintBackdrop = () => {
        paint(getComputedStyle(document.documentElement).colorScheme === "dark" ? "#000" : "#fff");
        layers.forEach(paint);
      };
      const style = getComputedStyle(control);
      const record = (feature: string, ratio: number, minimum: number) => {
        if (ratio < minimum) results.push({ control: control.getAttribute("aria-label") ?? control.className, feature, ratio });
      };
      if (control.matches(bordered)) {
        paintBackdrop();
        const adjacent = luminance();
        paint(style.backgroundColor);
        paint(style.borderTopColor);
        record("border", contrast(luminance(), adjacent), 3);
      }
      if (control.matches(":placeholder-shown")) {
        paintBackdrop();
        paint(style.backgroundColor);
        const background = luminance();
        const placeholder = getComputedStyle(control, "::placeholder");
        ctx.globalAlpha = Number(placeholder.opacity);
        paint(placeholder.color);
        ctx.globalAlpha = 1;
        record("placeholder", contrast(luminance(), background), 4.5);
      }
    }
    return results;
  });
  expect.soft(controlContrast, `${state} control contrast`).toEqual([]);
  if (width === 390 || width === 1280) {
    const undersized = await page.evaluate(mobile => {
      const scope = document.querySelector("dialog:modal") ?? document;
      const selector = mobile
        ? 'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=option], [role=switch]'
        : ".connect-nav-group > a, .language-setting button, .connect-row > a";
      const misses = new Set<string>();
      for (const control of scope.querySelectorAll<HTMLElement>(selector)) {
        if (!control.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
          || control.closest("[inert]") || control.matches(":disabled")) continue;
        // Clicking an associated label activates its input. Collection links stretch across their row.
        const labels = control instanceof HTMLInputElement ? control.labels ?? [] : [];
        const targets = [control, ...labels];
        if (targets.some(target => {
          const box = target.getBoundingClientRect();
          return box.width >= 44 && box.height >= 44;
        })) continue;
        if (control.matches(".connect-collection-link")) {
          const after = getComputedStyle(control, "::after");
          if (after.position === "absolute" && parseFloat(after.width) >= 44 && parseFloat(after.height) >= 44) continue;
        }
        misses.add(control.getAttribute("aria-label") || control.className || control.textContent!.trim());
      }
      return [...misses];
    }, width === 390);
    expect.soft(undersized, `${state} targets below 44 × 44 CSS pixels`).toEqual([]);
  }
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), state).toBeLessThanOrEqual(width);
}

const managementStates = ["heavy-account", "applications", "computers", "account-sessions", "collection-access", "authorization-review"];

async function auditDialogs(page: Page, width: number) {
  const dialog = page.getByRole("dialog");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const auditDialog = async (name: string) => {
    await expect(page.getByRole("dialog", { name, exact: true })).toBeVisible();
    await auditPage(page, name, width);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  };
  const menuAction = async (trigger: string, action: string, name: string) => {
    await button(trigger).click();
    await auditPage(page, trigger, width);
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    await auditDialog(name);
  };

  await openScenario(page, "typical-account");
  if (width <= 390) {
    await button("Open menu").click();
    await auditDialog("Navigation");
  }
  await page.keyboard.press("Control+k");
  await auditDialog("Commands");
  await page.keyboard.press("?");
  await auditDialog("Keyboard shortcuts");
  await page.keyboard.press("c");
  await auditDialog("Add collection");
  await page.keyboard.press("c");
  await dialog.getByRole("button", { name: /^New collection/ }).click();
  await dialog.getByRole("textbox").focus();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await auditDialog("Add collection");
  await page.keyboard.press("c");
  await dialog.getByRole("button", { name: /^A folder on this computer/ }).click();
  await auditDialog("Add collection");

  await openScenario(page, "collection-storage");
  await menuAction("Actions for Shared research library", "Rename", "Rename Shared research library");
  await button("Actions for Shared research library").click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await dialog.getByRole("textbox").fill("Shared research library");
  await auditDialog("Delete Shared research library?");
  await button("Disconnect").click();
  await auditDialog("Disconnect Studio Markdown folder?");

  await openScenario(page, "new-cloud-copy");
  await page.route("**/v1/next/collections/native-cloud/mode", route => route.fulfill({ json: {
    collection_id: "native-cloud", current_mode: "cloud_copy", execution_available: true,
    change: { request_id: "mode-change", source_mode: "cloud_copy", target_mode: "private", phase: "finishing" }
  } }));
  await page.goto("/storage?collection=native-cloud");
  await button("Stop this switch").click();
  await auditDialog("Stop this switch to Private?");

  await openScenario(page, "collection-invitation");
  await button("Remove").first().click();
  await auditDialog("Remove Sam Okafor from Shared research library?");
  await button("Cancel").click();
  await auditDialog("Cancel this collection invitation?");
  await button("Invite person").click();
  await expect(page.getByRole("textbox", { name: "Email address" })).toBeVisible();
  await auditPage(page, "collection invitation form", width);
  const email = page.getByRole("textbox", { name: "Email address" });
  await email.fill("draft@example.com");
  await page.locator(".connect-sharing-form").getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(button("Invite person")).toBeFocused();
  await button("Invite person").press("Enter");
  await expect(email).toBeFocused();
  await expect(email).toHaveValue("draft@example.com");

  await openScenario(page, "app-installations");
  const app = page.locator('[data-command="app:app-0"]');
  await app.locator(":scope > summary").press("Enter");
  await expect(button("Remove installation")).toBeVisible();
  await auditPage(page, "expanded installation details", width);
  await button("Remove installation").click();
  await auditDialog("Remove installation asknotes of TaskNotes?");
  await button("Revoke collection access").click();
  await auditDialog("Revoke TaskNotes access to Field research?");
  await app.locator(".connect-grant > summary").first().press("Enter");
  await app.getByRole("button", { name: "Revoke", exact: true }).first().click();
  await auditDialog("Revoke access to Coastal restoration?");
  await button("Revoke app").click();
  await auditDialog("Revoke TaskNotes?");

  await openScenario(page, "computers");
  await menuAction("Actions for Studio MacBook", "Rename", "Rename Studio MacBook");
  await button("Actions for Studio MacBook").click();
  await page.getByRole("menuitem", { name: "Revoke", exact: true }).click();
  await auditDialog("Revoke Studio MacBook?");

  await openScenario(page, "account-sessions");
  await button("Change password").press("Enter");
  await expect(button("Cancel")).toBeFocused();
  await page.keyboard.press("Tab");
  const currentPassword = page.getByLabel("Current password", { exact: true });
  await expect(currentPassword).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(currentPassword).toHaveAttribute("aria-invalid", "true");
  await auditPage(page, "password change with an invalid field", width);
  const passwordTargets = page.locator(".connect-account-row-stack :is(input, button)");
  await expect(passwordTargets).toHaveCount(5);
  expect(await passwordTargets.evaluateAll(controls => controls.every(control => {
    const box = control.getBoundingClientRect();
    return box.width >= 44 && box.height >= 44;
  }))).toBe(true);
  await currentPassword.fill("review-only");
  await button("Cancel").press("Enter");
  await expect(button("Change password")).toBeFocused();
  await button("Change password").press("Enter");
  await expect(currentPassword).toHaveValue("review-only");
  await button("Cancel").press("Enter");
  for (const [action, name] of [
    [button("Sign out other sessions"), "Sign out other sessions?"],
    [page.locator("[data-list-item]").filter({ hasText: "Travel Safari" }).getByRole("button", { name: "Sign out", exact: true }), "Sign out Travel Safari?"],
    [button("Sign out of this browser"), "Sign out of this browser?"],
    [button("Delete account…"), "Delete account"],
  ] as const) {
    await expect(action).toBeVisible();
    await action.click();
    await auditDialog(name);
  }
}

const auditViewport = (width: number) => ({ width, height: width === 390 ? 844 : width === 1280 ? 800 : 812 });

for (const width of [360, 390, 768, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Portal routes pass axe at ${width}px in ${colorScheme}`, async ({ page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize(auditViewport(width));
      await page.emulateMedia({ colorScheme });
      for (const scenario of width === 768 ? managementStates : scenarios.map(({ name }) => name)) {
        await openScenario(page, scenario);
        await expect(page.locator("html")).toHaveCSS("color-scheme", colorScheme);
        await auditPage(page, scenario, width);
        if (scenario === "applications") {
          await page.locator(".connect-application > summary").first().press("Enter");
          await expect(page.getByRole("button", { name: "Revoke app" })).toBeVisible();
          await auditPage(page, "expanded app access", width);
        }
        if (scenario === "feedback") {
          const dialog = page.getByRole("dialog");
          await dialog.getByText("What gets sent", { exact: true }).click();
          await dialog.getByRole("textbox").first().fill("Collection picker feedback");
          await auditPage(page, "expanded feedback details", width);
        }
      }
    });
    if (width !== 768) test(`Portal dialogs pass axe at ${width}px in ${colorScheme}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(auditViewport(width));
      await page.emulateMedia({ colorScheme });
      await auditDialogs(page, width);
    });
  }
}

for (const width of [360, 390, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`large approval picker keeps offscreen choices reachable at ${width}px in ${colorScheme}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(auditViewport(width));
      await page.emulateMedia({ colorScheme });
      await openScenario(page, "performance-1000");
      await page.goto(`/authorize/${authorizationId}`);
      const picker = page.getByRole("combobox", { name: "Choose a collection" });
      const choices = page.locator(".collection-picker-option");
      await expect(choices).toHaveCount(1000);
      await picker.press("ArrowUp");
      await expect(choices.last()).toBeInViewport();
      await expect(picker).toHaveAttribute("aria-activedescendant", (await choices.last().getAttribute("id"))!);
      await expect(picker).toBeFocused();
      await expect(page.getByRole("option", { selected: true })).toHaveCount(0);
      await auditPage(page, "approval picker", width);
      await picker.fill("coastal survey");
      await expect(choices).toHaveCount(1);
      await expect(picker).not.toHaveAttribute("aria-activedescendant");
    });

    test(`1,000 collections pass axe at ${width}px in ${colorScheme}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(auditViewport(width));
      await page.emulateMedia({ colorScheme });
      await openScenario(page, "performance-1000");
      const rows = page.locator(".connect-collections-list [data-list-item]");
      await expect(rows).toHaveCount(1000);
      await auditPage(page, "1,000 collections", width);

      const filter = page.getByRole("searchbox", { name: "Filter collections" });
      await filter.fill("  RESEARCH  computer rig-25 ");
      await expect(rows).toHaveCount(39);
      await auditPage(page, "filtered collections", width);
      await filter.press("ArrowDown");
      await expect(rows.first().locator(".connect-collection-link")).toBeFocused();
      await filter.fill("unmatched collection");
      await page.getByRole("button", { name: "Clear filter" }).press("Enter");
      await expect(filter).toBeFocused();
      await expect(rows).toHaveCount(1000);

      await page.getByRole("heading", { name: "Collections", exact: true }).focus();
      await page.keyboard.press("k");
      await expect(rows.last().locator(".connect-collection-link")).toBeFocused();
      await expect(rows.last()).toBeInViewport();
      await page.keyboard.press("Control+k");
      const command = page.getByRole("combobox");
      await command.fill("Workshop recipes");
      await expect(page.getByRole("option", { name: /Workshop recipes/ }).first()).toBeVisible();
      await command.press("Escape");
      await expect(rows.last().locator(".connect-collection-link")).toBeFocused();

      for (const [shortcut, title] of [["a", "Apps"], ["o", "Computers"], ["u", "Account"], ["c", "Collections"]]) {
        await page.keyboard.press("g");
        await page.keyboard.press(shortcut);
        await expect(page.getByRole("heading", { name: title, exact: true })).toBeFocused();
      }
      await expect(rows).toHaveCount(1000);
    });
  }
}

for (const width of [390, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`last computer actions keep their target and focus at ${width}px in ${colorScheme}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(auditViewport(width));
      await page.emulateMedia({ colorScheme });
      await openScenario(page, "computers-1000");
      const rows = page.locator(".connect-computer-row");
      await expect(rows).toHaveCount(1000);
      await auditPage(page, "1,000 computers", width);
      const row = rows.last();
      const trigger = row.getByRole("button", { name: "Actions for Research computer rig-1000" });
      await trigger.focus();
      const bounds = await trigger.boundingBox();
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      await trigger.press("Enter");
      await page.getByRole("menuitem", { name: "Rename" }).press("Enter");
      const dialog = page.getByRole("dialog", { name: "Rename Research computer rig-1000" });
      await expect(dialog.getByRole("textbox")).toBeFocused();
      await dialog.getByRole("textbox").fill("Draft");
      await dialog.press("Escape");
      await expect(row).toBeFocused();
      await expect(trigger).toBeVisible();
      await trigger.press("Enter");
      await page.getByRole("menuitem", { name: "Revoke" }).press("Enter");
      await page.getByRole("dialog", { name: "Revoke Research computer rig-1000?" }).press("Escape");
      await expect(trigger).toBeFocused();
      await expect(rows).toHaveCount(1000);
    });
  }
}

test("keyboard navigation focuses the destination and Escape returns to the mobile menu button", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 812 });
  await openScenario(page, "typical-account");
  const menu = page.getByRole("button", { name: "Open menu" });
  await menu.press("Enter");
  const navigation = page.getByRole("dialog", { name: "Navigation" });
  await expect(navigation).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.press("Enter");
  await navigation.getByRole("link", { name: "Computers" }).press("Enter");
  const heading = page.getByRole("heading", { name: "Computers", exact: true });
  await expect(heading).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Actions for Studio MacBook" })).toBeFocused();
});

test("clearing a filter from its empty state returns keyboard focus to search", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 812 });
  await openScenario(page, "heavy-account");
  const filter = page.getByRole("searchbox", { name: "Filter collections" });
  await filter.fill("unmatched collection");
  await page.getByRole("button", { name: "Clear filter" }).press("Enter");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue("");
  await expect(page.locator(".connect-collections-list [data-list-item]")).toHaveCount(66);
});

test("app permissions mount on first expansion and keep a draft across collapse", async ({ page }) => {
  await openScenario(page, "applications");
  const app = page.locator('[data-command="app:app-0"]');
  const appSummary = app.locator(":scope > summary");
  await appSummary.press("Enter");
  const grant = app.locator("details.connect-grant").first();
  const summary = grant.locator(":scope > summary");
  await expect(summary).toBeVisible();
  await expect(grant.locator(".connect-grant-body")).toHaveCount(0);
  await summary.press("Enter");
  const firstPermission = grant.getByRole("checkbox").first();
  await expect(firstPermission).toBeChecked();
  await firstPermission.uncheck();
  await summary.press("Enter");
  await appSummary.press("Enter");
  await appSummary.press("Enter");
  await summary.press("Enter");
  await expect(firstPermission).not.toBeChecked();
  await expect(grant.getByRole("button", { name: "Save narrower access" })).toBeEnabled();
});

test("an open Apps view updates after another tab deletes a collection during a refresh", async ({ page, context }) => {
  await openScenario(page, "applications");
  const deletingTab = await context.newPage();
  await deletingTab.goto("/storage?collection=hosted-0");
  const reader = page.locator('[data-command="app:app-1"]');
  const summary = reader.locator(":scope > summary");
  await expect(summary).toContainText("2 collections");
  await summary.press("Enter");
  await expect(reader.getByRole("button", { name: "Revoke app" })).toBeVisible();

  const { promise: hold, resolve: release } = Promise.withResolvers<void>();
  const { promise: captured, resolve: capture } = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(url => url.pathname === "/v1/me", async route => {
    if (++reads !== 1) return route.continue();
    const oldOverview = await route.fetch();
    capture();
    await hold;
    await route.fulfill({ response: oldOverview });
  });
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await captured;
    await expect(page.locator("main")).toHaveAttribute("aria-busy", "true");
    await deletingTab.getByRole("button", { name: "Actions for Shared research library" }).click();
    await deletingTab.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const dialog = deletingTab.getByRole("dialog", { name: "Delete Shared research library?" });
    await dialog.getByRole("textbox").fill("Shared research library");
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    await expect(dialog).toHaveCount(0);
    expect(reads).toBe(1);
  } finally {
    release();
  }
  await expect(summary.getByText("1 collection", { exact: true })).toBeVisible({ timeout: 3_000 });
  await expect(reader.getByRole("button", { name: "Revoke app" })).toBeVisible();
  expect(reads).toBe(2);
});

test("mounts permission and installation controls only after their app is expanded", async ({ page }) => {
  const heavy = structuredClone(scenarios.find(scenario => scenario.name === "heavy-account")!.state.overview);
  heavy.installation_access = Array.from({ length: 80 }, (_, index) => ({
    application_id: "app-0", application_family_id: "app-0", application_name: "TaskNotes", icon: null,
    application_origin: "https://tasknotes.mdbase.dev", device_kind: "app-runtime", created_at: clock,
    connector_id: `connector-${index}`, installation_id: `installation-${index}`, create_collections: false,
    collection_id: "collection-0", collection_name: "Field research", sync: "cloud_copy", available: true,
    role: "owner", approved_optional_file_actions: []
  }));
  await page.route(url => url.pathname === "/v1/me", route => route.fulfill({ json: heavy }));
  await openScenario(page, "applications");
  await expect(page.locator(".connect-application > summary")).toHaveCount(4);
  await expect(page.locator(".connect-application-body")).toHaveCount(0);
  const app = page.locator('[data-command="app:app-0"]');
  const summary = app.locator(":scope > summary");
  await summary.press("Enter");
  await expect(app.getByText("80 installations", { exact: true })).toBeVisible();
  await expect(page.locator(".connect-application-body")).toHaveCount(1);
  await expect(app.locator(".connect-grant.mdbase-disclosure")).toHaveCount(heavy.grants.length / 4);
  await expect(app.getByRole("button", { name: "Remove installation" })).toHaveCount(80);
  await summary.press("Enter");
  await expect(app.getByRole("button", { name: "Remove installation" })).toHaveCount(0);
});
