# ADR 0014: Live rooms

- Status: proposed (first draft; nothing here is implemented)
- Date: 2026-11-30

The runtime contracts already cite this ADR for two commitments: a room
materializes through the ordinary write path (`runtime/docs/contracts/log-entry.md`
§9, `intent.md` §7), and selections use positions relative to text
(`replica-client-api.md` §11). This draft keeps both and fills in the rest.
Sections marked **Unproven** depend on behaviour nobody has run yet.

## Context

Two people with the same note open today each autosave a three-way body merge.
That converges, but each sees the other's text only after a save lands, and
overlapping edits reject with `conflict` / `body`. A live room lets them see each
other's keystrokes and makes overlapping edits merge.

What exists to build on:

- **Ephemeral streams** (`log-service-api.md` §8): sealed fan-out per record, at
  most once, FIFO per sender, no history. Purpose 2 is reserved for rooms.
- **Reliable membership.** Since presence, `joined` / `left` events are never
  dropped, a membership lasts exactly as long as its connection, and it survives
  the service's hibernation without storage writes.
- **The presence plumbing**: stream calls ride the push socket in the browser and
  the log session in the daemon, the host tells the replica when that link is up
  (`set_stream_link`), a replica alone in a stream sends nothing, refused joins
  are terminal for a link and busy ones back off.
- **Room checkpoints in the log format**: mutation field `room`
  (`{stream, state}`) on an ordinary body-edit `update`. The field exists in
  `mdbn-wire` and `mdbn-core`; no client request sets it yet.
- **Presence** carries cursors and selections, so a room needs no awareness
  channel of its own.

Constraints that shape the design:

- The log service is blind. It cannot merge, order or store room traffic.
- Stream delivery is at most once and unordered across senders.
- Outside writers never stop: Obsidian saving a file, an MCP tool, the hosted
  replica, another app that is not in the room. Their changes arrive as ordinary
  log entries while the room is live.
- Row writes and Durable Object wake time are the costs that matter. Open tabs
  must not poll.
- Private and hosted collections get the same feature.

## Decision

1. **The CRDT lives in the SDK, not in the replica.** A room's text is a Yjs
   document held by each participating app session. The replica moves opaque
   room messages, seals and signs them, checks who may write, and runs the
   membership. Profile name `markdown-body-yjs-v13`; it never appears in the log.
2. **Every editing session is a room.** An app that opens a record for editing
   joins the room stream. A room of one sends nothing on the stream and
   checkpoints at the cadence autosave uses now. There is no separate non-live
   editing path to keep in step.
3. **One participant, the scribe, writes the room to the log and brings outside
   changes into the room.** The scribe is the longest-joined member that may
   write the record. Everyone else only exchanges room messages.
4. **A checkpoint is the only bridge in either direction.** The scribe submits
   `body_edits` against the last body it reconciled. The writer's three-way merge
   folds in whatever changed outside. When the entry confirms, the scribe applies
   the difference between what it submitted and what was confirmed to the room.
5. **Imports are recorded in the document**, so a rare double import is detected
   and repaired by deletes that any participant can issue.
6. **Room messages are signed** by the sending device and receivers check that
   device's role (`open-questions.md` Q21).

## 1. Layers

| Layer | Owns | Does not know |
|---|---|---|
| Log service | stream membership, join order, fan-out, limits | records, text, who the scribe is |
| Replica | stream ID, seal and signature, role check, roster, scribe election, relay between local sessions and the stream | Yjs, text |
| SDK room module | Yjs document, seeding, resync, checkpoint, import | keys, policy |
| App | editor binding (CodeMirror 6 through `y-codemirror.next`), cursors through presence | everything above |

Why the SDK and not the replica. A replica-held CRDT would need a CRDT library
inside the portable crates, which bar hashed maps and entropy (whether `yrs`
can be built within those rules has not been checked), and a second
synchronisation protocol between each app's editor buffer and the
replica across an asynchronous boundary. Yjs with the CodeMirror binding already
solves the editor side. Every app reaches rooms through the one SDK module, so
there is still one implementation of the profile.

The cost of that choice: a participant must be an SDK session. The Obsidian
plugin, the CLI, MCP and the hosted replica are outside writers, not
participants. The fence protocol (`replica-client-api.md` §14) is the existing
precedent for pushing replica-planned edits into an editor buffer and could
later make Obsidian a participant; that is out of scope here.

## 2. Membership and the scribe

