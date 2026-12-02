# ADR 0014. Durable draft checkpoints in the SDK record session

Accepted on 1 December 2026. [Maintainer decision](https://github.com/mdbase-dev/mdbase-connect/issues/2228#issuecomment-7306410421)

Reader #455 showed what happens when a second device edits a record while the first device holds unsent text. Reader checkpointed the new remote body as the base of an older local edit. On reload the two appeared compatible and Reader submitted the wrong body.

## Ownership and identity

An application opts a record lease into device-local draft storage. The SDK owns the checkpoint format, persistence and recovery decisions. Its identity includes the application's local storage scope, account or local workspace, collection and stable record ID. A rename keeps the checkpoint attached to the record. Opening a different account or collection cannot expose it. Host-specific storage, including extension storage, can implement the storage operations.

A versioned checkpoint contains the original revision, body and frontmatter needed to interpret the edit, plus the latest draft body and field changes (including explicit unsets). Before dispatching a save, persist the captured edits and the existing `RecordRecoveryRef` with the draft. The witness identifies the exact submitted mutation. Later typing can change the draft while that capture is outstanding.

## Lifecycle

- Capture the base when a clean record is first edited. Later edits, page hide and pending receipts preserve that base. So does a record notification, unless the draft edits only the body and the change is only to the frontmatter, in a block that is the same or ends its last line before and after: the draft then follows it, and its base is the record as changed, with the body it was typed over (`docs/sdk-record-editing.md`). A draft in a live room, or of text a room handed back, keeps its base. Persist edits on a bounded schedule and flush outstanding checkpoint work on hide or final release. If the initial storage read fails, surface the problem and open the session without draft persistence or import. Its leases may still save. If storage fails after opening, retain the in-memory draft and refuse dispatch until persistence succeeds.
- Reopen an outstanding checkpoint in a paused state. Show the local draft and current record. Editing, autosave and explicit submission wait for the person's choice, even when the current revision still matches. Settle an outstanding capture using only its original mutation identity. The stored capture binds that mutation to its record. Confirmation can omit the inline record, but a receipt naming only other records cannot settle it. A confirmed readback matching the recovered body and every staged field change retires the draft. Otherwise keep the draft for review. An unknown outcome preserves the capture and draft.
- Keeping local edits begins a deliberate edit against the reviewed current revision. Discarding drops the reviewed draft. If another window changed or discarded the checkpoint, pause the losing writer for review. Keeping its edits requires a compare-and-swap against the generation observed at the conflict. Discarding those in-memory edits leaves the competing generation alone. Discarding an owned draft still requires its reviewed generation to match. Native protections and deletion continue to gate submission.
- Only an acknowledged save advances the base body of a continuing draft; the frontmatter under a draft of the body follows the record, as above. Require the original receipt and qualified same-record readback. A peer edit since acknowledgement still needs conflict handling. Preserve edits typed after capture: text typed since continues as the draft without a review when the readback has the body the save wrote, whether or not the receipt names the revision, because a receipt looked up by its mutation does not. A field edited since still needs the revision the receipt names, or a review. Delete only the checkpoint generation actually settled, so an older save cannot erase another window's work.

## Adoption and verification

Reader adopts this contract in its source-note editor, annotation editor and extension source-note editor. Import existing unsaved drafts before removing their old storage entries. The extension keeps its checkpoints in browser-session storage. Each adoption replaces its persistence and reload decisions with the session's snapshot and explicit choice.

After Reader, track Editor's adoption in a separate issue. Editor keeps its local record session until the SDK checkpoint is available. Remove its unreachable recovery state machine and migrate editing to the SDK session. Writer, Journal and TaskNotes follow in separate changes.

Exercise reload after typing and page hide, remote changes during a draft, field unsets, save acknowledgement with newer typing, uncertain and pending receipts, competing windows, storage failure and isolation across accounts and collections. In the Reader #455 regression, reopening must preserve the original base and make zero writes until the person chooses.
