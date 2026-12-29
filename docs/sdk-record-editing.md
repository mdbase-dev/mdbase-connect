# SDK: record editor leases

```ts
const lease = await db.records.open({path: "notes/writing.md"}, {
  autosave: {idleMs: 500}, // omitted/false means explicit flush only
  signal,
});
const stop = lease.session.subscribe(() => render(lease.session.getSnapshot()));
lease.session.setBody(editedBody);
lease.session.patchFrontmatter({title: "New title"}); // undefined unsets a key
// Called when the user chooses Save and close.
async function saveAndClose() {
  const result = await lease.session.flush({ timeoutMs: 30_000, signal });
  if (!result.ok) return showProblem(result.problem);
  // The user may have typed more while the save was in flight.
  if (lease.session.getSnapshot().dirty) return;
  if (result.saved === "on_device") showStatus("Saved on this device");
  stop();
  lease.release();
}
```

UUIDs and `{path}` selectors use ordinary native `get`/`update` operations. Full
native document/body/revision and current protection gates are required; edits
use the actual source's whole-document CAS, field observations and body base.
There is no source reconstruction, replacement record UUID or new app database.
`records.open` throws SDK errors. A failed `flush` returns `{ok: false, problem}`.
Keep the lease open so the person can review the problem and the draft.
A successful flush returns the record. When it includes `saved: "on_device"`,
use [collection sync status](sdk-sync-status.md) to follow delivery.
Snapshots hold the plain `frontmatter` with unsaved changes applied, native `record`/`remote`, draft `body`,
`dirty`, `problem`, and the original `recovery` mutation identity/receipt/`Write`.
Saved requires actual confirmed, unprotected, same-UUID full native readback;
receipt confirmation alone (or optimistic/pending readback) is insufficient.

To keep a delete made on another device, open the lease with
`db.records.open(id, {requireLive: true, autosave: {idleMs: 1200}, signal})`.
This applies to autosave and explicit flush. For a direct write, use
`db.update(record, {body, requireLive: true})`. The precondition travels with
the queued update: if the ID is tombstoned at replay, its receipt is `rejected`
with `problem.code === "not_found"` and `problem.reason === "deleted"`. For a
direct update, await `write.confirmed` to observe the refusal, not just `update()`.
Keep the draft for copying rather than creating a new record. Without the
option, an update can still restore a deleted record. Older runtimes cannot
process the guarded operation; do not retry it as an unguarded update.

Submission is serialized per UUID/client. A mutation ID is exposed through the
snapshot **before** submission. After an ambiguous submit or readback failure,
the session looks up that mutation's receipt. A pending or unknown receipt
keeps its original identity. If the replica answers that it has no receipt
for a captured draft, the session that dispatched the update can send its exact
operation again under the original ID. With a checkpoint it first claims the
current generation. A reopened or imported draft waits for Restore or Discard.
Restore saves any remaining edits under a new ID. Edits typed after dispatch
stay with the draft. A unique pending operation from this client's native pending
API can recover an editor session; foreign or
ambiguous pending ownership refuses. For leases opened without a draft checkpoint, retain the
snapshot's `RecordRecoveryRef` (`mutationId`, `recordId`, `baseRevision`) in the
caller-owned recovery state and pass it as `open(..., {recovery})`, particularly
when the receipt settled but readback failed. Ordinary leases infer no ownership from a shared current pending record. Opt-in checkpoints also retain unsent edits, as described below.

A definite refusal that proves the write was not applied clears the capture and
its retained recovery identity, while keeping the unsaved body and frontmatter
patch dirty. A revision conflict enters `conflict` with current native `remote`
readback for explicit `resolve`, when the change underneath touches what the
draft changes (below); `not_found` enters `deleted`, and leaves it when the
record is restored under its ID: the draft is a draft of it again, or a
conflict when it came back changed; validation and
permission refusals enter `error`. Correct the draft or restore access, then
deliberately flush again. Release/reopen on the same client retains the draft
without restoring a nonexistent mutation. A transport failure, timeout,
cancellation after dispatch, uncertain storage failure or `outcome_unknown`
retains the original recovery identity. A refusal after retrying a lost request
also cannot prove that the earlier attempt applied nothing.

