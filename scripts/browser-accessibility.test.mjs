import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "@playwright/test";
import { auditPortalInstallationApproval } from "./portal-installation-approval-audit.mjs";

const roots = {
  portal: resolve("apps/portal/dist"),
  desktop: resolve("apps/desktop/dist/renderer"),
  editor: resolve("apps/editor/dist")
};
const servers = await Promise.all(
  Object.values(roots).map((root) => serveStaticApplication(root))
);
const browser = await chromium.launch({ headless: true });

try {
  await auditPortalLoading();
  await auditPortalLogin();
  await auditPortalDevLogin();
  await auditPortalSignup();
  await auditPortalRecovery();
  await auditPortalUnsubscribe();
  await auditPortalManagement();
  await auditPortalColdStartAuthorization();
  await auditPortalColdStartAuthorization({ atomic: true });
  await auditPortalExpiredAuthorization();
  await auditPortalDeviceAuthorization();
  await auditPortalInstallationApproval(localPage, servers[0].origin);
  if (!process.argv.includes("--portal-only")) {
    await auditDesktopRoutes();
  }
  console.log(
    "Browser accessibility passed: landmarks, names, headings, keyboard reachability, and reduced motion."
  );
} finally {
  await browser.close();
  await Promise.all(
    servers.map(
      ({ server }) =>
        new Promise((resolveClose) => server.close(resolveClose))
    )
  );
}

async function localPage(options) {
  const page = await browser.newPage(options);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return servers.some(({ origin }) => url.origin === origin)
      ? route.continue()
      : route.abort("blockedbyclient");
  });
  return page;
}

async function auditPortalLoading() {
  const page = await localPage();
  let releaseRequests;
  const pending = new Promise((resolve) => { releaseRequests = resolve; });
  await page.route("**/v1/**", async (route) => {
    await pending;
    await route.abort();
  });
  try {
    await page.goto(`${servers[0].origin}/authorize/11111111-1111-4111-8111-111111111111`);
    await page.getByRole("heading", { name: "Review app access", exact: true }).waitFor();
    await page.getByRole("status").filter({ hasText: "Loading the request…" }).waitFor();
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      for (const width of [320, 390, 640, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const layout = await page.evaluate(() => ({
          edges: [...document.querySelectorAll(".approval-page > .product-brand, .approval-page .product-brand-mark, .signed-out-preferences .theme-select, .authorization-panel > p[role]")].map((element) => {
            const { left, right } = element.getBoundingClientRect();
            return { left, right };
          }),
          overflow: document.documentElement.scrollWidth > innerWidth
        }));
        // Brand row, mark, language picker, theme picker, and status copy.
        assert.equal(layout.edges.length, 5);
        for (const edge of layout.edges) {
          assert.ok(edge.left >= 20 && edge.right <= width - 20,
            `portal loading ${colorScheme}/${width}: branding and status retain a 20px viewport inset`);
        }
        assert.equal(layout.overflow, false, `portal loading ${colorScheme}/${width}: no horizontal overflow`);
      }
    }
  } finally {
    releaseRequests();
    await page.close();
  }
}

