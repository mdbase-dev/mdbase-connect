# ADR 0015: Live rooms

- Status: proposed (second draft). Step 1 of the build order exists: the SDK
  room module, tested against an in-memory log and stream. No replica serves
  rooms and the module is not built into the package.
- Date: 2026-12-01, revised 2026-12-02 after building the module

This was drafted as ADR 0014 and renumbered when the SDK draft checkpoint
decision took that number. The runtime contracts already cite this ADR for two
commitments: a room materializes through the ordinary write path
(`runtime/docs/contracts/log-entry.md` §9, `intent.md` §7), and selections use
positions relative to text (`replica-client-api.md` §11). This draft keeps both.

The first draft made one participant, the scribe, the only bridge between the
room and the log. This draft replaces that with a rule every participant
applies on its own: **the log defines the room**. The reasons are under
"Alternatives considered". The design was run as a randomised simulation
before this was written, and the simulation now runs the SDK module itself
(§11). Building the module changed the design in several places; those are
marked **Found in the build**. Sections marked **Unproven** depend on behaviour
nothing has shown yet.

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

Client IDs: an import for the entry at log position *p* uses client ID *p* + 1,
which is below 2^32. A typing session uses a random ID between 2^32 and
2^52 + 2^32. The shadow makes no item except during an import.

## 3. Messages

Each is CBOR in a sealed and signed ephemeral envelope:

| Message | Fields | Sent by | Meaning |
|---|---|---|---|
| `update` | anchor, update | a writer | Yjs updates typed in the last 50 ms |
| `sync` (joining) | nonce, log position | anyone | "I have no document, and my replica is at this position" |
| `sync` | nonce, anchor, state vector | anyone | "this is my document; send what I lack" |
| `state` | nonce answered, anchor, update, ? state vector, ? shadow and its position | a writer | the missing updates, and for a joiner the shadow |

There are no heartbeats. A participant sends `sync` when it joins, when an
update arrives whose dependencies it lacks, when its link to the service
returns, and when it has just started a document others may not know of (§5).

**Found in the build:**

- **Frames.** A message is cut into frames of at most 12 KiB so that each
  sealed frame fits the stream's 16 KiB limit, and a session sends one frame
  per 50 ms, which keeps it under the service's per-session rate. A message
  with a lost frame is lost whole.
- **One answer.** The stream delivers every message to everyone, so every
  writer holding the document could answer a `sync`. Writers answer in order
  of device ID, 250 ms apart, and a writer that sees a `state` for the same
  nonce does not answer. A joiner asks again after one second without an
  answer. While frames of a long message are still arriving, neither clock
  runs: an 18 KiB note after a long session is five frames, and a 1 MiB note
  is several seconds of them.
- **Both ways.** The answer to a `sync` on the same document carries the
  answerer's state vector, and the asker sends back what the answerer lacks.
- **Updates are kept as received.** An update whose dependencies are missing
  waits inside the Yjs document and can complete during any later change,
  including one that comes from the log. A participant that recorded "what I
  hold that the log lacks" from Yjs change events missed such updates and
  saved text twice. The bytes of each update received are what is recorded.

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

**Found in the build.** The simulation's diff trimmed the common prefix and
suffix of a changed range by characters. That let a replaced line reuse
characters of the line it replaced, and when someone in the room had deleted
the old line and not yet saved, the deletion took those characters out of the
new line. The profile's diff is now:

1. Match whole lines (Myers). Past 1,000 differing lines the whole range is
   replaced.
2. For each run of changed lines, match words. If more than half of the run's
   text is kept, it is a line that was edited: replace only the words that
   changed, so text typed elsewhere in that line stays where it was.
3. Otherwise it is other text in the same place: replace the lines whole.

A checked task (`- [ ]` to `- [x]`) is a one-character import. A rewritten
line never shares items with the line it replaced.

## 5. Joining and seeding

- **Nobody there.** The joiner seeds from the head it has and that entry becomes
  the anchor.
