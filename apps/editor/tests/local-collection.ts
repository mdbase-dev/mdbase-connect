import { test, type BrowserContext, type Page, type Route } from "@playwright/test";

const editor = "https://editor.mdbase.dev";
const preview = new URL(`http://127.0.0.1:${process.env.MDBASE_EDITOR_E2E_PORT ?? 42873}`);
const seeded = new WeakMap<BrowserContext, number | null>();

export async function registerEditor(context: BrowserContext) {
  await context.route("https://connect.mdbase.dev/v1/apps/register", async (route) => {
    const { manifest } = route.request().postDataJSON();
    const digest = "cc".repeat(32);
    await route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: { application: {
      id: "55555555-5555-4555-8555-555555555555",
      name: manifest.name,
      manifest_digest: digest,
      canonical_identity: `bundle:${manifest.id}:sha256:${digest}`,
      family_identity: `bundle:${manifest.id}`,
      distribution: "web",
      application_declaration: manifest
    } } });
  });
}

async function servePreview(route: Route) {
  const url = new URL(route.request().url());
  const response = await fetch(preview.origin + url.pathname + url.search, {
    headers: { "accept-encoding": "identity" },
    redirect: "manual"
  });
  await route.fulfill({
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: Buffer.from(await response.arrayBuffer())
  });
}

/** Serve the built app at its declared origin. Only its registration uses a fixture.
 * Everything in the collection is written through the packaged SDK in this context. */
async function serveLocalEditor(context: BrowserContext) {
  if (seeded.has(context)) return;
  await registerEditor(context);
  await context.route(editor + "/**", servePreview);
  seeded.set(context, null);
}

export async function seedLocalCollection(context: BrowserContext, count: number, reserveRooms = false) {
  await serveLocalEditor(context);
  if (seeded.get(context) !== count) {
    const setup = await context.newPage();
    try {
      await setup.goto(editor + "/tests/fixtures/seed.html");
      await setup.evaluate(range => window.seedEditorCollection(range), { previous: seeded.get(context) ?? 0, count, reserveRooms });
      seeded.set(context, count);
    } finally {
      // A room membership lasts as long as its connection. The test context closes this page.
      if (!reserveRooms || seeded.get(context) !== count) await setup.close();
    }
  }
}

export async function navigateToEditor(page: Page, count?: number, search = "", options?: Parameters<Page["goto"]>[1]) {
  if (count === undefined) await serveLocalEditor(page.context());
  else await seedLocalCollection(page.context(), count);
  await page.goto(editor + "/" + search, options);
}

// SDK population and navigation have a bounded setup step. Preserve the test's
// full interaction timeout and charge it only for time spent outside this step.
export async function prepareWorkspace(title: string, prepare: () => Promise<void>) {
  const setupTimeout = 60_000;
  const info = test.info();
  const timeout = info.timeout;
  const started = performance.now();
  if (timeout) info.setTimeout(timeout + setupTimeout);
  try {
    await test.step(title, prepare, { timeout: setupTimeout });
  } finally {
    if (timeout) info.setTimeout(timeout + Math.ceil(performance.now() - started));
  }
}

export async function openLocalCollection(page: Page, count: number, search = "") {
  await prepareWorkspace("Open the populated browser collection", async () => {
    await navigateToEditor(page, count, search);
    await waitForLocalWorkspace(page);
  });
}

export async function waitForLocalWorkspace(page: Page) {
  await page.locator(".app-shell").waitFor({ state: "visible" });
  await page.locator('.note-scroll[aria-busy="true"]').waitFor({ state: "detached" });
}

export async function reloadLocalCollection(page: Page) {
  await prepareWorkspace("Reload the browser collection", async () => {
    await page.reload();
    await waitForLocalWorkspace(page);
  });
}

/** Hold the real workspace module while the HTML opening screen is inspected. */
export async function holdWorkspaceModule(page: Page) {
  const { promise, resolve } = Promise.withResolvers<void>();
  await page.route("**/assets/SdkEditorRoot-*.js", async route => {
    await promise;
    await servePreview(route);
  });
  return resolve;
}

// Population writes through the SDK have their own setup timeout. The test
// timeout and the product's latency budgets start with a populated collection.
export const largeCollectionTest = test.extend<{ populatedPage: Page }>({
  populatedPage: [async ({ page }, use) => {
    await seedLocalCollection(page.context(), 10_000);
    await use(page);
  }, { timeout: 240_000 }]
});