Active leases share the UUID's draft/session and must agree on requireLive/autosave/timeout
policy. Releasing/aborting one lease unsubscribes it without closing the client
or evicting another lease. Last release stops autosave/observation and aborts
late delivery, retaining unsaved/recovering data for reopen on the same client.
Client close suspends all leases. A client admits up to 64 record sessions and
uses **96 MiB** as its admission budget across active and retained sessions.
The following calls can refuse with `record_session_budget`:

- `records.open` when adding a record or accepting an imported draft.
  Reopening a retained session adds no record and lets its owner settle the draft.
- `setBody` when supplying a body.
- `patchFrontmatter` when supplying field edits.
- `resolve({body})` when supplying new text for a conflict.

A refusal leaves existing drafts and stored entries intact. Once the current
record is admitted, a valid SDK checkpoint is restored at any size. Its base
or captured body may include a peer version larger than the text limit.
Restored drafts, peer versions,
readbacks, receipts, save captures, review bases and text returned by a room
all count. A session always accepts them, even when they take the client over
96 MiB. While over budget, new records and edits that increase the total are
refused. Edits that hold or reduce the total, choosing mine or theirs, saving,
and releasing leases can still proceed. The size of the records and related
receipts involved determines the additional retention.

Text shared across a session's record, draft and captured versions counts once
at two bytes per UTF-16 code unit, including a body at the end of its document.
Two different bodies each count in full. The accounting includes metadata and
field changes. Peak heap usage can differ.

Synced replicas admit new writes of up to 1 MiB of complete UTF-8 source,
including frontmatter. Local-only replicas bypass that write limit. On
admission, documents and bodies can contain up to 8,388,608 UTF-16 code units
each. A device checkpoint serializes the admitted state. Storage failures,
including device quota, surface through the checkpoint problem and preserve
the prior stored entry.

A draft of the body follows changes to the frontmatter. While a session holds
a draft that edits only the body, a change someone else makes to the record's
fields is not a conflict: it becomes the record the draft is made against. The
snapshot shows it, the next save names its revision, and a stored draft
(below) has it as its base. The session asks, with `conflict`, when the body
changed, also when it changed to the very text the draft has: the choice is
then between two equal things, and the session does not take someone else's
save, which may still be refused, for its own. It also asks when the
frontmatter block itself came or went, or no longer ends its last line,
because the body is written after it.

A draft that sets or removes a field does not follow. What a field patch does
depends on the rest of the frontmatter, the record's path and its type, so any
change to the record is a conflict, as is a rename that changed a field the
path holds. A rename that left the source and every field as they were is
followed. In a room, fields are written by name and only a change to a field
the draft sets is a conflict (below).

A write of the body that the replica or the log refuses because the record
moved between the session's read and the write is made again, once, under the
same rule, while the flush that made it is still running, the session still
has its draft and its checkpoint store has no problem. A write refused after
its flush answered, as one that `flush` reported `saved: "on_device"` can be,
is a conflict. A save that follows a change is an ordinary write of the body:
the record's type rules run for it as for any other.

For a settled CAS conflict, `resolve({keep: "mine" | "theirs"})` or
`resolve({body})` explicitly rebases on a genuine confirmed/unprotected remote
readback. Native held/unresolved records remain refused: the current native
hold-resolution producer lacks caller-captured mutation identity and cancellation,
so this helper cannot safely resolve a hold or retry its unknown outcome. It does
not use a fresh `resolveHold` call as a workaround. Change notifications hydrate
the same UUID; observer failure is exposed, not treated as a successful refresh.

## Reviewing a file conflict

Pass the exact `Hold` the user reviewed to `resolveHold`. Keep any hand-edited
replacement text in a separate draft. A later save or another view answering
the prompt can change the choice while the dialog is open.

```ts
import { isMdbaseError, type Hold, type MdbaseClient } from "@mdbase-dev/sdk";

async function takeTheirs(db: MdbaseClient, shown: Hold) {
  try {
    return await db.resolveHold(shown, "take_theirs");
  } catch (error) {
    if (isMdbaseError(error, "not_found") ||
        (isMdbaseError(error, "conflict") && error.reason === "hold_changed")) {
      showChoices(await db.listHolds());
      return;
    }
    throw error;
  }
}
```

Use the object from `listHolds()` or `onHolds()`. Passing only `shown.id`
keeps the legacy behavior and applies to whichever choice is open. If an
older replica rejects the guarded request, update it before trying again.
A returned write can still be pending. Follow its receipt before showing
that the answer has synced.

