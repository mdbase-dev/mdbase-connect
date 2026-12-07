## Changed

- SDK rooms: a record session opened with `checkpoint` now keeps what was typed in a live room and is not saved yet as its device draft, and removes it once the room has saved. An app can leave the session in the room while the connection is away: the room saves its text when the connection returns, merged with what the others typed. `RoomHandle` gains `draft`, and `RoomEvents` an optional `typed`.
