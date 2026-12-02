## Fixed

- Record sessions can save large notes and finish conflict review when a peer edit or receipt takes the client over its 96 MiB admission budget. Size is refused only when a caller opens a record, imports a draft or makes an edit; opening a record restores its saved draft even when a previous peer version was larger than the editing limit.
- A stored or imported record draft is decoded in full before a session takes anything from it. One that cannot be read fails the open with `invalid_request` and leaves the stored entry as it is; a numeric revision or a field value that is not a field value is no longer accepted.
- An imported draft that is not used is released, and an open aborted while its draft is read writes nothing to the draft store.
- Typing in one record session no longer measures every other open session.
