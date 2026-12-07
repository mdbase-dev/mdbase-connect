## Fixed

- SDK rooms: a session that typed in a live room while its connection to the replica was down saves that text as soon as it has joined the room again. Before, the save waited for the room's next attempt, up to 30 seconds later, unless more was typed.
