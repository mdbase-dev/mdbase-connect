# ADR 0015: Live rooms

- Status: proposed (second draft; nothing here is implemented)
- Date: 2026-12-01

This was drafted as ADR 0014 and renumbered when the SDK draft checkpoint
decision took that number. The runtime contracts already cite this ADR for two
commitments: a room materializes through the ordinary write path
(`runtime/docs/contracts/log-entry.md` §9, `intent.md` §7), and selections use
positions relative to text (`replica-client-api.md` §11). This draft keeps both.

The first draft made one participant, the scribe, the only bridge between the
room and the log. This draft replaces that with a rule every participant
applies on its own: **the log defines the room**. The reasons are under
"Alternatives considered". The new design was run as a randomised simulation
before this was written (§11). Sections marked **Unproven** depend on behaviour
only the simulation has shown, or nothing has.

## Context

Two people with the same note open today each autosave a three-way body merge.
That converges, but each sees the other's text only after a save lands, and
overlapping edits reject with `conflict` / `body`. A live room lets them see each
other's keystrokes and makes overlapping edits merge.

What exists to build on:

- **Ephemeral streams** (`log-service-api.md` §8): sealed fan-out per record, at
  most once, FIFO per sender, no history. Purpose 2 is reserved for rooms.
- **Reliable membership.** Since presence, `joined` / `left` events are never
  dropped and a membership lasts exactly as long as its connection.
- **The presence plumbing**: stream calls ride the push socket in the browser and
  the log session in the daemon, the host tells the replica when that link is up,
  a replica alone in a stream sends nothing, refused joins are terminal for a
  link and busy ones back off.
- **Room checkpoints in the log format**: mutation field `room`
  (`{stream, state}`) on an ordinary body-changing `update`. The field exists in
  `mdbn-wire` and `mdbn-core`; no client request sets it yet.
- **Presence** carries cursors and selections, so a room needs no awareness
  channel of its own.

Constraints that shape the design:

- The log service is blind. It cannot merge, order or store room traffic.
- Stream delivery is at most once and unordered across senders. A member can
  vanish without the service noticing (the presence LAB run kept a cut-off
  browser listed for two minutes).
- Outside writers never stop: Obsidian saving a file, an MCP tool, the hosted
  replica, another app that is not in the room. Their changes arrive as ordinary
  log entries while the room is live.
- Row writes and Durable Object wake time are the costs that matter. Open tabs
  must not poll.
- Private and hosted collections get the same feature.

## Decision

1. **The CRDT lives in the SDK, not in the replica.** A room's text is a Yjs
   document held by each participating app session. The replica moves opaque
   room messages and log entries, seals and signs, and checks who may write.
   Profile name `markdown-body-yjs-v13`.
2. **Every editing session is a room.** An app that opens a record for editing
   joins the room stream. A room of one sends nothing on the stream and saves at
   the cadence autosave uses now. There is no separate non-live editing path.
3. **The log defines the room.** Each participant keeps the room's document as
   the log gives it (the *shadow*) beside the document people are typing in (the
   *live* document). Every body-changing log entry for the record is applied to
   the shadow by every participant, in log order, by the same rule (§4). The
   live document is the shadow plus what has been typed and not yet saved.
4. **A checkpoint carries the typed text as a Yjs update**, in the entry's
   `room` field, next to the body edit other writers read. Typed text therefore
   has one identity whether a participant received it over the stream, from the
   log, or both.
5. **A checkpoint is refused unless it was made against the record's current
   revision** (`if_revision`). A room never asks the writer for a three-way line
   merge of its own text. A refused checkpoint is retried after reading the
   newer entries.
6. **Anyone who may write may checkpoint.** One member normally does, to keep
   one log entry per pause. Nothing depends on there being only one.
7. **Room messages are signed** by the sending device and receivers check that
   device's role (`open-questions.md` Q21).

## 1. Layers

