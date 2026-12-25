## Fixed

- Editor: typing in a note no longer stays at "Changes haven't reached the server" without ever reaching the collection when the collection refuses a live-room save. The Editor now writes the text as an ordinary save. If that save is refused too, the note shows that it needs attention, with the latest version and a way to keep your edits, instead of saying nothing. Unsaved room text that nothing tries to save for a minute is written the same way.
- SDK rooms: a room checkpoint that the log refuses after the replica took it, with no newer entry following, no longer leaves the room waiting forever. After five seconds the room hands the text back to its record session, which writes it and reports any refusal.