- **Somebody there.** The joiner sends `sync` with the log position its replica
  is at. A writer whose shadow is at or past that position answers with the
  shadow, its position, and the update that takes the shadow to its live
  document. The joiner applies later entries itself. It cannot apply earlier
  ones, so a holder that is behind the joiner stays silent, and the joiner
  drops an answer whose shadow is behind it or whose text at the same position
  is not the confirmed body. Until an answer arrives the editor shows the
  confirmed body read-only.
- **Nobody answers.** Members that are listed but silent (§ Context) must not
  hold a joiner forever. After three asks, one second apart, it seeds from its
  head. It then sends a `sync` naming the new document, so that members who
  were there after all learn the record has two.
- **Two documents for one record.** This follows from the last two cases and
  from partitions. Every message names its anchor, so both sides notice. The
  document with the later anchor stays. A holder of the earlier one reads the
  log to its head, saves what its document holds that the log lacks (a
  checkpoint under its old anchor), drops the document and joins the other.
  Members of the surviving document see that checkpoint as an outside change.
- **Rejoining with a document.** A session that lost the stream keeps its
  documents and keeps applying log entries. When the stream returns it sends
  `sync`; same anchor, and Yjs merges both sides exactly.
- **Viewers.** A viewer joins the same way and takes whichever document the
  writers hold. Writers ignore the anchor a viewer names. A viewer cannot save,
  so text it shows that no writer saves came from a writer that has gone:
  after the longest time a writer could take to save it (30 s, and 5 s for each
  writer), the viewer drops its document and joins again.
- **Size.** A room refuses a body over 1 MiB. The app edits such a note without
  a room, as today.

## 6. Writing back

A checkpoint is an ordinary `update`:

- the body edit from the shadow's text to the live text (`body_edits` against
  `body_base`), `source = api`;
- `if_revision` set to the record's revision at the shadow's position;
- `room = {stream, state}`, where `state` is the anchor and the Yjs update that
  takes the shadow to the live document (§8 for how it is built).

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
5. **One at a time.** Confirmed or refused, a settled checkpoint means the
   record has an entry its author has not read. The author waits for that entry
   before it checkpoints again. Refused mutations never enter the log, so a
   refusal costs nothing there.

So the write cost of a room is one log entry per pause in typing, however many
people are in it. Today each of them autosaves separately.

## 7. Authority

- Room messages carry `sig` over the envelope by the sending device. The
  ephemeral envelope kind gains `sig`; presence still omits it
  (`sealed-envelope.md` §9).
- A viewer can join, receive and show the room. Of what a viewer sends, only a
  `sync` is honoured: a writer answers it. Its `update` and `state` messages
  are dropped. The replica therefore hands the room module every verified
  message with whether its signer may write the record under the confirmed
  policy, and the module applies the rule.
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
| Someone joins | 1 `sync` and the state in 12 KiB frames, from one member | 0 | 0 |
| Outside change | 0 (everyone reads the log) | 0 | 0 |
| Nobody typing | 0 | 0 | 0 |

A checkpoint is larger than today's autosave by its Yjs update, and that holds
for someone editing alone, because a peer that was cut off may still hold their
text. Measured on the module with Yjs 13.6.33, on a 20 KiB note:

| Typed since the last save | `state` |
|---|---|
| 365 characters in one run | 391 bytes |
| 365 characters with a correction every 20 keys | 996 bytes |
| 14 characters, after 3,000 scattered deletions earlier in the session | 39 bytes |
| 365 characters in one run, after the same | 408 bytes |
| 3,000 scattered deletions in one save | 8,971 bytes |

**Found in the build.** Neither update Yjs offers gives those sizes. The
updates made since the shadow's position carry one item per keystroke: 5,360
bytes for the first row. The difference between the two documents packs a run
of typing into one item, and lists every deletion the document has ever seen:
8 KiB on every checkpoint after the long session. The module takes the items
from the difference and the deletions from the updates made since, which a v1
Yjs update allows because it is its items followed by its deletions.

Each participant holds two documents, so about twice the memory of the first
draft. After that long session a joiner's state transfer was 60 KiB in five
frames for an 18 KiB body.