## Writer lease mapping

Writer's editor leases are local references to a shared draft/session, not
server-issued exclusive editing locks. Its existing lease contract maps to the
public SDK without a new lease RPC:

| Writer use | Public SDK operation |
| --- | --- |
| Open/follow a manuscript or embedded record | `records.open(ref, {autosave, timeoutMs, signal})`, session `subscribe` / `getSnapshot` |
| Edit body or staged frontmatter | Session `setBody` / `patchFrontmatter` |
| Autosave or explicit bounded save | Session `flush`; actual revision CAS and original mutation/receipt recovery |
| Show saved/conflict/recovery/deleted state | Genuine session snapshot; confirmed receipt plus full confirmed/unprotected same-UUID readback for saved |
| Choose a settled CAS conflict result | Session `resolve`; native held/unresolved records remain refused |
| Recover across client lifetimes (caller retains witness) | Retained `RecordRecoveryRef` passed to `records.open`; never a replacement mutation |
| Close an editor | Unsubscribe and `lease.release`; local lifetime release, not a remote unlock or save acknowledgment |

Sharing is per UUID/client, not across devices or independent clients. Revision
CAS protects save attempts; it does not exclude another editor. Writer's lease
flow does not need presence. Presence (`client.presence`, marker `presence-v1`)
shows who else has the record open and what they say they are doing; it is
never a lock or write authority, and a peer shown as editing does not make a
save conflict less possible.
This mapping does not qualify Writer's native UI/runtime integration.

## Editing the body with other people

Open the record with a live room and the people who have it open see each
other's typing as it happens (ADR 0015). Yjs is a peer dependency of this entry
point only: install `yjs` next to the SDK, and nothing else in the SDK loads it.

```ts
import { liveRooms, roomText } from "@mdbase-dev/sdk/room";

const lease = await db.records.open(ref, { room: liveRooms });
lease.session.subscribe(() => {
  const { room, body } = lease.session.getSnapshot();
  const text = roomText(lease.session.getSnapshot()); // a Y.Text, or null
  if (text) bind(editor, text);          // room.status is "live"
  else showReadOnly(editor, room ? "joining" : body);
});
```

`snapshot.room` is null while the session edits the record as it does without a
room. Otherwise its `status` says what to show:

| `room.status` | Show |
| --- | --- |
| `joining` | the record's `body`, read-only, until the room's text arrives |
| `live` | the editor bound to `roomText(snapshot)` |
| `moving` | the current text, read-only: the room is changing to another text, and `roomText` returns another object afterwards |

While the session is in a room:

- The body is written only through the room's text. `setBody` and
  `resolve({body})` throw `invalid_request` with reason `record_room`.
  `snapshot.body` is the record's saved body, not what the editor shows.
- The room saves by itself about 650 ms after typing stops, and at least every
  30 s while it continues. `state` is `unsaved` and `dirty` is true until the
  log holds everything the text shows, whoever typed it. `autosave` governs
  only this session's own draft: frontmatter, and a body the room handed back.
- `patchFrontmatter` works as before and is saved by `flush` or `autosave`.
  The write names the fields it changes, not the record's revision, because
  the revision moves with every save in the room. It conflicts only when one of
  those fields was changed by someone else.
- `flush` first has the room save, then writes the session's own draft. It
  resolves when the log holds what the text showed at that moment; a peer who
  keeps typing can delay it. A flush for text typed while another flush is
  running runs after that one, and answers `cancelled` if its own
  `timeoutMs` passes while it waits.
- `lease.release()` on the last lease sends one more save of unsaved text
  through the room and leaves it. Text typed in a room is already with the
  other people in it, who save it too, so release does not hold it back the
  way it holds back a draft made with `setBody`. Await `flush` first when the
  app needs to know the text is saved.
- `requireLive` applies to the session's own writes. A room's save names the
  revision it was made against, so it never restores a record deleted
  elsewhere.