| Layer | Owns | Does not know |
|---|---|---|
| Log service | stream membership, fan-out, limits | records, text |
| Replica | stream ID, seal and signature, role check, roster, relay between local sessions and the stream, the record's body after each log entry | Yjs, text merging |
| SDK room module | the two Yjs documents, seeding, resync, imports, checkpoints | keys, policy |
| App | editor binding (CodeMirror 6 through `y-codemirror.next`), cursors through presence | everything above |

Why the SDK and not the replica. A replica-held CRDT would need a CRDT library
inside the portable crates, which bar hashed maps and entropy, and a second
synchronisation protocol between each app's editor buffer and the replica
across an asynchronous boundary. Yjs with the CodeMirror binding already solves
the editor side. Every app reaches rooms through the one SDK module, so there
is still one implementation of the profile.

The cost of that choice: a participant must be an SDK session. The Obsidian
plugin, the CLI, MCP and the hosted replica are outside writers, not
participants.

The service needs no change for rooms. The first draft's join ordinals are gone.

## 2. The two documents

- **Shadow.** A Yjs document whose text always equals the record's confirmed
  body at the log position the participant has reached. Only log entries change
  it. Two participants at the same log position hold the same shadow, item for
  item.
- **Live.** Everything in the shadow, plus Yjs updates typed locally or received
  over the stream. The editor is bound to it.

A room document starts from one log entry, its **anchor**. The seed is that
entry's body inserted under a client ID derived from the entry, so the seed is a
function of the anchor alone: two people who each start the room from the same
entry hold the same document without having spoken. The anchor is the
document's ID and every room message names it.

Client IDs: an import for a log entry uses a small ID derived from that entry's
position. Typing sessions use random IDs above that range.

## 3. Messages

Each a sealed and signed ephemeral envelope naming the anchor:

| Message | Sent by | Meaning |
|---|---|---|
| `update` | anyone who may write | a Yjs update, batched over 50 ms |
| `sync` | anyone | "here is my state vector; send what I lack" |
| `state` | answer to `sync` | the missing updates, and for a joiner the shadow and its log position |

There are no heartbeats. A participant sends `sync` when an update arrives whose
dependencies it lacks, when it rejoins, and when it joins.

## 4. Applying a log entry

For each body-changing entry of the record, in log order:

1. If the entry's `room` names this document's anchor, apply its Yjs update to
   the shadow. The text it saves keeps the identity it was typed with.
2. If the shadow's text now differs from the entry's confirmed body, apply the
   difference to the shadow as a diff, under the client ID derived from this
   entry. This is how an outside change enters the room.
3. Apply to the live document whatever the shadow gained.

Step 2 is deterministic: the same shadow, the same body and the same diff
routine give the same Yjs items for every participant. Applying an import that a
peer already relayed changes nothing. This is what removes the need for one
participant to import on everyone's behalf, and with it every failure the first
draft had to repair.

The diff routine is part of the profile. A participant running a different
profile version does not join the document.

## 5. Joining and seeding

- **Nobody there.** The joiner seeds from the head it has and that entry becomes
  the anchor.
- **Somebody there.** The joiner sends `sync`. Any member answers with its
  shadow, the log position that shadow is at, and its live state. The joiner
  applies later entries itself. Until an answer arrives the editor shows the
  confirmed body read-only.
- **Nobody answers.** Members that are listed but silent (§ Context) must not
  hold a joiner forever. After a few seconds without an answer it seeds from its
  head.
- **Two documents for one record.** This follows from the last two cases and
  from partitions. Every message names its anchor, so both sides notice. The
  document with the later anchor stays. A holder of the earlier one reads the
  log to its head, saves what its document holds that the log lacks (a
  checkpoint under its old anchor), drops the document and joins the other.
  Members of the surviving document see that checkpoint as an outside change.
- **Rejoining with a document.** A session that lost the stream keeps its
  documents and keeps applying log entries. When the stream returns it sends
  `sync`; same anchor, and Yjs merges both sides exactly.