Streams per connection stay at 32: 16 records with presence and 16 rooms.

## 9. Interfaces

Replica client API, behind feature `room-v1`, granted like `presence-v1`:

| Method | Purpose |
|---|---|
| `room_join {record}` → `{members, head}` | join the stream; local sessions share one membership. `head` is the record's confirmed position, revision and body, and `room.entry` continues from it |
| `room_send {record, bytes}` | seal, sign and send one room frame |
| `room_leave {record}` | leave |
| notification `room.message {record, from, writer, bytes}` | a verified frame, and whether its signer may write the record |
| notification `room.changed {record, members, link}` | roster or link changed; each member with whether it may write |
| notification `room.entry {record, position, revision, ? body, ? room}` | one confirmed entry that changed the record |

`room.entry` is the new requirement. A session must receive every entry that
changes the record, in order, from the moment it opens the record: the revision
the entry left (a checkpoint's `if_revision` needs it even after a
frontmatter-only change) and, when the entry changed the body, the body it
produced. A replica that skipped entries (it caught up from a snapshot) says
so, and the session takes the shadow from a peer as a joiner does. Whether the
existing `changes` feed can carry this has not been checked.

`update` gains an optional `room` so the SDK's checkpoint can set the mutation
field. A checkpoint's caller must learn `refused` apart from other failures,
and learns it only when the writer has decided.

SDK: the room module (`runtime/packages/sdk/src/room`) is a `Room` per open
record. It is given the table above as a port (`send`, `checkpoint`) and three
inputs (`entry`, `receive`, `roster`), and gives the app a Yjs text to bind, a
status (`joining`, `live`, `moving`, `closed`) and `flush`. It knows nothing of
keys, policy or the replica client, so the same module runs against
`MemoryReplica` and a real replica once each serves the methods.
`MdbaseRecordSession` (what the Editor already uses for autosave) gains a room
mode that replaces its autosave timer with §6. Yjs and the CodeMirror binding
ship as a separate entry point so apps that never edit bodies do not load
them.

Contract changes this ADR implies, each to be made in `runtime/docs/contracts/`
before code:

- `intent.md` §7: `state` becomes opaque bytes defined by the profile, bounded
  like a body, instead of a digest. Remove the sentence that a second checkpoint
  of the same text merges as one change: it does only when the two are equal,
  and with `if_revision` the question does not arise. Remove the sentence that
  Yjs never appears in the log.
- `intent.md` §5 says replicas and SDKs must not fill in `if_revision` on a
  caller's behalf. A room checkpoint always carries it and no app asked for
  it. The rule needs to say that a room checkpoint is the room's own write,
  not a caller's.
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
- **Editing without the log.** A room holds one checkpoint at a time (§6 rule
  5), and a checkpoint settles only when the writer has decided. A session that
  cannot reach the log therefore has one pending checkpoint, and everything
  typed after it is only in memory until the link returns. Today's autosave
  queues every save as a pending mutation that survives a reload. See open
  question 8.
- **Closing.** The module's `close` drops what is not saved, and `flush`
  resolves when the log has it. The write without `if_revision` described in
  the first item is the record session's to make and is not built.
- **A crashed tab** loses what it typed since its last delivered update or
  checkpoint, unless the app opted the record into the SDK's draft checkpoints
  (ADR 0014). Those keep the draft as text with the revision it was made
  against, and on reopen the person chooses. Keeping the draft is then an
  ordinary edit typed into the live document, so the room needs no storage of
  its own and no Yjs state is persisted.

## 11. Evidence

The module is tested in `runtime/packages/sdk/test`:

- `room-profile.test.ts`: the diff, and that the same entries build the same
  items whoever applies them.
- `room.test.ts`: each rule of §3, §5 and §6 on its own, against an in-memory
  log and a lossy stream.
- `room-codemirror.test.ts`: a CodeMirror 6 editor bound to the room with
  `y-codemirror.next`, in jsdom.
- `room-simulation.test.ts`: the randomised simulation, now driving the
  module itself. It replaces the model this ADR was first written against.

