## Fixed

- SDK: a record session no longer writes a frontmatter field over someone else's change to it when the field was edited while an earlier save was settling. The save stops in `conflict`, as it does for the body.
- SDK: a write submitted after `close()` is refused before it is recorded, so the next client does not restore it as a failed write.
- SDK: a `flush()` that has to wait for another one to finish answers `cancelled` at its own `timeoutMs` instead of waiting for the other's, and no longer leaves the session in `error`.
- SDK: a released record session is no longer kept only because its record still reads as pending.