- A room keeps its text while the log is out of reach, and saves it when the
  log returns, merged with what the other people typed meanwhile wherever
  they typed it. Leave the session in the room for that: a `flush` that runs
  out of time ends the room (below), and the text is then merged by lines.
  With `checkpoint`, while the log is out of reach, what this session typed
  in the room and the log lacks is the device draft, stored within 250 ms of
  typing and removed when the log is back or the room has saved it, so the
  text outlives the page. `checkpoint.stored` says the copy is kept. The log
  is out of reach while `client.ledger.getSnapshot().deferred` is true: the
  client has no replica, the replica has no log service, or the app's own
  path to the log is offline or failing (a browser's replica keeps its link
  and its `online` status when the network goes). While
  the log is in reach nothing of the room's typing is stored: the room saves
  at the next pause, and a second window of the device on the same record
  finds no draft to ask about. Text other people typed is not copied: they
  hold it. When another window of the device holds the stored draft, this
  window carries on in the room without a copy.

The session joins when it has nothing of its own to save and the replica
serves rooms (`room-v1`), and joins again by itself after each of the cases
below. It needs no code beyond rendering `snapshot.room`:

- **The replica serves no rooms, or refuses this one** (the hosted replica, a
  body over 1 MiB, more than 16 records with rooms on one replica or 16
  sessions in one room). The record is edited as it is without a room. The
  session asks again when the record changes, the lease is reopened or the
  client reconnects.
- **The session opened with a draft of its own** (a retained or recovered
  draft, a pending write). It joins once that is saved.
- **The room cannot save its text.** The room ends when the replica skipped
  entries it had not saved against, when a save is too large for one
  checkpoint, when the session may no longer write the record, when `flush`
  runs out of time (the log is unreachable), and when the last lease is
  released and its last save does not land. The text becomes the session's
  ordinary draft: `snapshot.room` is null, `snapshot.body` is the text, and
  `setBody` works. It is saved as an edit of the body it was typed against,
  merged by lines with what the record has become, so other people's saves are
  kept. A merge the replica refuses (both changed the same lines) puts the
  session in `conflict`, to be settled with `resolve` as any other. A draft
  left by a released lease is kept for the next `records.open`, as any unsaved
  draft is.
- **A flush runs out of time before the replica has answered for the room's
  last save.** `flush` returns `unavailable` with reason
  `room_checkpoint_unsettled` and the text stays the session's draft: until
  the replica answers, nothing says whether that save will land. Flush again.

Known limits, from the ADR: text typed while the log is unreachable is only in
memory after the first pending checkpoint until `flush` or release hands it
back; a merged hand-back can repeat text appended at the end of the note when
a peer saved the same text meanwhile; and draft checkpoints (below) do not
cover text typed in a room, only the session's own draft. So text taken back
while a save of it is on its way stays taken back only if the page lives until
that save settles: closed before, the note reopens with the saved text.

## A room without a session

Use `records.open` to edit a record. Join a room directly when the text lives
somewhere outside the app's control, such as an editor buffer that another
program saves to a file. The replica reads that file. If the room hands back
unsaved text, the buffer's owner still saves it through the file.

```ts
import { joinRoom } from "@mdbase-dev/sdk/room";

const room = await joinRoom(db, record.id);
function refreshBinding() {
  setEditorBinding(room.status === "live" && room.writer ? room.text : null);
}
refreshBinding();
room.listen({
  changed: refreshBinding,
  ended: () => setEditorBinding(null), // the file editor keeps its buffer
});
// When the editor leaves, detach its Yjs binding and keep the file save path.
setEditorBinding(null);
room.close();
```

Keep one handle per client and record. Another join for the same record waits
until the previous membership ends, including one held by a record session.
Close the handle before joining again or closing the client. Waiters join in
order, after the previous member's final checkpoint has been answered and its
leave sent. The handle rejoins when the connection returns.

Check `writer` before binding an editable view. During `joining`, show the
file text read-only. During `moving`, show the previous text read-only and
bind to the new Yjs text when it becomes live. Read the initial state from
the returned handle, then call `listen` at once. Until then the handle's
text does not follow incoming changes. A caller that never listens holds a
stale room. `listen` applies buffered frames and entries in order and calls
`ended` if the room has already ended. Call it once per handle. If you decide
to leave instead, you can call `close()` immediately.

For a writer, `saved` means the log holds what the room shows. Await
`flush()` when you need that confirmation. Both `close()` and an unsolicited
`ended(unsaved)` can hand back text. If the file does not already carry that
text to the log, the caller must write `unsaved.body` as an ordinary edit of
`unsaved.base`, accounting for any outstanding `unsaved.flight`. A record
session handles that for you.

## Recovering unsent edits on this device

