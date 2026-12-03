## Changed

- Runtime: a new device starts from the collection's newest snapshot instead of replaying the whole log, even when the log hasn't been compacted yet, as `snapshot.md` §8 describes. A device approved before its key arrives waits for the key, then installs. The snapshot gets the same checks as an install after the log has been trimmed. If the snapshot is refused, the device keeps the policy it had and replays the log. A 10,000-note cloud copy then replays only the entries after the snapshot. Before, every young collection replayed in full on every new device (connect#2384).
