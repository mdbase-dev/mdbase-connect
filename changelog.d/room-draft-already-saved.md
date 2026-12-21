## Fixed

- SDK rooms: reloading or closing a note while someone else is typing in it no longer brings back "recovered" text that is already in the note. A room hands a leaving session only text that was typed in that session. A stored draft whose text the record already has is removed without review, and restoring one no longer takes out what was written since. Text a room hands back after a lost connection is no longer written a second time when the others in the room have already saved it.
