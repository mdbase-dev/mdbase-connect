## Changed

- An open Editor note follows a rename made on another device and keeps the text you are editing.
- Editor keeps unsent edits with the note across renames. Reopening a recovered draft lets you review it before saving or discarding it.
- Typing while a new note opens follows the created note across renames. If someone edits it first, Editor keeps your text for review or copying.
- Editor rejects typing or pastes that exceed the editing limit and keeps the previous text. If a synced collection refuses a save for size, the draft remains available.
- A failed note refresh leaves Undo available for a change that already succeeded.
- Editor keeps typing during a save and opens notes even when the browser cannot back up drafts. It keeps an older draft until its complete edit has been imported.
- After a reload, a confirmed save unlocks the note. Any later edits are available for review. If another window changes the local draft, you can keep writing or take the saved note while preserving the other window’s copy.
- Properties hands edits to the note as soon as the form is valid. Closing an invalid form discards its edits and shows a notice. Leaving unfinished Advanced JSON offers a choice to continue editing or discard it. If a field changes elsewhere while its text is still in the panel, the panel shows both values before saving. A note continues saving when you switch away.
- Switching collections finishes scheduled note saves, including drafts already backed up on the device. Signing out checks for unsaved writing.
- Undo restores a deleted note with its draft available for review. Renames, folder moves and Undo check the original note and path and can proceed after an edit to the text, and selecting a new note at a reused path opens that note.
- Note commands check record identity when a path is reused. Switching large notes releases the previous note before opening the next.
- If another writer takes the proposed filename, New note tries the next available name. A lost create reply stops the attempt. Choosing Retry keeps the original filename.
- After you leave a recovered note, its unanswered review continues to protect it from moves and deletion.
- An Untitled note takes its filename from the first title when saving that title succeeds. A refused or unconfirmed save leaves the filename alone.
- If you lose edit access while typing a property, the panel keeps the text available to copy and explains the access change.