Pass `checkpoint: {scope}` to `records.open` to keep a local draft in IndexedDB. Use a stable scope for the application and signed-in account or local workspace. The SDK also keys by the native account when available, collection and record UUID. A host with a shorter storage lifetime can pass a `RecordCheckpointStore` whose `replace` compares and writes atomically. Keep its lifetime consistent across opens.

The SDK checkpoints the first edit's base, draft body and staged field changes within 250 ms of typing. The base moves with the record when a draft of the body follows a change to the frontmatter (above), except in a room and for text a room handed back. The base body moves only when a save is acknowledged. Text typed while that save was under way stays the draft when the record reads the body the save wrote, also for a save that was kept on the device and confirmed later: the next save is of what was typed since, on the record as it is then. When the record reads another body and the receipt does not name the revision read, the session pauses for review. It also pauses when a field was edited since and the record is not the revision the receipt names, and a draft read back from the device always opens for review. Page hide and final lease release start a local flush. Await `session.keepDraft()` to wait for storage. Check `snapshot.checkpoint.stored` for the local copy and `snapshot.checkpoint.problem` for a storage failure. A save persists the submitted edits and original mutation ID before dispatch.

A stored draft is not offered for review when the record already has its text: the draft only added to the body it was typed on, it sets no field, and the record has each run of text it added, unbroken and next to the text it was typed after or before. Letters that only appear in order among other words do not count, so a short unsaved word is not dropped because someone else's sentence happens to contain it. This is what text typed in a room looks like when the others in the room saved it, or when the session's last save landed after the page had gone. The SDK removes that draft. If the record comes to have the text while a review is open, `reviewDraft("mine")` keeps the record: the draft's body would only take out what was written since. A room hands a leaving session only text that was typed in that session; the rest stays with the people who typed it.

When `checkpoint.needsReview` is true, display the recovered body and fields alongside the current record from `remote`. Pause the editor until `await session.reviewDraft("mine" | "theirs")` succeeds. If another window has changed or discarded the stored draft, the SDK pauses this editor with its own text in memory. Choosing `"theirs"` takes the current record and leaves the other window's copy alone. Choosing `"mine"` keeps this window's edits. They take the place of a draft the other window discarded. A draft the other window stored stays where it is: this window was never shown it, so its edits carry on without a stored copy (`checkpoint.stored` is false and `checkpoint.problem` says why) and are saved as usual. A choice of `"mine"` never replaces a draft the other window stored: when one appears where a draft had been discarded, the choice is asked for again or carries on without a stored copy. An unsettled capture keeps its original ID and text available for copying or receipt recovery. A pending receipt keeps the capture. On reload, confirmation of its original mutation settles it even when the receipt omits the record. If the confirmed current record has the recovered body, and that save carried every staged field change and the record reads them (by their plain form), the SDK clears the draft. Otherwise it keeps the draft for review against the current record. When the body was changed after that save, by an undo for one, the body the save wrote becomes the draft's base body, so that `"mine"` keeps the change. The same holds when a save settles into a review while the record is open. A new submission still requires genuine readback and ordinary revision checks.

If the first storage read fails, all leases of the session can still edit and save normally. The checkpoint reports the problem and `stored: false` throughout that session. It skips imports. Keep the app's old copy until a session reports the matching draft stored without a problem. A stored draft that cannot be read still rejects open, as does one whose outstanding save names no usable mutation. A storage failure after a successful read keeps the edits in memory and blocks submission until storage succeeds.

Since SDK 0.9.68, a Private collection opened through `createMdbase` keeps its drafts in a store of its own for the account, installation and collection. Earlier versions kept them in the browser's shared draft store, keyed by the app's scope and, when the connection reported one, its account. From that the SDK cannot reliably establish whose a draft there is. After an app moves from an earlier version, unsent edits it kept for a Private collection in that shared store, including changes to the body or fields, are not offered for review, and the SDK does not move them. Saved records are not affected. The SDK offers no way to recover the old copy. It may stay on the device for a while, but clearing site data, or a sign-out that erases the shared draft store, removes it. Drafts kept in a store the app passes as `checkpoint.store` are not affected.

For adoption, `checkpoint.importDraft` accepts an older app draft with its original base body, optional known revision, field changes and recovery reference. In `fields`, a key with `undefined` removes the field, as in `patchFrontmatter`; `null` sets it to null. Verify the SDK has the same draft before removing its old copy. Subsequent opens read the SDK checkpoint.
