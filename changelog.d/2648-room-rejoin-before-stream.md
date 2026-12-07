## Fixed

- SDK rooms: a session that joins a live room before its replica is back on the room's stream no longer starts a competing document of its own. When the stream arrives and lists writers, a document it started with nothing typed in it is dropped and the session takes the room's document. Previously the other members switched to the newcomer's document and showed the note read-only for a moment, which dropped keys typed in the Editor while an Obsidian user renamed the note in a vault synced by the desktop app.