async function auditPortalLogin() {
  const page = await localPage();
  const errors = watchPageErrors(page);
  await page.route("**/v1/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/v1/me") {
      await route.fulfill({ status: 401, json: { error: "not_authenticated" } });
      return;
    }
    if (pathname === "/v1/auth/config") {
      await route.fulfill({
        json: {
          provider: "github",
          providers: [],
          password_login: true,
          password_recovery: true,
          password_registration: false,
          password_public_registration: true,
          registration: "open",
          agreements: {
            terms: { version: "test", url: "https://mdbase.dev/terms/" },
            privacy: { version: "test", url: "https://mdbase.dev/privacy/" }
          }
        }
      });
      return;
    }
    await route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  await page.goto(`${servers[0].origin}/login`);
  await page.getByRole("heading", { name: "Sign in" }).waitFor();
  assert.equal(await page.getByLabel("Email", { exact: true }).evaluate(element => element === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.deepEqual(await page.getByLabel("Password", { exact: true }).evaluate((element) => {
    const style = getComputedStyle(element);
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    element.after(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return [element === document.activeElement, style.outlineWidth, style.outlineStyle, style.outlineColor === accent];
  }), [true, "2px", "solid", true], "password keyboard focus has an accent ring");
  await auditPage(page, "portal login", { keyboard: true });
  await assertAuthDesign(page, "portal login");
  assert.equal(await page.getByRole("link", { name: "Privacy" }).count(), 1, "portal login: privacy link is present");
  await page.goto(`${servers[0].origin}/signup`);
  await page.getByRole("heading", { name: "Create an account" }).waitFor();
  await page.getByRole("button", { name: "Send verification link" }).waitFor();
  await auditPage(page, "portal signup", { keyboard: true });
  await assertAuthDesign(page, "portal signup");
  assert.equal(await page.locator("html").getAttribute("data-theme"), null, "portal signup: theme follows the operating system");
  assert.equal(await page.getByRole("radiogroup", { name: "Color theme" }).getByRole("radio").count(), 3, "portal signup: System/Light/Dark remains available");
  const authAlignment = await page.locator(".minimal-auth-page > .product-brand, .minimal-auth-footer").evaluateAll(
    (elements) => elements.map((element) => element.getBoundingClientRect().left)
  );
  assert.equal(authAlignment[0], authAlignment[1], "portal signup: footer tracks the content edge");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "portal signup: narrow view does not overflow");
  assert.deepEqual(
    errors.filter((error) => !error.includes("status of 401")),
    []
  );
  await page.close();
}

async function assertAuthDesign(page, label) {
  const design = await page.locator(".minimal-auth-shell").evaluate((shell) => {
    const visible = (element) => element.checkVisibility() && element.getClientRects().length > 0;
    const copy = [...shell.querySelectorAll("h1, p, label, input, button, a, span, strong")].filter(visible);
    // Resolve the shared properties through computed CSS, including non-px units.
    const probe = document.createElement("span");
    shell.append(probe);
    const token = (property, name) => {
      if (!getComputedStyle(shell).getPropertyValue(`--${name}`).trim()) throw new Error(`Missing shared token: --${name}`);
      probe.style.setProperty(property, `var(--${name})`);
      return getComputedStyle(probe).getPropertyValue(property);
    };
    const sizes = Object.fromEntries(["caption", "ui", "section", "prose", "heading", "title"]
      .map((name) => [name, token("font-size", `font-size-${name}`)]));
    const weights = Object.fromEntries(["regular", "medium", "semibold", "bold"]
      .map((name) => [name, token("font-weight", `font-weight-${name}`)]));
    const accent = token("background-color", "color-accent");
    const onAccent = token("color", "color-on-accent");
    probe.remove();
    const styles = (selector) => [...shell.querySelectorAll(selector)].filter(visible)
      .map((element) => {
        const style = getComputedStyle(element);
        return { size: style.fontSize, weight: style.fontWeight };
      });
    const primary = [...shell.querySelectorAll(".mdbase-page-panel .is-primary")].filter(visible);
    const actions = [...shell.querySelectorAll(".mdbase-page-panel button, .mdbase-page-panel a")].filter(visible);
    return {
      sizes, weights,
      copy: copy.map((element) => ({ tag: element.tagName, size: getComputedStyle(element).fontSize, weight: getComputedStyle(element).fontWeight })),
      heading: styles("h1"),
      body: styles(".mdbase-page-panel > p:not(.auth-footnote)"),
      fields: styles('.mdbase-page-panel input:not([type="checkbox"]):not([type="hidden"])'),
      labels: styles(".mdbase-page-panel label:not(.auth-agreement) > span:not(.auth-field-error)"),
      primary: primary.map((element) => ({ filled: getComputedStyle(element).backgroundColor === accent, onAccent: getComputedStyle(element).color === onAccent })),
      filledActions: actions.filter((element) => getComputedStyle(element).backgroundColor === accent).length,
      dividers: [...shell.querySelectorAll(".provider-divider")].filter(visible).map((element) => element.textContent.trim())
    };
  });
  assert.deepEqual(design.copy.filter(({ size }) => !Object.values(design.sizes).includes(size)), [], `${label}: visible sizes use shared type tokens`);
  assert.deepEqual(design.copy.filter(({ weight }) => !Object.values(design.weights).includes(weight)), [], `${label}: visible weights use shared weight tokens`);
  assert.deepEqual(design.heading, [{ size: design.sizes.heading, weight: design.weights.semibold }], `${label}: one token-sized, semibold heading`);
  assert.deepEqual(design.copy.filter(({ tag, size }) => tag !== "H1" && parseFloat(size) >= parseFloat(design.sizes.heading)), [], `${label}: heading is uniquely largest`);
  for (const role of ["body", "fields"]) {
    assert.ok(design[role].length > 0, `${label}: ${role} are present`);
    assert.ok(design[role].every(({ size, weight }) => size === design.sizes.prose && weight === design.weights.regular), `${label}: ${role} share the regular prose base`);
  }
  // Field labels deliberately use the smaller section token; legal copy uses UI.
  assert.ok(design.labels.length > 0 && design.labels.every(({ size, weight }) => size === design.sizes.section && weight === design.weights.medium), `${label}: field labels use medium section type`);
  assert.deepEqual(design.primary, [{ filled: true, onAccent: true }], `${label}: one filled primary action with on-accent text`);
  assert.equal(design.filledActions, 1, `${label}: providers and quiet links are not primary actions`);
  assert.deepEqual(design.dividers, [], `${label}: providers precede email without a divider`);
}

async function auditPortalDevLogin() {
  const page = await localPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let submitted;
  const pairingPath = "/pair/11111111-1111-4111-8111-111111111111";
  const pairingEndpoint = pairingPath.replace("/pair/", "/v1/pairing-requests/");
  await page.route("**/v1/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/v1/me" || (pathname === pairingEndpoint && !submitted)) return route.fulfill({ status: 401, json: { error: "not_authenticated" } });
    if (pathname === pairingEndpoint) return route.fulfill({ json: { pairing: { connector_name: "Test computer", approved_at: null } } });
    if (pathname === `${pairingEndpoint}/approve`) return route.fulfill({ json: { deep_link: "mdbase-connect://paired?fixture=1" } });
    if (pathname === "/v1/auth/config") return route.fulfill({ json: { provider: "dev", providers: [], registration: "closed" } });
    if (pathname === "/v1/dev/session") {
      submitted = route.request().postDataJSON();
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  await page.goto(`${servers[0].origin}${pairingPath}`);
  // Stable selectors consumed by Docker E2E and portal-lifecycle.
  await page.getByRole("heading", { name: "Open your account", exact: true }).waitFor();
  await auditPage(page, "portal development login", { keyboard: true });
  await page.getByLabel("Name", { exact: true }).fill("Portal Test");
  await page.getByLabel("Email", { exact: true }).fill("portal-test@example.com");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("heading", { name: "Test computer", exact: true }).waitFor();
  assert.deepEqual(submitted, { name: "Portal Test", email: "portal-test@example.com" });
  await auditPage(page, "portal development pairing", { keyboard: true });
  await page.getByRole("button", { name: "Approve computer", exact: true }).click();
  await page.getByRole("heading", { name: "You can close this tab.", exact: true }).waitFor();
  await auditPage(page, "portal development pairing approved", { keyboard: true });
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditPortalSignup() {
  const page = await localPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let submitted;
  let googleStarts = 0;
  const returnTo = "/authorize/11111111-1111-4111-8111-111111111111?request=signup";
  const config = {
    provider: "github", registration: "open",
    providers: [
      { id: "google", label: "Continue with Google", login_url: "/auth/google" },
      { id: "github", label: "Continue with GitHub", login_url: "/auth/github" }
    ],
    external_public_registration: true, password_public_registration: true,
    agreements: {
      terms: { version: "terms-v1", url: "https://example.test/terms" },
      privacy: { version: "privacy-v1", url: "https://example.test/privacy" }
    }
  };
  // Exercise our browser flow without contacting identity providers or any
  // deployed Connect service. Provider verification has separate server tests.
  await page.route("https://accounts.google.com/gsi/client", (route) => route.fulfill({
    contentType: "application/javascript",
    body: `window.google = { accounts: { id: {
      initialize(config) { this.config = config; },
      renderButton(element) {
        const button = document.createElement('button');
        button.textContent = 'Continue with Google';
        button.onclick = () => this.config.callback({ credential: 'test-credential' });
        element.append(button);
      }
    } } };`
  }));
  await page.route("**/auth/google**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/auth/google/callback") return route.fulfill({ json: { redirect_to: `/signup?external=1&return_to=${encodeURIComponent(returnTo)}` } });
    googleStarts++;
    return route.fulfill({ json: { client_id: "test-client", nonce: "test-nonce" } });
  });
  await page.route("**/v1/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/v1/auth/config") return route.fulfill({ json: config });
    if (pathname === "/v1/auth/external/signup/preview") return route.fulfill({ json: { proof_id: "a".repeat(64), provider: "google", name: "Provider Name", email: "person@example.com" } });
    if (pathname === "/v1/auth/external/signup") {
      submitted = route.request().postDataJSON();
      return route.fulfill({ json: { redirect_to: returnTo } });
    }
    return route.fulfill({ status: 404, json: { error: { code: "not_found" } } });
  });
  await page.goto(`${servers[0].origin}/signup?return_to=${encodeURIComponent(returnTo)}`);
  await page.getByRole("button", { name: "Continue with Google" }).waitFor();
  const github = new URL(await page.getByRole("link", { name: "Continue with GitHub" }).getAttribute("href"), servers[0].origin);
  assert.equal(new URL(github.searchParams.get("return_to"), servers[0].origin).pathname, returnTo.split("?")[0]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    for (const width of [320, 390, 742, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await page.evaluate(() => {
        const bounds = (selector) => {
          const { left, width } = document.querySelector(selector).getBoundingClientRect();
          return { left, width };
        };
        return {
          edges: [".minimal-auth-page > .product-brand", ".auth-providers", ".google-provider", ".github-button", ".password-auth-form", ".minimal-auth-footer"].map(bounds),
          providersBottom: document.querySelector(".auth-providers").getBoundingClientRect().bottom,
          emailTop: document.querySelector(".password-auth-form").getBoundingClientRect().top,
          googleScheme: getComputedStyle(document.querySelector(".google-button")).colorScheme,
          overflow: document.documentElement.scrollWidth > innerWidth
        };
      });
      for (const edge of layout.edges) {
        assert.ok(Math.abs(edge.left - layout.edges[0].left) < 1, `signup ${colorScheme}/${width}: aligned left edges`);
        assert.ok(Math.abs(edge.width - layout.edges[0].width) < 1, `signup ${colorScheme}/${width}: matching widths`);
      }
      assert.equal(await page.locator(".provider-divider").count(), 0);
      assert.ok(layout.emailTop > layout.providersBottom, `signup ${colorScheme}/${width}: providers precede email`);
      assert.equal(layout.googleScheme, "light", "Google iframe uses its native color scheme");
      assert.equal(layout.overflow, false, `signup ${colorScheme}/${width}: no horizontal overflow`);
      await assertAuthDesign(page, `signup ${colorScheme}/${width}`);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const startsBeforeTyping = googleStarts;
  await page.getByRole("textbox", { name: "Email", exact: true }).fill("typing@example.com");
  // Typing into the email alternative must not invalidate Google's nonce.
  await page.waitForTimeout(100);
  assert.equal(googleStarts, startsBeforeTyping);
  await auditPage(page, "public signup choices", { keyboard: true });
  await assertAuthDesign(page, "public signup choices");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), "person@example.com");
  assert.equal(await page.locator('input[type="password"]').count(), 0);
  assert.equal(await page.getByRole("button", { name: "Create account", exact: true }).isEnabled(), false);
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Chosen Name");
  await auditPage(page, "provider signup confirmation", { keyboard: true });
  assert.equal(await page.getByRole("checkbox", { name: /product updates/ }).isChecked(), false,
    "provider signup: product updates are opt-in");
  await page.getByRole("checkbox", { name: /I agree/ }).check();
  await page.route(`**/authorize/**`, (route) => route.fulfill({ contentType: "text/html", body: "<h1>Continue authorization</h1>" }));
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("heading", { name: "Continue authorization" }).waitFor();
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, returnTo);
  assert.equal(submitted.proof_id, "a".repeat(64));
  assert.equal(submitted.name, "Chosen Name");
  assert.equal(submitted.terms_version, "terms-v1");
  assert.equal(submitted.privacy_version, "privacy-v1");
  assert.equal("timezone" in submitted, false, "public signup no longer sends a timezone");
  assert.equal(submitted.product_updates, false);
  assert.equal("password" in submitted, false);
  assert.equal("credential" in submitted, false);
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditPortalRecovery() {
  for (const [saved, os] of [["dark", "light"], ["light", "dark"]]) {
    const page = await localPage({ colorScheme: os });
    await page.addInitScript((theme) => localStorage.setItem("mdbase:theme", theme), saved);
    let configFails = false;
    await page.route("**/v1/**", async (route) => {
      const config = new URL(route.request().url()).pathname === "/v1/auth/config";
      await route.fulfill(config && !configFails
        ? { json: { provider: "session", providers: [], password_login: true, registration: "closed" } }
        : { status: 500, json: { error: config ? "config_failed" : "identify_failed" } });
    });
    await page.goto(`${servers[0].origin}/login`);
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0, "successful config clears obsolete identification error");
    assert.equal(await page.locator("html").getAttribute("data-theme"), saved);
    const theme = page.getByRole("radiogroup", { name: "Color theme" });
    assert.equal(await theme.getByRole("radio", { checked: true }).getAttribute("value"), saved, "the theme control shows the saved choice");
    await theme.getByText("System", { exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), null);
    await page.goto(`${servers[0].origin}/login?auth_error=cancelled`);
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    assert.match(await page.getByRole("alert").innerText(), /Sign-in was cancelled/, "successful config preserves authentication return errors");
    configFails = true;
    await page.reload();
    // The reloaded URL still carries auth_error, so its alert can render before the
    // failed config request replaces it: wait for the configuration failure itself.
    await page.getByRole("alert").filter({ hasText: "Something went wrong on mdbase. Try again." }).waitFor();
    assert.equal(await page.getByRole("alert").innerText(), "Something went wrong on mdbase. Try again.", "configuration failure remains visible");
    await page.close();
  }
  const page = await localPage();
  let calls = 0;
  let releaseRetry;
  const retryResponse = new Promise((resolveRetry) => { releaseRetry = resolveRetry; });
  await page.route("**/v1/pairing-requests/*", async (route) => {
    calls += 1;
    if (calls > 1) await retryResponse;
    await route.fulfill(calls === 1
      ? { status: 500, json: { error: "temporary_failure" } }
      : { json: { pairing: { connector_name: "Retry computer", approved_at: null } } });
  });
  await page.goto(`${servers[0].origin}/pair/11111111-1111-4111-8111-111111111111`);
  await page.getByRole("alert").waitFor();
  const retried = page.waitForRequest("**/v1/pairing-requests/*");
  await page.getByRole("button", { name: "Try again" }).click();
  await retried;
  await page.locator('.request-shell[aria-busy="true"]').waitFor();
  assert.equal(await page.getByRole("button", { name: "Try again" }).count(), 0, "pair: cannot retry during a pending request");
  releaseRetry();
  await page.getByRole("heading", { name: "Retry computer" }).waitFor();
  assert.equal(calls, 2, "pair: one guarded retry");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.close();
}

