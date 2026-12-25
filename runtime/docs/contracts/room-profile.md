# Contract: room profile `markdown-body-yjs-v13`

**Status:** implemented by the SDK room module (`packages/sdk/src/room`) and its
tests. The replica serves rooms (`replica-client-api.md` §15), but no app joins
one yet, so nothing produces or consumes these bytes outside tests.

A room lets the app sessions that have one record open see each other's typing
in its body (ADR 0015). This document is what those sessions must agree on. It
is a contract between SDK releases, not between replicas: a replica moves room
frames and checkpoint `data` as opaque bytes and never reads either.

Every participant must turn the same log entries into the same Yjs items, on
every engine and in every release. **Nothing in §2 to §5 may change under this
profile.** A change is a new profile with a new number (§1). The SDK module is
the reference implementation, and the fixed results in
`packages/sdk/test/room-profile.test.ts` are normative.

## 1. Identity

| | |
|---|---|
| Name | `markdown-body-yjs-v13` |
| Number | `1`, in key 0 of every frame (§6) and of checkpoint `data` (§5) |
| Document | a Yjs 13 document with one shared text, named `body` |
| Text | the record's body: the document after its frontmatter, as `record-view` key 5 gives it |

A participant drops a frame with another number. It reads a checkpoint whose
`data` has another number, or does not decode, as an entry without `data` (§4).
Two profiles on one record are therefore two rooms that see each other's saves
as outside changes. They never share a document.

Terms: the **log position** of an entry is its `seq`. A record's **confirmed
body** at a position is its body after the last entry at or before that position
that changed the record. A **writer** is a participant who may write the record;
a **viewer** may only read it.

## 2. The two documents

Each participant holds two Yjs documents for the room.

- **Shadow.** Its text always equals the record's confirmed body at the position
  the participant has reached. Only log entries change it, by §4. Two
  participants at the same position hold the same shadow, item for item.
- **Live.** Everything in the shadow, plus the Yjs updates typed locally or
  received from peers. The editor is bound to it.

A room document starts from one log entry, its **anchor**: the shadow is seeded
by inserting that entry's confirmed body at offset 0 as the import for that
entry (§3). The seed is a function of the anchor alone, so two participants who
each start from the same entry hold the same document without having spoken.
The anchor is the document's identity and every message names it.

## 3. Client IDs

| Who makes the items | Client ID |
|---|---|
| The import for the entry at log position *p* (the seed included) | *p* + 1 |
| A typing session | random, at least 2^32 and below 2^52 + 2^32 |
| The shadow, outside an import | 2^40; it makes no items |

Positions at or above 2^32 − 1 cannot be imported. A room does not start there.

## 4. Applying a log entry

For each entry that changes the record's body, in log order, with `body` the
confirmed body after it:

1. If the entry is a room checkpoint whose `data` (§5) names this document's
   anchor, apply its Yjs update to the shadow. An update that Yjs rejects is
   skipped.
2. If the shadow's text now differs from `body`, compute `diff(text, body)`
   (§4.1) and apply the edits to the shadow under client ID *p* + 1, in one
   transaction, from the last edit to the first: delete the range, then insert
   the replacement at its start.
3. Apply to the live document what the shadow has that it lacks.

An entry that changes the record without changing its body moves the
participant's position and changes neither document.

### 4.1 The diff

`diff(a, b)` returns the edits `{start, end, insert}` that turn `a` into `b`,
ascending and not overlapping, with offsets in UTF-16 code units of `a`.

1. **Lines.** Split both texts into lines, each ending with its `\n` (the last
   may lack one). Skip the lines both start with and the lines both end with,
   then match the rest with Myers' O(ND) algorithm, which stops after 1,000
   differences and then reports the whole remainder as one changed run.
2. **Words.** For each run of changed lines, join the old lines and the new
   lines, split both into tokens, and match the tokens the same way. A token is
   the longest run of word characters, one `\n`, the longest run of spaces and
   tabs, or any other single code point.
3. **Edited or replaced.** If the tokens kept from the old run hold more than
   half as many code units as the longer of the two runs, the run was edited:
   its edits are the token replacements. Otherwise it is other text in the same
   place: one edit replaces the old lines with the new ones. A run with no old
   lines or no new lines is always one edit.

