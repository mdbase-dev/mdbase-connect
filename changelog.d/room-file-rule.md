## Added

- An editor holding a note open in a live room can save its file while peers type. Header edits continue to sync separately.
- When the editor leaves, the replica reconciles saved and confirmed text. Overlapping edits that need a decision offer both versions on the note.
- A reconnecting editor has 15 seconds to reclaim its room file.
- The local store format moves to version 4.