async function auditPortalUnsubscribe() {
  const page = await localPage();
  const errors = watchPageErrors(page);
  const redeemed = [];
  await page.route("**/v1/email/unsubscribe*", async (route) => {
    const url = new URL(route.request().url());
    redeemed.push([route.request().method(), url.searchParams.get("token")]);
    await route.fulfill({ json: { unsubscribed: "announcements" } });
  });
  await page.goto(`${servers[0].origin}/unsubscribe#unsubscribe=uns_${"a".repeat(43)}`);
  await page.getByRole("heading", { name: "Unsubscribe from mdbase email" }).waitFor();
  assert.equal(new URL(page.url()).hash, "", "unsubscribe: token leaves the address bar");
  assert.deepEqual(redeemed, [], "unsubscribe: opening the link alone changes nothing");
  await auditPage(page, "portal unsubscribe", { keyboard: true });
  await page.getByRole("button", { name: "Unsubscribe", exact: true }).click();
  await page.getByRole("heading", { name: "You’re unsubscribed" }).waitFor();
  assert.deepEqual(redeemed, [["POST", `uns_${"a".repeat(43)}`]]);
  assert.match(await page.getByRole("status").innerText(), /won’t receive announcements/);
  await auditPage(page, "portal unsubscribed", { keyboard: true });
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditPortalManagement() {
  const page = await localPage();
  const errors = watchPageErrors(page);
  const now = new Date().toISOString();
  await page.route("**/v1/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/v1/me") {
      await route.fulfill({
        json: {
          user: {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Example User",
            email: "user@example.com",
            login: "example"
          },
          subscription: {
            kind: "beta",
            profiles: ["beta_v1"],
            permanent: true,
            limits: {
              hosted_storage_bytes: 1_073_741_824,
              retained_file_bytes: 2_147_483_648,
              max_document_bytes: 2_097_152,
              max_single_file_bytes: 262_144_000,
              max_mirror_replicas_per_collection: 10,
              max_application_replicas_per_collection: 50,
              max_hosted_collections: 250,
              max_files_per_collection: 10_000
            },
            usage: {
              hosted_collections: 1,
              live_content_bytes: 4_096,
              live_file_bytes: 10_485_760,
              live_storage_bytes: 10_489_856,
              retained_file_bytes: 2_097_152
            },
            reconciliation: { entitlement_revision: 1, provider_revision: 1 }
          },
          hosted_collections_available: true,
          authentication: { provider: "github", registration: "open" },
          connectors: [],
          collections: [{
            id: "22222222-2222-4222-8222-222222222222",
            connector_id: "33333333-3333-4333-8333-333333333333",
            local_id: "local-collection",
            connector_name: "Example computer",
            display_name: "Accessibility collection",
            spec_version: "1",
            enabled: true,
            contracts: [],
            last_seen_at: new Date().toISOString()
          }],
          hosted_collections: [],
          grants: [{
            id: "grant-active",
            operations: ["read", "query", "update"],
            scope: { contracts: [], access: "full_collection" },
            created_at: now,
            revoked_at: null,
            revocation_status: "active",
            collection_id: "22222222-2222-4222-8222-222222222222",
            collection_name: "Accessibility collection",
            collection_kind: "local",
            application_id: "photo-catalog",
            application_name: "Photo catalog",
            distribution: "web",
            homepage: "https://photos.example",
            project_url: null,
            application_origin: "https://photos.example",
            icon: null
          }, {
            id: "grant-revoking",
            operations: ["read"],
            scope: { contracts: [], access: "full_collection" },
            created_at: now,
            revoked_at: now,
            revocation_status: "revoking",
            collection_id: "22222222-2222-4222-8222-222222222222",
            collection_name: "Accessibility collection",
            collection_kind: "local",
            application_id: "archive-tool",
            application_name: "Archive tool",
            distribution: "web",
            homepage: "https://archive.example",
            project_url: null,
            application_origin: "https://archive.example",
            icon: null
          }],
          pending_authorizations: [{
            id: "pending-request",
            flow: "authorization_code",
            requested_operations: ["read"],
            collection_id: "22222222-2222-4222-8222-222222222222",
            expires_at: "2099-08-01T00:00:00.000Z",
            application_id: "reading-list",
            application_name: "Reading list",
            distribution: "web",
            homepage: "https://reading.example",
            project_url: null,
            icon: null
          }]
        }
      });
      return;
    }
    if (pathname === "/v1/ui-configuration") {
      await route.fulfill({ json: { editor_url: `${servers[2].origin}/connect` } });
      return;
    }
    if (pathname === "/v1/account/sessions") {
      await route.fulfill({ json: { sessions: [{
        id: "current-session",
        provider: "password",
        client_name: "Accessibility browser",
        created_at: now,
        last_seen_at: now,
        expires_at: "2099-08-01T00:00:00.000Z",
        current: true
      }] } });
      return;
    }
    if (pathname === "/v1/account") {
      await route.fulfill({ json: {
        backend: "legacy",
        user: { id: "user", name: "Example User", email: "user@example.com", login: "example" },
        authentication: {
          managed: true,
          current_provider: "password",
          available_providers: { github: false, google: false, password: true },
          identities: [],
          password: { configured: true, email: "user@example.com", current: true, change_available: true }
        },
        storage: {
          status: "available",
          total_content_bytes: 4_096,
          total_file_bytes: 10_485_760,
          total_storage_bytes: 10_489_856,
          total_stored_file_bytes: 12_582_912,
          total_records: 2,
          collections: [{
            id: "hosted",
            display_name: "Hosted research",
            usage: {
              collection_id: "hosted",
              record_count: 2,
              content_bytes: 4_096,
              max_records: 100_000,
              max_content_bytes: 1_073_741_824,
              max_document_bytes: 2_097_152,
              file_count: 2,
              file_bytes: 10_485_760,
              stored_file_bytes: 12_582_912,
              max_files: 10_000,
              max_file_bytes: 1_073_741_824,
              max_stored_file_bytes: 2_147_483_648,
              max_single_file_bytes: 262_144_000
            }
          }]
        },
        email_preferences: { announcements: true, product_updates: false },
        deletion: { available: true, owned_collections: 1, hosted_collections: 1, local_collections: 1, computers: 1, development_confirmation: true }
      } });
      return;
    }
    await route.fulfill({ json: {} });
  });
  await page.goto(servers[0].origin);
  await page.getByRole("heading", { name: "Home", level: 1, exact: true }).waitFor();
  await auditPage(page, "portal management home", { keyboard: true });

  await page.goto(`${servers[0].origin}/?collection=22222222-2222-4222-8222-222222222222`);
  await page.getByRole("heading", { name: "Accessibility collection" }).waitFor();
  await auditPage(page, "portal management workspace", { keyboard: true });

  await page.getByRole("link", { name: "Apps", exact: true }).click();
  await page.getByRole("heading", { name: "Apps", level: 1, exact: true }).waitFor();
  await page.getByText("Photo catalog", { exact: true }).click();
  await page.getByText("Permissions", { exact: true }).click();
  await auditPage(page, "portal management expanded permissions", { keyboard: true });

  await page.getByRole("link", { name: "Account", exact: true }).click();
  await page.getByRole("heading", { name: "Hosted storage" }).waitFor();
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("button", { name: "Delete account…" }).click();
  await auditPage(page, "portal management account forms", { keyboard: true });
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.getByRole("link", { name: "Apps", exact: true }).waitFor();
  await auditPage(page, "portal management mobile navigation", { keyboard: true });
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditPortalDeviceAuthorization() {
  const page = await localPage();
  const errors = watchPageErrors(page);
  await page.goto(`${servers[0].origin}/device`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await auditPage(page, "portal device authorization", { keyboard: true });
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditPortalExpiredAuthorization() {
  const page = await localPage();
  const errors = watchPageErrors(page);
  const requestId = "66666666-6666-4666-8666-666666666666";
  await page.route("**/v1/**", (route) => route.fulfill({
    status: 404,
    json: { error: { code: "authorization_not_found", message: "Authorization request expired or was not found." } }
  }));
  await page.goto(`${servers[0].origin}/authorize/${requestId}`);
  await page.getByRole("heading", { level: 1, name: "This request has expired or was already answered." }).waitFor();
  await auditPage(page, "portal expired authorization", { keyboard: true });
  // The browser reports the deliberate 404 responses; nothing else may fail.
  assert.deepEqual(errors.filter((error) => !/status of 404/.test(error)), []);
  await page.close();
}

async function auditPortalColdStartAuthorization({ atomic = false } = {}) {
  const page = await localPage();
  const errors = watchPageErrors(page);
  const requestId = "22222222-2222-4222-8222-222222222222";
  const authorization = atomic
    ? portalAtomicAuthorizationFixture(requestId)
    : portalAuthorizationFixture(requestId);
  authorization.icon = "https://journal.example/icon.png";
  await page.route("https://journal.example/icon.png", async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#245f84"/><path fill="white" d="M16 18h8l8 25 8-25h8L36 50h-8z"/></svg>'
    });
  });
  authorization.requirements.files = atomic
    ? { required: ["read"], optional: ["delete"], scope: { kind: "folders", folders: ["attachments"] } }
    : { actions: ["read", "delete"], scope: { kind: "collection" } };
  authorization.notifications.criteria = [{ id: "changed", presentation: { title: "Records changed" }, event: { id: "records.changed", version: 1 } }];
  await page.route("**/v1/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/v1/me") {
      return route.fulfill({ json: { user: { name: "Example User", email: "user@example.com" } } });
    }
    if (pathname === `/v1/authorization-requests/${requestId}`) {
      await route.fulfill({
        json: {
          authorization,
          collections: [{
            id: "44444444-4444-4444-8444-444444444444",
            kind: "local",
            connector_name: "Home computer",
            display_name: "Personal notes",
            spec_version: "0.3.0",
            contracts: [],
            types: []
          }, {
            id: "55555555-5555-4555-8555-555555555555",
            kind: "hosted",
            connector_name: "Cloud copy",
            display_name: "Shared notes",
            spec_version: "0.3.0",
            contracts: [],
            types: []
          }],
          collection_creation_available: true,
          unavailable_connectors: []
        }
      });
      return;
    }
    if (pathname === `/v1/authorization-requests/${requestId}/status`) {
      await route.fulfill({ json: { status: "pending" } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  await page.goto(`${servers[0].origin}/authorize/${requestId}`);
  await page.getByRole("heading", { name: "Workout journal", level: 1, exact: true }).waitFor();
  await page.getByText("Account: user@example.com", { exact: true }).waitFor();
  const applicationIcon = page.locator('.request-identity-mark img[src="https://journal.example/icon.png"]');
  await applicationIcon.waitFor();
  assert.equal(await applicationIcon.getAttribute("referrerpolicy"), "no-referrer", "portal authorization: application icons do not send the approval-page referrer");
  await applicationIcon.evaluate((element) => element.dispatchEvent(new Event("error")));
  assert.equal(await applicationIcon.count(), 0, "portal authorization: a failed application icon is removed");
  assert.equal(await page.locator(".request-identity-mark").textContent(), "WJ", "portal authorization: initials replace a failed application icon");
  assert.equal(await page.locator(".request-origin code").textContent(), "https://journal.example", "portal authorization: the exact origin is shown as technical identity");
  const reviewAccess = page.getByRole("button", { name: "Review access" });
  assert.equal(await reviewAccess.isDisabled(), true, "portal authorization: multiple collections require a deliberate choice");
  assert.equal(await page.getByRole("option").count(), 2, "portal authorization: compatible collections are visible");
  assert.equal(await page.getByRole("option", { selected: true }).count(), 0, "portal authorization: no ambiguous collection is preselected");
  const requested = page.getByRole("list", { name: "Requested access" });
  await requested.getByText("Delete records").waitFor();
  assert.equal(await page.getByRole("checkbox").count(), 0, "portal authorization: requested access is visible before collection choice, without controls");
  const selectionHelp = page.getByText("Select a collection to continue.", { exact: true });
  await selectionHelp.waitFor();
  assert.equal(
    await reviewAccess.getAttribute("aria-describedby"),
    await selectionHelp.getAttribute("id"),
    "portal authorization: the disabled continuation explains how to proceed"
  );
  await page.getByText("Add or connect another collection", { exact: true }).click();
  const localFolder = page.getByRole("link", { name: "Use a local folder" });
  assert.equal(
    await localFolder.getAttribute("href"),
    `mdbase-connect://authorize?request_id=${requestId}`,
    "portal authorization: desktop link preserves request ID"
  );
  await localFolder.evaluate((element) => {
    element.addEventListener("click", (event) => event.preventDefault(), { once: true });
  });
  await localFolder.click();
  await page.getByRole("heading", { name: "Choose the folder in mdbase Connect." }).waitFor();
  assert.equal(
    new URL(page.url()).searchParams.get("continue_in_desktop"),
    "1",
    "portal authorization: browser records desktop continuation"
  );
  await auditPage(page, "portal desktop continuation", { keyboard: true });
  await page.getByRole("button", { name: "Review in this browser" }).click();
  await page.getByText("Add or connect another collection", { exact: true }).click();
  await localFolder.waitFor();
  assert.equal(
    new URL(page.url()).searchParams.has("continue_in_desktop"),
    false,
    "portal authorization: browser review remains available"
  );
  const createHosted = page.getByRole("button", { name: "New collection" });
  await createHosted.click();
  assert.equal(await page.getByLabel("New collection name").evaluate((element) => document.activeElement === element), true, "portal authorization: hosted collection form receives focus");
  await page.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await createHosted.evaluate((element) => document.activeElement === element), true, "portal authorization: cancelling hosted collection creation restores focus");
  const personalNotesChoice = page.getByRole("option", { name: "Personal notes", exact: true });
  const personalNotesRow = personalNotesChoice;
  assert.equal(await personalNotesRow.evaluate((element) => getComputedStyle(element).cursor), "pointer", "portal authorization: the full collection row is visibly selectable");
  assert.equal(await personalNotesRow.evaluate((element) => element.getBoundingClientRect().height >= 44), true, "portal authorization: collection rows have deliberate full-row presence");
  const collectionSearch = page.getByRole("combobox", { name: "Choose a collection", exact: true });
  await collectionSearch.focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.getByRole("option", { selected: true }).count(), 0, "portal authorization: arrows only highlight, never commit consent");
  await page.keyboard.press("Enter");
  assert.equal(await personalNotesChoice.getAttribute("aria-selected"), "true", "portal authorization: Enter commits the highlighted choice");
  await personalNotesChoice.click();
  assert.equal(await personalNotesChoice.getAttribute("aria-selected"), "true", "portal authorization: clicking a collection commits its choice");
  assert.equal(await selectionHelp.count(), 0, "portal authorization: selection guidance clears after choosing a collection");
  await reviewAccess.click();
  const permissions = page.getByRole("list", { name: "Collection permissions" });
  const labels = atomic
    ? ["Read this collection", "Create records", "Edit records", "Delete records"]
    : ["Read records", "Create records", "Delete records"];
  assert.deepEqual(await permissions.locator(".permission-copy strong").allTextContents(), labels,
    "portal authorization: one list names exactly the requested permissions");
  assert.equal(await permissions.getByText("Higher impact", { exact: true }).count(), 1);
  await page.reload();
  await page.getByText("Personal notes", { exact: true }).first().waitFor();
  const allowAccess = page.getByRole("button", { name: "Allow access" });
  await allowAccess.waitFor();
  assert.equal(await allowAccess.count(), 1, "portal authorization: review state survives refresh with a stable action label");
  assert.equal(await allowAccess.evaluate((element) => getComputedStyle(element).textDecorationLine), "none", "portal authorization: committing actions do not look like hyperlinks");
  assert.notEqual(await allowAccess.evaluate((element) => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)", "portal authorization: the affirmative decision is visually primary");
  assert.equal(await allowAccess.evaluate((element) => getComputedStyle(element).boxShadow), "none", "portal authorization: actions stay flat on the canvas");
  assert.equal(await allowAccess.evaluate((element) => element.getBoundingClientRect().height >= 44), true, "portal authorization: actions retain a full touch target");
  await allowAccess.focus();
  assert.equal(await allowAccess.evaluate((element) => {
    const style = getComputedStyle(element);
    return style.outlineStyle !== "none" || style.boxShadow !== "none";
  }), true, "portal authorization: restrained text actions retain visible keyboard focus");
  await page.getByRole("button", { name: "Change" }).click();
  assert.equal(await collectionSearch.evaluate((element) => document.activeElement === element), true, "portal authorization: changing the collection restores focus to the search");
  assert.equal(await page.getByRole("option", { selected: true }).count(), 1, "portal authorization: changing the collection preserves exactly one selection");
  await reviewAccess.click();
  await allowAccess.waitFor();
  await auditPage(page, "portal application access review", { keyboard: true });
  const approvalTypeScale = await page.evaluate(() => {
    const heading = document.querySelector(".approval-page h1");
    const permission = document.querySelector(".approval-page .permission-copy strong");
    const visibleCopy = [...document.querySelectorAll(".approval-page :is(h1, h2, p, small, strong, label, button, summary, li, span, code)")]
      .filter((element) => element.getBoundingClientRect().height > 0)
      .map((element) => Number.parseFloat(getComputedStyle(element).fontSize));
    return {
      heading: heading ? Number.parseFloat(getComputedStyle(heading).fontSize) : 0,
      permission: permission ? Number.parseFloat(getComputedStyle(permission).fontSize) : 0,
      minimum: Math.min(...visibleCopy)
    };
  });
  assert.equal(approvalTypeScale.heading > approvalTypeScale.permission, true, "portal authorization: application identity has clear typographic hierarchy");
  assert.equal(approvalTypeScale.minimum >= 12, true, "portal authorization: supporting copy remains legible");
  const approvalTextFamilies = await page.locator(
    ".approval-page .authorization-panel :is(h1, h2, p, small, strong, label, button, summary, li, span)"
  ).evaluateAll((elements) => [...new Set(elements.map((element) => getComputedStyle(element).fontFamily))]);
  const sharedFamily = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.fontFamily = "var(--sans)";
    document.body.append(probe);
    const family = getComputedStyle(probe).fontFamily;
    probe.remove();
    return family;
  });
  assert.deepEqual(approvalTextFamilies, [sharedFamily], "portal authorization: nontechnical copy uses only the shared UI family");
  const approvalFontWeights = await page.locator(".approval-page .authorization-panel").evaluateAll((elements) => {
    const copy = elements[0].querySelectorAll("h1, h2, p, small, strong, label, button, summary, li, span, code");
    return [...new Set([...copy].map((element) => getComputedStyle(element).fontWeight))].sort();
  });
  assert.deepEqual(approvalFontWeights, ["400", "500", "600", "700"], "portal authorization: copy and shared controls use the shared regular, medium, semibold and bold weights");
  const cardTreatment = await page.locator(".authorization-panel").evaluate((element) => {
    const style = getComputedStyle(element);
    return { shadow: style.boxShadow, border: style.borderTopWidth };
  });
  assert.deepEqual(cardTreatment, { shadow: "none", border: "0px" }, "portal authorization: the decision sits on the canvas, not in a card");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "portal authorization: narrow view does not overflow horizontally"
  );
  const footerClearsPermissions = await page.evaluate(() => {
    const footer = document.querySelector(".approval-form .approval-footer");
    const rows = [...document.querySelectorAll(".permission-row")];
    const last = rows.at(-1);
    last?.scrollIntoView({ block: "center", behavior: "instant" });
    return footer instanceof HTMLElement
      && last instanceof HTMLElement
      && last.getBoundingClientRect().top >= document.querySelector(".request-identity").getBoundingClientRect().bottom
      && footer.getBoundingClientRect().top >= last.getBoundingClientRect().bottom;
  });
  assert.equal(footerClearsPermissions, true, "portal authorization: the final permission scrolls fully above pinned mobile actions");
  await auditPage(page, "portal application access review mobile", { keyboard: true });
  await page.setViewportSize({ width: 320, height: 640 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "portal authorization: compact mobile view does not overflow horizontally"
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  const fileHeading = await page.locator(".permission-files-heading").innerText();
  assert.match(fileHeading, atomic
    ? /Only attachments.*Hidden folders are always excluded/s
    : /Every visible folder.*Hidden folders are always excluded.*approved together/s);
  assert.match(await page.locator(".notification-access summary").innerText(), /can turn on this rule.*never contain record content/s);
  assert.equal(await page.locator(".request-expiry").getByText(/This request link expires .*Access you allow continues until you revoke it/).count(), 1,
    "approval distinguishes request-link expiry from persistent access");
  assert.equal(await page.locator(".approval-footer").getByText(/until you revoke/).count(), 1,
    "approval receipt discloses persistent access once");
  const checkbox = (label) => page.getByRole("checkbox", { name: new RegExp(`^${label}`) });
  if (atomic) {
    assert.equal(await permissions.getByRole("checkbox").count(), 3,
      "portal authorization: one checkbox per optional atomic capability; the required read capability has none");
    await permissions.getByText("Required", { exact: true }).waitFor();
    assert.equal(await checkbox("Create records").isChecked(), true);
    assert.equal(await checkbox("Edit records").isChecked(), true);
    assert.equal(await checkbox("Delete records").isChecked(), false, "portal authorization: optional destructive access starts denied");
    await checkbox("Edit records").uncheck();
    await checkbox("Delete records").check();
    await page.getByText(/Includes delete records/).waitFor();
  } else {
    assert.deepEqual(await permissions.getByRole("checkbox").evaluateAll((inputs) =>
      inputs.map((input) => input.closest("label").querySelector("strong").textContent.trim())), labels,
      "portal authorization: only read, create, delete have exact action controls (not query, update, or rename)");
    assert.equal(await checkbox("Read records").isChecked(), true);
    assert.equal(await checkbox("Create records").isChecked(), true);
    assert.equal(await checkbox("Delete records").isChecked(), true, "portal authorization: exact v1 operations start as requested");
    await checkbox("Create records").uncheck();
  }
  await auditPage(page, `portal ${atomic ? "atomic" : "legacy exact"} permission controls`, { keyboard: true });
  await page.reload();
  await page.getByText("Personal notes", { exact: true }).first().waitFor();
  await allowAccess.waitFor();
  if (atomic) {
    assert.equal(await checkbox("Edit records").isChecked(), false, "portal authorization: denied control stays unchecked after refresh");
    assert.equal(await checkbox("Delete records").isChecked(), true, "portal authorization: chosen destructive access survives refresh");
  } else {
    assert.equal(await checkbox("Create records").isChecked(), false, "portal authorization: denied control stays unchecked after refresh");
  }
  await auditPage(page, `portal ${atomic ? "atomic" : "legacy exact"} application access review`, { keyboard: true });
  const files = page.getByRole("list", { name: "File permissions" });
  if (atomic) {
    assert.equal(await files.getByRole("checkbox").count(), 1, "required file actions have no control");
    assert.equal(await checkbox("Delete files").isChecked(), false, "optional file deletion starts denied");
    await checkbox("Delete files").check();
    await page.reload();
    await allowAccess.waitFor();
    assert.equal(await checkbox("Delete files").isChecked(), true, "optional file choice survives refresh");
    await page.getByText(/Includes .*delete files/).waitFor();
  } else {
    assert.equal(await files.getByRole("checkbox").count(), 0, "legacy file actions are fixed, not optional capabilities");
    assert.deepEqual(await files.locator(".permission-copy strong").allTextContents(), ["Read file contents", "Delete files"]);
    assert.equal(await files.getByText("Required", { exact: true }).count(), 0, "legacy file actions are approved together, not required");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "approval controls do not overflow a narrow viewport");
  await auditPage(page, "portal narrow file permissions", { keyboard: true });
  for (const [saved, os] of [["dark", "light"], ["light", "dark"]]) {
    await page.evaluate((theme) => localStorage.setItem("mdbase:theme", theme), saved);
    await page.emulateMedia({ colorScheme: os });
    await page.reload();
    await page.getByRole("button", { name: "Allow access" }).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), saved, "authorization honors explicit theme despite OS preference");
    assert.equal(await page.getByRole("radiogroup", { name: "Color theme" }).count(), 1);
  }
  authorization.distribution = "portable";
  authorization.user_code = "ABCD-EFGH";
  authorization.project_url = "https://journal.example";
  await page.reload();
  await page.getByText("App origin unverified.", { exact: true }).waitFor();
  assert.match(await page.getByRole("note").innerText(), /Continue only if you started this connection intentionally and it shows ABCD-EFGH/);
  assert.match(await page.getByRole("note").innerText(), /journal\.example does not verify its origin/);
  assert.equal(await page.getByText(/until you revoke/).count(), 0, "portable approval does not promise durability");
  await page.getByText(/while it remains connected/).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditDesktopRoutes() {
  const page = await localPage();
  const errors = watchPageErrors(page);
  await page.addInitScript(() => {
    const collection = {
      id: "55555555-5555-4555-8555-555555555555", name: "Personal notes", root: "/home/example/Personal notes",
      mode: "synced_e2e", origin: "local", log: "hosted", state: "ready", notices: [],
      sync: { confirmed_through: 4, head_known: 4, pending: 0, holds: 1, unresolved: 0, connection: "online" }
    };
    const grant = (overrides) => ({
      grant: "g", collection: collection.id, app_id: "app-workout-journal", app_name: "Workout journal", client_pk: "pk",
      capabilities: ["read", "write"], state: "active", first_seen_ms: Date.parse("2026-01-01T00:00:00Z"), acknowledged: true, ...overrides
    });
    const updateStatus = { phase: "idle", current_version: "1.0.0", channel: "stable", message: "Up to date", can_check: true, can_install: false };
    window.mdbaseConnect = {
      getLocale: async () => "en",
      setLocale: async () => {},
      status: async () => ({ target: "isolated_profile", state_dir: "/home/example/.mdbase", account: { signed_in: true, online: true, environment: "production" }, collections: [collection] }),
      updateStatus: async () => updateStatus,
      checkForUpdates: async () => updateStatus,
      installUpdate: async () => updateStatus,
      migrationStatus: async () => ({ record: null, running: false }),
      listCollections: async () => [collection],
      listHolds: async () => [{ id: "h1", path: "Inbox.md", reason: "conflict", since: Date.parse("2026-01-01T00:00:00Z"), saves: 1, has_theirs: true, binary: false }],
      getCloudConfig: async () => ({ configured: true, serverUrl: "https://connect.mdbase.dev", online: true, pairing: null, lastError: null }),
      listAccess: async () => [
        grant({ grant: "pending", app_id: "app-planner", app_name: "Planner", state: "pending_approval", source: "log", fingerprint: "3f9a0c41d27e8b56" }),
        grant({ grant: "new", acknowledged: false }),
        grant({ grant: "old", app_id: "app-old", app_name: "Old app", state: "revoked_locally" })
      ],
      listPendingDevices: async () => [{ collection: collection.id, device: "d-laptop", account: "a", kind: "desktop", code: "482913" }],
      getSettings: async () => ({ require_grant_approval: true }),
      listActivity: async () => [{ at_ms: Date.parse("2026-01-01T00:00:00Z"), kind: "collection_added", collection_name: "Personal notes" }],
      getLaunchAtLogin: async () => ({ enabled: false, available: true }),
      setLaunchAtLogin: async () => ({ enabled: false, available: true }),
      chooseCreateFolder: async () => "/home/example/new",
      createCollection: async () => { throw new Error("This folder already has a collection. Choose another folder."); },
      openCollectionFolder: async () => undefined,
      listApps: async () => ({ applications: [] }),
      openApp: async () => undefined,
      onNavigate: () => () => undefined,
      onUpdateStatus: () => () => undefined
    };
  });
  await page.goto(servers[1].origin);
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  await page.getByText("Connected securely", { exact: true }).first().waitFor();
  await page.getByRole("button", { name: "Open Reader" }).waitFor();
  await auditPage(page, "desktop home", { keyboard: true });

  const nav = (name) => page.locator(".product-sidebar-link").filter({ hasText: name });
  for (const route of [
    ["Collections", "Collections"],
    ["Apps", "Apps"],
    ["Activity", "Activity"],
    ["Settings", "Settings"]
  ]) {
    await nav(route[0]).click();
    await page.getByRole("heading", { name: route[1], exact: true }).waitFor();
    if (route[0] === "Collections") {
      await page.getByRole("button", { name: "Actions for Personal notes" }).click();
      await page.getByRole("menuitem", { name: "Review 1 file" }).click();
      await page.getByRole("menu").waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Keep both" }).waitFor();
    }
    if (route[0] === "Apps") {
      await page.getByRole("button", { name: "Approve…" }).waitFor();
      await page.getByRole("button", { name: "Mark as seen" }).waitFor();
    }
    await auditPage(page, `desktop ${route[0].toLowerCase()}`, { keyboard: route[0] !== "Activity" });
  }
  await auditDesktopCreationDialog(page, nav);
  assert.deepEqual(errors, []);
  await page.close();
}