- **Size.** A room refuses a body over 1 MiB. The app edits such a note without
  a room, as today.

## 6. Writing back

A checkpoint is an ordinary `update`:

- the body edit from the shadow's text to the live text (`body_edits` against
  `body_base`), `source = api`;
- `if_revision` set to the record's revision at the shadow's position;
- `room = {stream, state}`, where `state` is the anchor and the Yjs update that
  takes the shadow to the live document.

Rules:

1. **When.** After 650 ms without a change to the live document (today's
   autosave idle), at least every 30 s of continuous typing, and when the
   session closes.
2. **Who.** The member with the lowest device ID among those who may write.
   Any other writer checkpoints if the live text has differed from the confirmed
   body for five seconds. Two checkpoints at once are safe: the log takes one,
   the other is refused, and its author finds nothing left to save after reading
   the first.
3. **Refused.** The record changed first, in its body or its frontmatter. The
   author applies the newer entries (§4) and tries again. No line merge runs, so there is no body conflict to
   resolve: an outside change that overlaps typed text is merged by Yjs in the
   live document, where everyone can see the result.
4. **Never without `room`.** A participant must not write the record's body any
   other way while it holds a document. Text that reached the log without its
   Yjs identity would be imported as new text beside the typed copy.

So the write cost of a room is one log entry per pause in typing, however many
people are in it. Today each of them autosaves separately.

## 7. Authority

- Room messages carry `sig` over the envelope by the sending device. The
  ephemeral envelope kind gains `sig`; presence still omits it
  (`sealed-envelope.md` §9).
- A receiver drops a message whose signer's account may not write the record
  under its confirmed policy. A viewer can join, receive and show the room.
  Nothing it sends is applied.
- The check is on the envelope's signer, not on who originally typed each
  character. `state` messages relay other people's updates under the relayer's
  signature. A writer can already type anything, so this adds no authority.
- The writer checks a checkpoint like any other write. A room cannot put into
  the log anything its author could not have written alone.
- After a rekey the stream ID changes. Participants rejoin under the new ID
  with their documents, and the anchor tells them it is the same room.

## 8. Cost

| Event | Stream messages | Log entries | Storage writes at the service |
|---|---|---|---|
| Editing alone | 0 | 1 per pause, as now | as now |
| Opening a record | 1 join (beside the presence join) | 0 | 0 |
| Typing with N people | at most 20/s per person typing, each fanned out to N-1 | 1 per pause in total | 0 for messages |
| Someone joins | 1 `sync` and the state in 16 KiB chunks | 0 | 0 |
| Outside change | 0 (everyone reads the log) | 0 | 0 |
| Nobody typing | 0 | 0 | 0 |

A checkpoint is larger than today's autosave by its Yjs update, and that holds
for someone editing alone, because a peer that was cut off may still hold their
text. Measured with Yjs 13.6 (`0015-live-rooms/size.mjs`): 365 characters typed
in one run add 383 bytes; the same with a correction every 20 keys add 875
bytes. The update must be built from the Yjs updates made since the shadow's
position, not from the whole live document: Yjs encodes a document's entire
delete history into a full-state diff, which reached 8 KiB per checkpoint after
3,000 scattered deletions in one session.

Each participant holds two documents, so about twice the memory of the first
draft. After that long session a joiner's state transfer was three times the
body size.

Streams per connection stay at 32: 16 records with presence and 16 rooms.

## 9. Interfaces

Replica client API, behind feature `room-v1`, granted like `presence-v1`:

| Method | Purpose |
|---|---|
| `room_join {record}` → `{members}` | join the stream; local sessions share one membership |
| `room_send {record, bytes}` | seal, sign and send one room message |
| `room_leave {record}` | leave |
| notification `room.message {record, from, bytes}` | a verified message from a writer |
| notification `room.changed {record, members, link}` | roster or link changed |
| notification `room.entry {record, position, revision, ? body, ? room}` | one confirmed entry that changed the record |

