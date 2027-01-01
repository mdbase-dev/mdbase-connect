## Fixed

- Signing in, and approving an app that works online, no longer fail when the connection drops for a moment while the browser is open. Android cuts an app's network when another app is in front.
- `mdbase serve --remote` in a LAB or staging build asks that environment for access by default, as signing in already did, and no longer production.
