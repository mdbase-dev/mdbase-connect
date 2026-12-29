## Fixed

- Choosing **Keep mine** for a late save to a removed file now restores the file in the original folder as well as syncing the text to other devices.
- If another device edits a note before an offline **Keep mine** or custom edit can sync, a rejected answer reopens the conflict with your chosen text and the latest version.
- Desktop refreshes the file list when a conflict changes before you answer. SDK apps can pass the reviewed hold to `resolveHold(hold, action)` to get the same protection.
- SDK record sets now catch deletions and type changes that arrive before the affected page loads. They also pick up write confirmations during reads and skip a second pass over records already shown on initial load.
- Desktop shows **Catching up** while the local copy is behind the latest known change. After you add or create a folder, Desktop finds its collection even if the list was filtered and offers **Turn on sync** when ready.
- Deleting a note on one device just before another device's edit or rename arrives now asks what to keep. Previously the file stayed missing on the first device with no message.
- Renaming a file just before another device's edit arrives now keeps both changes instead of opening a conflict. If both devices rename it, the later name is used and no second note appears.
- A conflict now always offers the text in the file. After several offline saves, a merged edit or a rename it could offer an older version, and the newer text then stayed on one device without syncing.
- Choosing **Delete** in a conflict no longer removes an edit from another device that has not arrived yet.