`room.entry` is the new requirement. A session must receive every entry that
changes the record, in order, from the moment it opens the record: the revision
the entry left (a checkpoint's `if_revision` needs it even after a
frontmatter-only change) and, when the entry changed the body, the body it
produced. A replica that skipped entries (it caught up from a snapshot) says
so, and the session takes the shadow from a peer as a joiner does. Whether the
existing `changes` feed can carry this has not been checked.

`update` gains an optional `room` so the SDK's checkpoint can set the mutation
field.

SDK: `MdbaseRecordSession` (what the Editor already uses for autosave) gains a
room mode that replaces its autosave timer with §6. Yjs and the CodeMirror
binding ship as a separate entry point so apps that never edit bodies do not
load them. `MemoryReplica` relays room messages and delivers `room.entry`.

Contract changes this ADR implies, each to be made in `runtime/docs/contracts/`
before code:

- `intent.md` §7: `state` becomes opaque bytes defined by the profile, bounded
  like a body, instead of a digest. Remove the sentence that a second checkpoint
  of the same text merges as one change: it does only when the two are equal,
  and with `if_revision` the question does not arise.
- `sealed-envelope.md` §9: `sig` on the ephemeral kind for purpose 2.
- `replica-client-api.md`: a rooms section, `room.entry`, and `room` on `update`.

## 10. Known limits

- **A session that closes while it cannot reach the log.** Its unsaved text is
  a pending mutation that cannot be retried by anyone, so it goes without
  `if_revision` and is merged by lines when it lands. If a peer saved some of
  the same text meanwhile, the merge can refuse it or, for text appended at the
  end of the note, repeat it.
- **A session alone whose replica skipped entries.** It has no peer to take the
  shadow from and saves through the line merge, with the same risk.
- **Tail loss.** A dropped final `update` is noticed only when a later message
  from the same sender shows the gap. The text is not lost, because its author
  still holds it and any checkpoint by the author saves it, but peers do not see
  it until then. The service could mark a drop to the receiver, as it does
  membership, which would close the window.
- **A crashed tab** loses what it typed since its last delivered update or
  checkpoint, unless the app opted the record into the SDK's draft checkpoints
  (ADR 0014). Those keep the draft as text with the revision it was made
  against, and on reopen the person chooses. Keeping the draft is then an
  ordinary edit typed into the live document, so the room needs no storage of
  its own and no Yjs state is persisted.

## 11. Evidence

`0015-live-rooms/sim.mjs` models §2 to §6 with real Yjs documents: a lossy,
reordering stream; people joining, leaving, crashing, losing the stream and
returning; replicas at different log positions; outside writers going through a
port of the runtime's line merge (`merge_body`); several members checkpointing
at once; and two documents for one record. Each run ends by settling and
checking that every participant's text equals the log's body, that nothing typed
or written appears twice, and that nothing is missing unless someone deleted it
or every session that showed it crashed before it was saved.

| Run | Sessions | Failed |
|---|---|---|
| The design, 15% message loss, 4 members, 500 steps | 2,000 | 0 |
| The design, 40% loss, 6 members, 1,500 steps | 400 | 0 |
| Control: imports under random client IDs | 60 | 22 |
| Control: checkpoints merged by lines instead of refused | 1,500 | 4 |

Half of the typed lines in these runs go at the end of the note (70% in the
merged control), as most real typing does. The controls show the check can
fail. Without deterministic imports text multiplies at once. With merged
checkpoints a duplicate is rare in the model but happens, by the line merge's
append rule.

The simulation also changed the design once: a member that refused to
checkpoint while it held updates with missing dependencies never saved when the
peer that had those dependencies crashed. A checkpoint now goes ahead regardless.

