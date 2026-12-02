## Changed

- An open Editor note follows a rename made on another device and keeps the text you are editing.
- Editor keeps unsent edits with the note across renames. Reopening a recovered draft lets you review it before saving or discarding it.
- Typing while a new note opens follows the created note across renames. If someone edits it first, Editor keeps your text for review or copying.
- Editor keeps oversized edits visible, warns before leaving unsaved writing, and shows both property values when resolving a conflict.
- A failed note refresh leaves Undo available for a change that already succeeded.
- Editor keeps typing during a save and opens notes even when the browser cannot back up drafts. It keeps an older draft until its complete edit has been imported.
- After a reload, a confirmed save unlocks the note. Any later edits are available for review. If another window changes the local draft, you can keep writing or take the saved note while preserving the other window’s copy.
- Source and Advanced keep unfinished writing across note switches and warn before reload. Advanced saves only the fields you changed and asks which value to keep when someone else edits the same field.
- Switching collections can proceed once writing is safe on the device. Signing out checks for unsaved writing. If a note is deleted while an oversized edit is on screen, Copy text includes that edit.
- Undo restores a deleted note with its draft available for review. Undoing a rename checks the note’s identity, and selecting a new note at a reused path opens that note.
- Note commands check record identity when a path is reused. Switching large notes releases the previous note before opening the next.