The service numbers each join to a stream with an ordinal that only grows. The
join result lists `(ordinal, device)` for current members and events carry both.
The ordinal is kept in the connection's attachment beside its stream list, so it
survives hibernation without a storage write. This is the one service change
rooms need; presence ignores the new field.

A device's replica holds one membership per room however many app sessions on
that device have the record open. It numbers its local sessions the same way and
relays room messages between them, as presence does. A participant is therefore
`(ordinal, local ordinal)`.

**The scribe is the lowest participant whose device's account may write the
record**, judged by each replica from its own confirmed policy. The replica
computes this and tells each session (`room.changed {participants, scribe}`);
the SDK does not elect.

Uniqueness comes from the service, which serialises joins and departures:

- A member becomes scribe only after it has processed `left` for every older
  writer, and the service emits `left` only once that membership is gone.
- A former scribe that has not noticed its dead socket cannot reach the room:
  the service refuses sends from a non-member. It can still land a checkpoint
  over HTTPS. The new scribe treats that entry like any other outside change
  (§6).
- Replicas at different log positions can disagree for a moment about who may
  write. §7 covers what that can cause and how it is repaired.
- A host may deliver a call's answer after pushes that followed it. Live
  testing of presence found this: a replica that ignored membership events
  until its join was answered sometimes never met its peer. The room roster
  must be built the way presence now builds its own, from the join's answer
  plus every event heard since asking.

## 3. Room state and messages

The Yjs document holds:

- `body`: a `Y.Text` with the record's Markdown body. Frontmatter is not in the
  room; field edits stay ordinary writes.
- `meta`: the room's document ID (16 random bytes chosen by whoever seeded it)
  and the profile version.
- `base`: the log entry whose confirmed body the room last reconciled.
- `imports`: an append-only list, one item per import: the entry it imported and
  the ID ranges of the text it inserted.

Messages, each a sealed and signed ephemeral envelope naming the document ID:

| Message | Sent by | Meaning |
|---|---|---|
| `update` | anyone who may write | a Yjs update, batched over 50 ms |
| `sync` | anyone | "here is my state vector; send what I lack" |
| `state` | answer to `sync` | the missing updates, chunked to the message limit |

A message for another document ID is ignored. There are no heartbeats.

## 4. Joining and seeding

- **Join result empty.** The joiner is alone. It seeds `body` from the confirmed
  body, picks the document ID, sets `base` and is the scribe. The service
  serialises joins, so exactly one joiner sees an empty room and no two seeds
  can meet.
- **Join result not empty.** The joiner sends `sync` with an empty vector. The
  scribe answers with the whole state. Until it arrives the editor shows the
  confirmed body read-only. If members leave before answering, the joiner asks
  again after each `left`; if it ends up alone it seeds.
- **Rejoining with a document.** A session that lost the stream link keeps its
  document. When the link returns it rejoins and sends `sync`. If the members
  hold the same document ID, Yjs merges both sides exactly. If they hold a
  different one (the old room ended and a new one was seeded meanwhile), the
  returning session writes a departure checkpoint (§5), discards its document
  and joins fresh.
- **Size.** A room refuses a body over 1 MiB (state transfer at 256 KiB/s would
  take over four seconds). The app edits such a note without a room, as today.

## 5. Writing back

Only the scribe checkpoints while it is in the room:

1. **When.** After 650 ms without a change to the room (today's autosave idle),
   at least every 30 s of continuous typing, when the scribe leaves, and when a
   body-changing entry it did not write confirms for the record.
2. **What.** It records a Yjs snapshot `S` and submits an ordinary `update`:
   `body_edits` from the `base` body to `text(S)`, `body_base` (with
   `body_base_text` when needed), `source = api`, and `room = {stream, state}`
   where `state` is a digest of the document ID and `S`. One checkpoint is in
   flight at a time.
3. **Confirmed.** The writer merged three ways against whatever was at head. If
   the confirmed body equals `text(S)` the scribe sets `base` to the entry. If
   not, the difference is exactly what the room lacks. The scribe applies it at
   `S`'s positions in one Yjs transaction that also sets `base` and appends to
   `imports`. One transaction is one update message, so the text and the record
   of importing it arrive together or not at all.
4. **Rejected with `conflict` / `body`.** An outside change overlapped text the
   room also changed. See the first open question.

So the write cost of a room is one log entry per pause in typing, however many
people are in it. Today each of them autosaves separately.

**Departure checkpoint.** A participant that is not the scribe writes to the log
only when it leaves holding text it cannot show was delivered: its link dropped
and the room it returns to holds a different document, or it closes while
offline. It submits the same kind of `update` from its own `base`. That is an
ordinary pending mutation, so it works offline. The room's scribe sees it as an
outside entry.

## 6. Outside changes

The hard part of the design. The log is totally ordered and every participant
sees the same entries. The room is neither. A body change that confirms in the
log must enter the room exactly once, and if each participant applied it
independently the text would be inserted once per participant.

The scribe is what makes it once:

- Only the scribe checkpoints, so the gap between what it submitted and what was
  confirmed contains outside changes and nothing typed in the room.
- An entry the scribe did not write triggers its next checkpoint straight away,
  so an outside change shows in the room about one round trip after it lands.
- An entry tagged with this room but not written by the scribe (a departure
  checkpoint, or a former scribe's last checkpoint) mostly repeats text the room
  already has. The merge treats an identical change on both sides as one change
  (spec 12A rule 1). Before checkpointing over such an entry the scribe runs a
  `sync` round with the members present, so that it holds whatever they hold.
- A new scribe runs a `sync` round before its first checkpoint, then continues
  from the `base` in the document. If the previous scribe's last import reached
  nobody still present, `base` does not include it and the new scribe imports it
  again, which is correct: that import no longer exists in the room.

## 7. When two participants import the same entry

The cases left over are narrow: an import reached only a member who dropped and
later returned with it; or two replicas briefly disagreed about who may write
while an outside change landed. Both end with two imports of one entry in the
merged document.

`imports` makes that visible: two items for the same entry. The repair is
deterministic and needs no coordination. The import by the higher Yjs client ID
loses, and its inserted ranges are deleted. Yjs deletes are idempotent, so every
participant that notices may issue the same deletes. Deletes made by both
imports already coincide.

**Unproven.** That a snapshot's positions stay addressable after later edits
without disabling Yjs garbage collection for the document, and that deleting an
import's recorded ID ranges leaves no residue when someone has typed inside
them. Both need the prototype in stage 1.

## 8. Authority

- Room messages carry `sig` over the envelope by the sending device. The
  ephemeral envelope kind gains `sig`; presence still omits it
  (`sealed-envelope.md` §9).
- A receiver drops a message whose signer's account may not write the record
  under its confirmed policy. A viewer can join, receive and show the room. It
  can never be scribe and nothing it sends is applied.
- The check is on the envelope's signer, not on who originally typed each
  character. `state` messages relay other people's updates under the relayer's
  signature. A writer can already type anything, so this adds no authority.
- The writer checks the checkpoint like any other write. The room cannot put
  into the log anything its scribe could not have written alone.
- After a rekey the stream ID changes. Participants rejoin under the new ID
  with their documents, and the document ID tells them it is the same room.

## 9. Cost

| Event | Stream messages | Log entries | Storage writes at the service |
|---|---|---|---|
| Editing alone | 0 | 1 per pause, as now | as now |
| Opening a record | 1 join (beside the presence join) | 0 | 0 |
| Typing with N people | at most 20/s per person typing, each fanned out to N-1 | 1 per pause in total | 0 for messages |
| Someone joins | 1 `sync` and the state in 16 KiB chunks | 0 | 0 |
| Outside change | the import, 1 message | 1 (the checkpoint that merged it) | 1 |
| Nobody typing | 0 | 0 | 0 |

The Durable Object is awake only while messages flow. Rules that keep it so:
no heartbeats, no timers on the service side, a lone member sends nothing, and
resync is asked for only on evidence of loss (an update whose dependencies are
missing) or at a scribe change.

Streams per connection stay at 32: 16 records with presence and 16 rooms. A
room takes 16 participants, the same as presence shows for a record.

## 10. Interfaces

Replica client API, behind feature `room-v1`, granted like `presence-v1` and not
by the hosted replica:

| Method | Purpose |
|---|---|
| `room_join {record}` → `{participants, scribe, alone}` | join the stream; local sessions share one membership |
| `room_send {record, bytes}` | seal, sign and send one room message |
| `room_leave {record}` | leave |
| notification `room.message {record, from, bytes}` | a verified message from a writer |
| notification `room.changed {record, participants, scribe, link}` | roster, role or link changed |

`update` gains an optional `room` so the SDK's checkpoint can set the mutation
field.

SDK: `MdbaseRecordSession` (what the Editor already uses for autosave) gains a
room mode that replaces its autosave timer with the scribe rules. Yjs and the
CodeMirror binding ship as a separate entry point so apps that never edit bodies
do not load them. `MemoryReplica` relays room messages between its clients, as
it does presence.

Contract changes this ADR implies, each to be made in `runtime/docs/contracts/`
before code:

- `log-service-api.md` §8: join ordinals in `stream-join-result` and
  `stream-event`.
- `sealed-envelope.md` §9: `sig` on the ephemeral kind for purpose 2.
- `replica-client-api.md`: a rooms section and `room` on `update`.
- `intent.md` §7: define `state` for this profile, and say that the scribe is
  the one participant that checkpoints.

## Alternatives considered

- **Save faster and let the log merge.** No rooms; everyone autosaves every
  second. Simple, but every keystroke burst from every participant is a log
  entry and a storage write, and overlapping edits still conflict.
- **Every participant imports outside changes.** Needs no scribe, but duplicates
  each outside change once per participant unless the import is a deterministic
  function of the log, which requires every participant to hold the exact Yjs
  snapshot each earlier checkpoint was taken at. That snapshot is known only to
  its author and can be lost with them.
- **Restart the room on every outside change.** Reseeding from the confirmed
  body is deterministic, but carrying unsaved room edits into the new document
  is the same exactly-once problem.
- **CRDT in the replica.** Covered in §1.
- **A server-side participant.** The hosted replica could be a permanent scribe
  for hosted collections. Private collections have nothing equivalent, and the
  feature must be the same for both.

## Open questions

1. **Overlapping outside edits.** A body conflict rejects the whole checkpoint,
   and the merge does not say which hunks conflicted. The room should take the
   outside hunks that merge and keep its own text where they overlap, then tell
   participants that an outside change was overridden. That needs the runtime's
   merge to report hunks, probably as a dry-run result. Without it the only
   choices on conflict are to overwrite every outside hunk or to stop
   checkpointing, and neither is acceptable.
2. **Typing during a join.** The draft makes the editor read-only until state
   arrives. If that proves noticeable, keystrokes made against the confirmed
   body can be replayed into the room by the same merge.
3. **`state` in `room-checkpoint`.** `intent.md` §7 says a participant should
   skip its checkpoint when one "whose `state` covers its own" has been applied.
   A digest can show equality but not coverage. With a single scribe the rule
   matters only for departure checkpoints; decide whether equality is enough.
4. **Unsaved text after a crash.** A killed tab loses what it typed since its
   last delivered update. Persisting the Yjs document locally would close that,
   at the price of a returning document that is always stale.
5. **Message size.** State transfer is chunked at 16 KiB. Whether the 64 KiB
   profile limit is worth negotiating depends on measured join times.
6. **Obsidian as a participant** through the fence protocol.
7. **A scribe that vanishes silently.** The service drops a member when its
   connection closes, and has no other liveness check. In a LAB run a browser
   was cut off at a proxy that kept its TCP connection open, and it stayed in
   its peers' roster for the whole two-minute cut while they sent it eight
   updates. A real network loss ends only when the transport gives up on an
   unacknowledged send, and never if nobody sends. Presence can live with a stale
   entry; a room cannot, because a scribe in that state checkpoints nothing
   and nobody replaces it. The push socket already pings every 30 seconds and
   the platform answers without waking the collection's actor, so the service
   can read each socket's last answered ping when it handles a join or a send
   and drop members that have been quiet for longer than two ping intervals.
   That costs nothing while a stream is idle. Decide this before rooms depend
   on the join order.

## Build order

1. **Prototype the bridge in the SDK alone**, on `MemoryReplica` with a lossy,
   reordering relay: seeding, resync, scribe checkpoint and import against a
   scripted log, double-import repair, and the two unproven points in §7. No
   runtime changes. If the import or the repair does not hold, this ADR changes
   before anything else is built.
2. **Contracts**, then service join ordinals and `sig` on ephemeral envelopes,
   with conformance cases.
3. **Replica**: `room-v1`, roster and scribe election, role check, relay
   between local sessions. Reuses the presence stream state machine (join,
   refusal, backoff, link loss, rekey).
4. **SDK**: room mode in `MdbaseRecordSession`, the CodeMirror entry point, and
   the merge dry-run from open question 1.
5. **Editor**: adopt room mode, show remote cursors from presence.