The simulation runs sessions of the real `Room` over a lossy, reordering
stream: people joining, leaving, crashing, losing the stream and returning;
viewers; replicas at different log positions; outside writers going through a
port of the runtime's line merge (`merge_body`); several members checkpointing
at once; and two documents for one record. Each run ends by settling and
checking that every participant's text equals the log's body, that nothing
typed or written appears twice, that nothing is missing unless someone deleted
it or every writer that showed it crashed before it was saved, and that
everyone ends in one document.

| Run | Sessions | Failed |
|---|---|---|
| The module, 15% message loss, 4 members, 500 steps | 6,000 | 0 |
| The module, 40% loss, 6 members, 1,500 steps | 600 | 0 |
| Control: checkpoints merged by lines instead of refused | 1,500 | 9 |

Half of the typed lines in these runs go at the end of the note (70% in the
merged control), as most real typing does. The control shows the check can
fail: with merged checkpoints a duplicate is rare but happens, by the line
merge's append rule. The earlier model also ran a control with imports under
random client IDs, where text multiplied at once (22 of 60 sessions).

`ROOM_SIMULATIONS`, `ROOM_SIMULATION_SEED` and `ROOM_SIMULATION` (JSON:
`steps`, `loss`, `members`, `append`, `merge`) set the number of sessions, the
first seed and the options. The suite's default is 40 sessions.

What the editor tests show, which the simulation cannot:

- The cursor stays on the text it was in when a peer types above it and when
  an outside change arrives from the log.
- Undo takes back only what this person typed. A peer's typing and an outside
  change are not in its history, and typing whose checkpoint has already come
  back from the log can still be undone, because §4 step 1 keeps its identity.
- When the room takes another document (§5), the editor is read-only until it
  has it, then shows it with an empty undo history.

**Found in the build**, beyond what the sections above mark: a member that
refused to checkpoint while it held updates with missing dependencies never
saved when the peer that had those dependencies crashed, so a checkpoint goes
ahead regardless (found by the first model); and two documents can sit side by
side unnoticed while nobody types, which is why a joiner that seeds after
unanswered asks announces its document (§5).

**Unproven.** Real browsers (input methods, composition, mobile keyboards) and
editor performance on a large note; signatures; role changes during a
session; `room.entry` and a checkpoint's `refused` in a real replica; a real
stream's timing against the constants in §3 and §6.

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
5. **Message size.** State transfer is framed at 12 KiB and paced at one frame
   per 50 ms, so a 1 MiB note takes several seconds to join. Whether the
   64 KiB profile limit is worth negotiating depends on measured join times.
6. **Obsidian as a participant** through the fence protocol
   (`replica-client-api.md` §14).
7. **Stale members.** A silently lost member no longer threatens the text. It
   still shows in presence and delays a joiner by the §5 timeout. The service
   could drop members whose socket has stopped answering pings, read when it
   handles a join or a send, at no cost while a stream is idle.
8. **Checkpoints while the log is unreachable.** A second checkpoint could be
   queued behind a pending one: its `state` would again be everything since
   the shadow, and its `if_revision` the revision the pending one will leave.
   If the first is refused the second is too, and if both land the repeated
   items change nothing. That needs the replica to report the optimistic
   revision and to accept a compare against it at submit. Not designed
   further and not built.

## Build order

1. **The room module in the SDK**, with the simulation's scenarios as its
   tests and a real CodeMirror binding. **Done** (§11). It runs against an
   in-memory log and stream behind the module's port, not `MemoryReplica`:
   the room methods have no contract yet, and step 2 writes it. The module is
   left out of the package build until a replica serves rooms.
2. **Contracts**: `intent.md` §5 and §7, the rooms section and `room.entry`,
   `sig`.
3. **Replica**: `room-v1`, `room.entry`, role check, relay between local
   sessions. Reuses the presence stream state machine (join, refusal, backoff,
   link loss, rekey).
4. **SDK**: room mode in `MdbaseRecordSession`, `MemoryReplica` serving the
   room methods, the CodeMirror entry point.
5. **Editor**: adopt room mode, show remote cursors from presence.