async function auditDesktopCreationDialog(page, nav) {
  await nav("Collections").click();
  const opener = page.getByRole("button", { name: "Create", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Create a collection" });
  await dialog.waitFor();
  await dialog.getByLabel("Collection name").fill("New notes");
  await dialog.locator(".folder-picker").click();
  await dialog.locator(".folder-picker").getByText("/home/example/new", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Create collection", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "This folder already has a collection" }).waitFor();
  assert.equal(await dialog.getByLabel("Collection name").inputValue(), "New notes");
  for (let index = 0; index < 12; index++) {
    await page.keyboard.press("Tab");
    assert.equal(await dialog.evaluate((element) => element.matches(":modal") && (element.contains(document.activeElement) || document.activeElement === document.body)), true, "creation dialog never focuses background controls");
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await opener.evaluate((element) => document.activeElement === element), true, "closing restores focus to the opener");
}

function portalAuthorizationFixture(id) {
  // An omitted capabilities declaration is legacy v1 exact-operation consent.
  return {
    id,
    flow: "authorization_code",
    requested_operations: ["read", "create", "delete"],
    collection_id: null,
    expires_at: "2099-08-01T00:00:00.000Z",
    application_id: "app-workout-journal",
    application_name: "Workout journal",
    distribution: "web",
    application_origin: "https://journal.example",
    homepage: "https://journal.example",
    project_url: null,
    icon: null,
    requirements: { contracts: [], access: "full_collection" },
    provisions: { type_packs: [] },
    notifications: { criteria: [] },
    available_collections: [],
    unavailable_connectors: []
  };
}

function portalAtomicAuthorizationFixture(id) {
  return {
    ...portalAuthorizationFixture(id),
    requested_operations: [
      "describe", "changes", "read", "query", "list_views", "execute_view",
      "read_view_source", "validate", "read_type", "create", "update", "rename", "delete"
    ],
    requirements: {
      contracts: [],
      access: "full_collection",
      capabilities: {
        contract_version: 2,
        required: ["collection.read"],
        optional: ["records.create", "records.edit", "records.delete"]
      }
    }
  };
}


async function expectText(page, value) {
  await page.getByText(value, { exact: true }).waitFor();
}

async function auditPage(page, label, options = {}) {
  assert.equal(await page.locator("html").getAttribute("lang"), "en", `${label}: language`);
  assert.equal(await page.locator("main").count(), 1, `${label}: one main landmark`);
  assert.equal(await page.locator("h1").count(), 1, `${label}: one primary heading`);

  const structuralProblems = await page.evaluate(() => {
    const visible = (element) => {
      const closedDetails = element.closest("details:not([open])");
      if (closedDetails) {
        const summary = closedDetails.querySelector(":scope > summary");
        if (!summary?.contains(element)) return false;
      }
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== "hidden"
        && style.display !== "none"
        && bounds.width > 0
        && bounds.height > 0;
    };
    const labels = new Map();
    for (const element of document.querySelectorAll("[id]")) {
      labels.set(element.id, (labels.get(element.id) ?? 0) + 1);
    }
    const duplicateIds = [...labels.entries()]
      .filter(([, count]) => count > 1)
      .map(([id]) => id);
    const unnamedControls = [
      ...document.querySelectorAll(
        "button, a[href], input, select, textarea, summary, [role=button], [role=switch]"
      )
    ].filter((element) => {
      if (!visible(element) || element.matches(":disabled")) return false;
      const labelledBy = element.getAttribute("aria-labelledby")
        ?.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      const enclosingLabel = element.closest("label")?.textContent;
      const explicitLabel = element.id
        ? document.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent
        : "";
      const name = element.getAttribute("aria-label")
        || labelledBy
        || explicitLabel
        || enclosingLabel
        || element.getAttribute("title")
        || element.textContent
        || element.getAttribute("placeholder");
      return !name?.trim();
    }).map((element) => element.outerHTML.slice(0, 180));
    const headingLevels = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")]
      .filter(visible)
      .map((heading) => Number(heading.tagName.slice(1)));
    const headingSkips = headingLevels
      .slice(1)
      .filter((level, index) => level > headingLevels[index] + 1);
    return { duplicateIds, unnamedControls, headingSkips };
  });
  assert.deepEqual(
    structuralProblems,
    { duplicateIds: [], unnamedControls: [], headingSkips: [] },
    `${label}: semantic structure`
  );

  const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send("Accessibility.getFullAXTree");
  await session.detach();
  const interactiveRoles = new Set([
    "button",
    "checkBox",
    "comboBox",
    "link",
    "radioButton",
    "switch",
    "textField"
  ]);
  const unnamedAccessibleControls = nodes
    .filter((node) => !node.ignored && interactiveRoles.has(node.role?.value))
    .filter((node) => !node.name?.value?.trim())
    .map((node) => node.role?.value);
  assert.deepEqual(
    unnamedAccessibleControls,
    [],
    `${label}: accessibility-tree control names`
  );

  await page.emulateMedia({ reducedMotion: "reduce" });
  const movingElements = await page.evaluate(() =>
    [...document.querySelectorAll("*")]
      .filter((element) => {
        const style = getComputedStyle(element);
        const durations = [
          ...style.animationDuration.split(","),
          ...style.transitionDuration.split(",")
        ].map((value) => value.endsWith("ms")
          ? Number.parseFloat(value) / 1_000
          : Number.parseFloat(value));
        return durations.some((duration) => Number.isFinite(duration) && duration > 0.02);
      })
      .map((element) => `${element.tagName.toLowerCase()}.${element.className}`)
      .slice(0, 10)
  );
  assert.deepEqual(movingElements, [], `${label}: reduced-motion styling`);
  await page.emulateMedia({ reducedMotion: "no-preference" });

  if (options.keyboard) await assertKeyboardReachability(page, label);
}

async function assertKeyboardReachability(page, label) {
  const expected = await page.evaluate(() => {
    const visible = (element) => {
      const closedDetails = element.closest("details:not([open])");
      if (closedDetails) {
        const summary = closedDetails.querySelector(":scope > summary");
        if (!summary?.contains(element)) return false;
      }
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== "hidden"
        && style.display !== "none"
        && bounds.width > 0
        && bounds.height > 0;
    };
    // A radio group is one Tab stop, on its checked radio; arrow keys reach the others.
    const arrowKeyRadio = (element) => element.matches('input[type="radio"]:not(:checked)')
      && document.querySelector(`input[type="radio"][name="${CSS.escape(element.name)}"]:checked`) !== null;
    return [
      ...(document.querySelector("dialog:modal") ?? document).querySelectorAll(
        "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary"
      )
    ].filter(visible).filter((element) => !arrowKeyRadio(element)).map((element, index) => {
      const id = `a11y-${index}`;
      element.setAttribute("data-a11y-test", id);
      return { id, element: element.outerHTML.slice(0, 180) };
    });
  });
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    document.body.focus();
  });
  const reached = new Set();
  for (let index = 0; index < expected.length * 2 + 2 && reached.size < expected.length; index += 1) {
    await page.keyboard.press("Tab");
    const active = await page.evaluate(() =>
      document.activeElement?.getAttribute("data-a11y-test") ?? ""
    );
    if (active) reached.add(active);
  }
  const expectedIds = expected.map(({ id }) => id);
  const missing = expected.filter(({ id }) => !reached.has(id));
  assert.deepEqual([...reached].sort(), expectedIds.sort(),
    `${label}: every visible control is keyboard reachable; missing ${missing.map(({ element }) => element).join(", ")}`);
}

function watchPageErrors(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (entry) => {
    if (entry.type() === "error") errors.push(entry.text());
  });
  return errors;
}

async function serveStaticApplication(root) {
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      const relativePath = decodeURIComponent(pathname).replace(/^\/+/, "");
      let target = resolve(root, relativePath || "index.html");
      if (!target.startsWith(`${root}${sep}`) && target !== root) {
        response.writeHead(400).end();
        return;
      }
      try {
        if (!(await stat(target)).isFile()) throw new Error("not a file");
      } catch {
        target = resolve(root, "index.html");
      }
      const body = await readFile(target);
      response.writeHead(200, {
        "content-type": contentType(target),
        "cache-control": "no-store"
      });
      response.end(body);
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(error instanceof Error ? error.message : String(error));
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function contentType(path) {
  return {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff": "font/woff",
    ".woff2": "font/woff2"
  }[extname(path)] ?? "application/octet-stream";
}
