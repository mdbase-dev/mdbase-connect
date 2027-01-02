## Fixed

- Signing in, and approving an app that works online, no longer fail when the connection drops for a moment while the browser is open. Android cuts an app's network when another app is in front.
- `mdbase serve --remote` in a LAB or staging build asks that environment for access by default, as signing in already did, and no longer production.
- `mdbase serve --remote` takes `--back URL`, an address of the app's own. The page shown after approving goes back to the app there.
- `mdbase serve --remote` says what the account calls the collection when it is ready.
- `mdbase serve --remote` tries again every two seconds for the first half minute without a connection, so an app that was just approved or woken opens sooner.
- Each record a `query` finds in `mdbase serve` comes with its revision, so an app that kept what it read before can ask only for what is different.