Word characters are fixed code point ranges, so that no engine's Unicode tables
decide where a word ends:

```text
0-9  A-Z  a-z  _
U+00C0–U+0DFF    U+10A0–U+177F    U+1800–U+1FFF    U+2070–U+2E7F
U+A000–U+F8FF    U+FB00–U+FEFF    U+FFF0–U+FFFF
U+10000–U+1FFFF  U+40000–U+10FFFF
```

What the ranges leave out is each a token of its own: ASCII and Latin-1
punctuation, general punctuation (U+2000–U+206F), and the scripts written
without spaces between words (Thai, Lao, Tibetan, Myanmar, Khmer, kana, CJK).

In Myers' search, round *d* visits diagonals *k* = −*d*, −*d* + 2, … *d*. A
diagonal continues from *k* + 1 (an insertion) when *k* = −*d*, or when *k* ≠ *d*
and the furthest point on *k* − 1 is behind the one on *k* + 1. Otherwise it
continues from *k* − 1 (a deletion). The path is read back by the same rule.

Rule 3 exists because a replaced line must not be built from pieces of the old
one: a participant who deleted the old line and has not saved yet would take
those pieces out of the new line.

## 5. Checkpoint data

A checkpoint is an ordinary `update` of the record's body (`intent.md` §7). Its
`room` field carries:

```text
room-data = {
  0: 1,          ; profile number
  1: uint,       ; anchor
  2: bstr,       ; a Yjs v1 update that takes the author's shadow to its live document
}
```

in `mdb-cbor/1`. The update holds the items the live document has beyond the
shadow and the deletions made since the shadow's position. It must not list
the document's whole delete history.

## 6. Messages

A message is one of:

```text
room-message = room-update / room-sync / room-state
room-update = { 0: 1, 2: uint, 5: bstr }                  ; anchor, Yjs update
room-sync   = { 0: 2, 1: uint, 3: uint }                  ; nonce, the sender's log position: "I have no document"
            / { 0: 2, 1: uint, 2: uint, 4: bstr }         ; nonce, anchor, state vector: "send what I lack"
room-state  = { 0: 3, 1: uint, 2: uint, 5: bstr,          ; nonce answered, anchor, Yjs update
                ? 4: bstr,                                ; state vector: "send what I lack"
                ? 6: { 0: uint, 1: bstr } }               ; for a sender without a document: shadow position, shadow as a Yjs update
```

and travels as one or more frames:

```text
room-frame = {
  0: 1,          ; profile number
  1: uint,       ; sender: random per session, tells apart two sessions of one device
  2: uint,       ; message: counts up per sender
  3: uint,       ; index of this frame in the message
  4: uint,       ; frames in the message, 1 to 1024
  5: bstr,       ; this part of the encoded message, at most 12 KiB
}
```

A frame is at most 12 KiB of message, so that the sealed envelope fits a stream
message of 16 KiB (`log-service-api.md` §8). A session sends at most one frame
per 50 ms. Delivery is at most once and in order per sender, so a frame that is
not the next one of its message discards that message.

Updates typed within one 50 ms interval are merged into one `update` message. A
session whose replica reaches no other member sends nothing.

## 7. Taking part

Rules a participant follows. `writer` in a rule means the replica reported the
sender as one (`replica-client-api.md` §15).

**Whose messages count.** `update` and `state` are applied only from writers. A
`sync` is answered whoever sent it.

**Joining.** A session without a document:

1. If no writer is reachable, it seeds from its replica's confirmed head, which
   becomes the anchor.
2. Otherwise it sends the joining `sync` with its position, up to three times,
   one second apart. A writer with a document whose shadow is at or past that
   position answers with `state` carrying the shadow, its position, and the
   update that takes the shadow to its live document.
3. The joiner drops an answer whose shadow is behind its own position, or is at
   it with a text that is not the confirmed body. It applies later entries
   itself (§4).
4. After three unanswered asks it seeds as in 1, then sends a `sync` naming its
   document, so that members who were there after all learn of it.

