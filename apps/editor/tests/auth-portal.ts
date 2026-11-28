import { fileURLToPath } from "node:url";
import { test as base, type Page } from "@playwright/test";
// Sibling Portal specs must share this runner instance under hoistingLimits.
export { expect } from "@playwright/test";

export const authentication = {
  provider: "session",
  providers: [
    { id: "google", label: "Continue with Google", login_url: "/auth/google" },
    { id: "github", label: "Continue with GitHub", login_url: "/auth/github" }
  ],
  registration: "open",
  password_login: true,
  password_recovery: true,
  password_public_registration: true,
  external_public_registration: true,
  agreements: {
    terms: { version: "1", url: "https://mdbase.dev/terms/" },
    privacy: { version: "1", url: "https://mdbase.dev/privacy/" }
  }
};

export const googleFixture = `window.google = { accounts: { id: {
  initialize(config) { window.googleFixtureConfig = config; },
  renderButton(element, config) {
    element.dataset.theme = config.theme;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'mdbase-button provider-button';
    button.style.width = config.width + 'px';
    button.textContent = 'Continue with Google';
    button.onclick = () => window.googleFixtureConfig.callback({credential:'fixture-credential'});
    element.append(button);
  }
} } };`;

// Each worker starts its own preview. The OS picks the port so a replacement
// worker can start while the previous worker is still shutting down.
export const test = base.extend<{}, { authPortal: string }>({
  authPortal: [async ({}, use) => {
    const root = fileURLToPath(new URL("../../portal", import.meta.url));
    const { preview } = await import("../../portal/node_modules/vite/dist/node/index.js");
    const portal = await preview({ root, preview: { host: "127.0.0.1", port: 0 } });
    try {
      const address = portal.httpServer.address();
      if (!address || typeof address === "string") throw new Error("Local auth portal did not bind a TCP port.");
      await use(`http://127.0.0.1:${address.port}`);
    } finally {
      await portal.close();
    }
  }, { scope: "worker" }]
});

export async function installAuthRoutes(page: Page, origin: string) {
  await page.route(`${origin}/v1/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ status: path === "/v1/me" ? 401 : 200, json: path === "/v1/auth/config" ? authentication : {} });
  });
  await page.route(`${origin}/auth/google?**`, (route) => route.fulfill({
    json: { client_id: "fixture-client", nonce: "fixture-nonce" }
  }));
  await page.route("https://accounts.google.com/**", (route) => route.fulfill({
    contentType: "application/javascript", body: googleFixture
  }));
}