**Unproven.** The simulation edits whole lines and words at line ends. It does
not cover the editor binding, cursors and undo across an import, a diff finer
than a line, signatures, role changes during a session, or `room.entry` in a
real replica. Run it from a scratch directory with `npm install yjs@13.6.27`
and `node run.mjs`.

## Alternatives considered

- **Save faster and let the log merge.** No rooms; everyone autosaves every
  second. Simple, but every keystroke burst from every participant is a log
  entry and a storage write, and overlapping edits still conflict.
- **One scribe as the only bridge (the first draft).** One participant writes
  checkpoints and imports outside changes for everyone, chosen by join order,
  with duplicate imports detected in the document and repaired by deletes.
  Dropped because:
  - It needs exactly one scribe. That needs the service to number joins and to
    notice a member that vanished silently, which it cannot do today.
  - Its repair rule (the import by the higher client ID loses) is wrong when two
    imports cover overlapping but different ranges of the log: deleting either
    one whole removes an outside change that only it carried.
  - It assumed a second write of text the room already has merges as one
    change. `merge_body` does that only when both sides are equal. When the room
    has moved on it refuses the write, or for text at the end of the note keeps
    both copies.
  - A body conflict on a checkpoint had no acceptable outcome without a new
    merge dry-run in the runtime.
- **Every participant imports, with typed text replaced at each checkpoint.**
  Deterministic imports, but the checkpoint carries only a state vector and
  every participant deletes the typed items it covers and imports the body
  text instead. No Yjs data in the log. Dropped: text typed while a checkpoint
  is in flight can land on the wrong side of the text it follows, and the
  editor's cursor and undo history see every pause as a rewrite.
- **Restart the room on every outside change.** Reseeding from the confirmed
  body is deterministic, but carrying unsaved room edits into the new document
  is the same exactly-once problem.
- **CRDT in the replica.** Covered in §1.
- **A server-side participant.** The hosted replica could be a permanent
  checkpointer for hosted collections. Private collections have nothing
  equivalent, and the feature must be the same for both.

## Open questions

1. **`room.entry`.** What the replica must retain to deliver each entry's body,
   and whether `changes` already can. This is the main runtime work.
2. **Typing during a join.** The draft makes the editor read-only until state
   arrives. If that proves noticeable, keystrokes made against the confirmed
   body can be applied to the document once it arrives, as an ordinary edit.
3. **Signatures.** Whether a service-attested sender is enough for the first
   release, with `sig` to follow. A viewer holds the stream key, so without
   `sig` a viewer colluding with the service could inject text that a writer's
   checkpoint then saves.
4. **Draft checkpoints in a room.** ADR 0014 advances a draft's base only on an
   acknowledged save by this session. In a room another member may save this
   session's text. The room module has to tell the draft checkpoint that the
   text is saved when the shadow comes to contain it, or a reload offers a
   draft that is already in the record.
5. **Message size.** State transfer is chunked at 16 KiB. Whether the 64 KiB
   profile limit is worth negotiating depends on measured join times.
6. **Obsidian as a participant** through the fence protocol
   (`replica-client-api.md` §14).
7. **Stale members.** A silently lost member no longer threatens the text. It
   still shows in presence and delays a joiner by the §5 timeout. The service
   could drop members whose socket has stopped answering pings, read when it
   handles a join or a send, at no cost while a stream is idle.

## Build order

1. **The room module in the SDK** on `MemoryReplica`, with the simulation's
   scenarios as its tests and a real CodeMirror binding. This is where cursors,
   undo and a finer diff get proven. No runtime changes.
2. **Contracts**: `intent.md` §7, the rooms section and `room.entry`, `sig`.
3. **Replica**: `room-v1`, `room.entry`, role check, relay between local
   sessions. Reuses the presence stream state machine (join, refusal, backoff,
   link loss, rekey).
4. **SDK**: room mode in `MdbaseRecordSession`, the CodeMirror entry point.
5. **Editor**: adopt room mode, show remote cursors from presence.
