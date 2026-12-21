## Changed

- Live rooms in the SDK reassemble a message only from the member that sent its frames, answer each member's request for the room's document at most twice a second with a bounded send queue, take a document from a member whose replica is ahead only once this replica's log shows the same text, and apply no update that puts anything but text in the room's document.