**One answer.** A message reaches every member, so writers answer a `sync` in
turn: a writer waits 250 ms for each writer with a lower member ID, and does
not answer once it has seen a `state` for that nonce. While frames of an
unfinished message from a writer are arriving, a participant restarts its
waits, both for an answer and to give one.

**Repair.** A participant sends `sync` with its anchor and state vector when an
`update` arrives whose dependencies it lacks, when its replica's link to the
service returns, and after step 4 above; at most once a second. The answer
carries what the asker lacks and the answerer's state vector, and the asker
sends back, as a `state`, what the answerer lacks.

**Updates are kept as received.** What a participant holds that its shadow
lacks is recorded from the bytes of each update it typed or received, not from
Yjs change events: an update whose dependencies are missing waits inside the
document and can complete during a later change of any origin.

**Two documents.** When a writer's message names another anchor:

- A viewer drops its document and joins again. Writers ignore a viewer's anchor.
- A writer with the earlier anchor makes its editor read-only, applies the log
  to its replica's head, saves what its document holds that the log lacks (§8)
  under its own anchor, drops the document and joins again.
- A writer with the later anchor stays, and says so with a `sync`, at most once
  a second.

**A viewer's stale text.** A viewer cannot save. If it has shown text that the
log lacks for 30 s plus 5 s for each writer and 5 s more, the writer who typed
it is gone: the viewer drops its document and joins again.

**The replica skipped entries.** When the replica reports the record with
`reset` (`replica-client-api.md` §15), the shadow cannot follow: the entries
between are gone. The participant drops its document and joins again from the
head it was given. A writer that typed some of the text its document showed
and the log lacks first takes that text, with the confirmed body it was typed
against, and writes it as an ordinary body edit, which the writer merges by
lines. A participant that typed none of it takes nothing: the participants who
typed it hold it. That text has lost its Yjs identity. A peer that still holds
the same typed text unsaved will save it a second time; see §10.

**Leaving.** A writer saves before it leaves (§8). Text it cannot save, because
the log is out of reach or the session is ending, goes the same way as after a
reset.

**Size.** A room is not started for a body over 1 MiB of UTF-8.

## 8. Writing back

A writer saves with a checkpoint: an `update` whose body edit takes the
shadow's text to the live text, with `if_revision` set to the record's revision
at the shadow's position and `data` as in §5. The writer refuses it unless the
record is still at that revision (`intent.md` §7).

1. **When.** 650 ms after the last change to the live document, and at least
   every 30 s while changes continue. A writer adds 5 s to both for each writer
   with a lower member ID, so that one member normally saves for all. When a
   writer leaves the room, the writer with the lowest member ID left saves at
   once: the one that left may have typed the text and will not save it.
2. **One at a time.** A writer has at most one checkpoint outstanding. After it
   is confirmed or refused, the record has an entry the writer has not applied,
   and it waits for that entry before it saves again.
3. **Refused.** The writer applies the newer entries and, if its live text
   still differs from its shadow, saves again. Nothing is merged by lines.
4. **Never without `data`.** While it holds a document, a participant does not
   write the record's body any other way. Text that reached the log without its
   Yjs identity is imported beside the typed copy.

## 9. Limits

| Limit | Value |
|---|---|
| Body | 1 MiB UTF-8 |
| Frame payload | 12 KiB |
| Frames per message | 1,024 |
| Frames per session | one per 50 ms |
| Unfinished messages kept by a receiver | 64 |
| Differences before the diff replaces a whole range | 1,000 |

## 10. Known limits

Text written back as an ordinary edit (§7, after a reset or on leaving unsaved)
is merged by lines against whatever the log has by then.

- A participant does not write the edit when the record already has all of
  the text: the text only added to the body it was typed on, and the record
  has each run it added, unbroken, with the 16 characters it was typed after
  or the 16 it was typed before next to it. If a checkpoint by this participant or
  a peer saved only some of the same text meanwhile, or the text also removed
  something, the line merge can refuse the edit, or, for text added at the end
  of the note, keep both copies.
- A reset after the log lost its tail reaches participants who are editing
  together at that moment. Each still holds the others' unsaved typing, so the
  text typed in the last seconds before the loss can be saved twice.

A reset after a long absence does not have the second problem: by then every
peer has saved or left.

