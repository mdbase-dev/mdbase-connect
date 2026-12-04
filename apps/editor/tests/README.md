# Editor browser tests

Run `pnpm test:e2e` from `apps/editor`. The signed-out collection fixture writes notes through the packaged SDK.

Mobile Chromium and WebKit with origin-private file system (OPFS) support run
the mobile navigation and layout cases. Playwright’s Linux WebKit lacks OPFS,
so those cases verify the storage-unavailable screen on Linux. CI does not
cover real Safari or iOS storage.
