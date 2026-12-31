## Added

- `mdbase serve --remote` (still a hidden command) opens a collection over the network for a native app, with no local copy: it asks for approval in the browser, connects to the cloud copy or to one of your computers, and reconnects by itself.
- `mdbase serve` answers where links lead (`links`), as the runtime resolves them.
- `mdbase serve --remote` lists, downloads and uploads attachments. An upload survives a dropped connection and can be sent again safely.
- `mdbase batch` and `mdbase serve` can delete and move attachments, in the same atomic write as records.
- The runtime builds and runs on Android. An app starts the sync service there and hands it a key kept by the Android Keystore; the service's secrets are sealed with it.
- A held attachment (the same file changed on two computers) can be resolved: keep mine, take theirs, keep both or delete. It used to be refused for files.
- Private collections work on Android: the sync service keeps their keys sealed by the Android Keystore.
- `mdbase account collections` lists the synced collections in your account, also those that aren't on this computer. A signed-in computer may ask the server for their names; an app installation may not.
