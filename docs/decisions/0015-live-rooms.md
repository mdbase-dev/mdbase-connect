# ADR 0015: Live rooms

- Status: built (second draft). All eight steps of the build order exist: the
  SDK room module, the contracts, the log service's envelope check, the replica
  serving rooms, room mode in the SDK's record session behind the
  `@mdbase-dev/sdk/room` entry point, the editor binding in
  `@mdbase-dev/ui/room`, the Editor binding notes and cursors to these rooms,
  and the Obsidian plugin binding notes in both of its ways of syncing.
- Date: 2026-12-01, revised 2026-12-02 after building the module, writing the
  contracts, building the replica's part and building the SDK's

The contracts are now the authority for everything they cover:
`runtime/docs/contracts/room-profile.md` for what participants agree on (§2 to
§6 here), `replica-client-api.md` §15 for what a replica serves (§9), and
`intent.md` §7 and `sealed-envelope.md` §9 for the log and the envelope. Where
this ADR and a contract differ, the contract is right.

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
marked **Found in the build**, and what the replica's part changed is under
**Found in the replica build** (§9). Sections marked **Unproven** depend on
behaviour nothing has shown yet.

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

The service needs one change for rooms: its envelope check must accept a
signature on an ephemeral message (§7), and that must be deployed before any
replica signs one. The first draft's join ordinals are gone.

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

**Found in the contracts.** Where a word ends must not depend on the
participant's Unicode tables, which differ between engines and releases: two
participants would diff the same entry differently. The profile spells out
word characters as fixed code point ranges. Scripts written without spaces
(CJK, kana, Thai and others) are matched a character at a time. The tests pin
the diff and the resulting Yjs bytes for a fixed sequence of entries
(`room-profile.md` §4.1).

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
  `sync`; same anchor, and Yjs merges both sides exactly. A session whose
  connection to its replica was replaced also saves at once when it has
  joined again: a checkpoint it tried while away failed, and the next try
  would otherwise wait for the 30 s limit.
- **Seeded before the stream.** A replica joins a room's stream after its
  session joins the room, so a session that joins while its replica is not yet
  on the stream finds nobody listed and seeds at its own head. That anchor is
  usually later than the room's, and announcing it would move every member
  that is typing in the room's document (read-only while it saves and joins
  again). When the stream arrives and lists writers, a document seeded without
  it that nothing was typed in is dropped, and the session joins as a joiner
  does. One that was typed in stays and is announced, as above (#2648).
- **Viewers.** A viewer joins the same way and takes whichever document the
  writers hold. Writers ignore the anchor a viewer names. A viewer cannot save,
  so text it shows that no writer saves came from a writer that has gone:
  after the longest time a writer could take to save it (30 s, and 5 s for each
  writer), the viewer drops its document and joins again.
- **The replica skipped entries.** A replica that installed a snapshot, or met
  a log that lost its tail, cannot give the entries between, and the shadow
  cannot follow without them. The room drops its document and joins again from
  the new head. What it showed that the log lacks is handed back to the app's
  record session, which writes it as an ordinary edit merged by lines (§10).
- **Size.** A room refuses a body over 1 MiB. The app edits such a note without
  a room, as today.

## 6. Writing back

A checkpoint is an ordinary `update`:

- the body edit from the shadow's text to the live text (`body_edits` against
  `body_base`), `source = api`;
- `if_revision` set to the record's revision at the shadow's position;
- `room = {stream, state, data}`, where `data` is the profile's bytes: the
  anchor and the Yjs update that takes the shadow to the live document (§8 for
  how it is built). `state` stays a digest, now of `data`. The first plan was
  to turn `state` itself into the bytes. Deployed replicas decode it as exactly
  32 bytes and would stall on anything else, where an added field is ignored
  by them.

Rules:

1. **When.** After 650 ms without a change to the live document (today's
   autosave idle), at least every 30 s of continuous typing, and when the
   session closes.
2. **Who.** The member with the lowest device ID among those who may write.
   Any other writer checkpoints if the live text has differed from the confirmed
   body for five seconds, and the first of them at once when a writer leaves:
   a page that closes within the pause leaves its last words with the others,
   and its own device asks to write them again if it opens the note before
   the log has them. Two checkpoints at once are safe: the log takes one,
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
   refusal costs nothing there. A checkpoint the log refuses after the replica
   took it may have no newer entry behind it. If no entry moves the record
   within five seconds, the room ends and hands the text to its session, which
   writes it as its own edit and shows any refusal (#2639).

So the write cost of a room is one log entry per pause in typing, however many
people are in it. Today each of them autosaves separately.

## 7. Authority

- Room messages carry `sig` over the envelope by the sending device. The
  ephemeral envelope kind gains `sig`; presence still omits it
  (`sealed-envelope.md` §9).
- A viewer can join, receive and show the room. Of what a viewer sends, only a
  `sync` is honoured: a writer answers it. Its `update` and `state` messages
  are dropped. The replica therefore hands the room module every verified
  message with whether its sender may write the record, and the module applies
  the rule.
- "May write" has two parts. The receiving replica checks the signing device
  against its confirmed policy; roles are per account and collection-wide. The
  sending replica states, inside the sealed message, whether the sending
  session's own grant allows writing, because an app with a read-only grant on
  an editor's device must not type into the room.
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

| Typed since the last save | Checkpoint `data` |
|---|---|
| 365 characters in one run | 393 bytes |
| 365 characters with a correction every 20 keys | 998 bytes |
| 14 characters, after 3,000 scattered deletions earlier in the session | 41 bytes |
| 365 characters in one run, after the same | 410 bytes |
| 3,000 scattered deletions in one save | 8,973 bytes |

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

**Replica client API.** `replica-client-api.md` §15, behind the hello marker
`room-v1`:

- `room_join`, `room_send`, `room_leave`;
- pushes `room-frame`, `room-members`, `room-entry` and `room-end`;
- `submit` key 11, which makes an `update` a room checkpoint.

`room-entry` is the new requirement on the replica: every confirmed entry that
changes the record, in order, with the revision it left, the body when it
changed, and the checkpoint's `data`. The apply path has all of that for each
entry (the decoded mutation and the record's document after it). Nothing
pushes per entry today: the change feed is built from the local view and
merged per batch. When the confirmed record moves without its entries the
push says so (`reset`).

A checkpoint is refused at submit when the session's replica has another
pending write to the record, because submit compares `if_revision` with the
local view. The room saves again after that write's entry.

**Found in the replica build.** The contract says each of these.

- *A rename is an entry of the room.* The contracts first said an entry that
  leaves the record's bytes alone is not pushed. But a rename moves the
  record's confirmed position, and a session that joins after it is given that
  position. A session that was already there would be at an earlier one with
  the same text, the joiner's `sync` would name a position no document had
  reached, nobody would answer, and the room would split in two. So
  `room-entry` is pushed for every entry that writes the record, without `body`
  when the body did not change, and a session's position is always the
  record's confirmed position.
- *A room is told nothing while a lost tail is replayed*, and is given the
  record once, with `reset`, when the replay is over. The entries replayed are
  not new to the room and their order against what it was told before means
  nothing to it.
- *Read access is checked at each delivery*, not only when policy changes: a
  granted session can lose it without a policy entry, for example when the
  device's key stops being trusted. Such a session gets `room-end` with
  `forbidden` and no frame or entry after it.
- *A checkpoint needs the session to be in the room*, and it is `body_edits`,
  never a replacement body. A record whose create is not confirmed has no
  room.
- *The stream is paced by bytes as well as frames*, under the service's limits
  for one sender, so that the service drops nothing a replica sends. Frames
  waiting for a stream are dropped when the replica leaves it or is alone on
  it.
- *A checkpoint can be too large for an entry.* The edits, `data` and the
  record's document after them share one entry of at most 1 MiB sealed, and
  one that does not fit is rejected with `too_large`. The room must not save
  it again unchanged; the SDK ends the room and hands its text back (§10).
- *`reset` also covers what a replica could not deliver.* A replica whose
  apply is recovering answers no session and empties its push queue, so it
  holds its rooms and resets them when it serves again. A device that wakes
  far behind would otherwise queue the note's body once per entry it missed,
  so past 8 MiB for a room it drops those pushes and resets the room instead.

**SDK.** The room module (`runtime/packages/sdk/src/room`) is a `Room` per open
record. It is given the pushes above as three inputs (`entry`, `receive`,
`roster`) and one more for a reset, and a port for the two calls it makes
(`send`, `checkpoint`). It gives the app a Yjs text to bind, a status
(`joining`, `live`, `moving`, `closed`), whether everything is saved, and
`flush`. `reset` and `close` hand back text the room could not save. The module
knows nothing of keys, policy or the replica client, so the same module runs
against `MemoryReplica` and a real replica once each serves the methods.

The SDK's record session (`records.open`) has a room mode, asked for with
`records.open(ref, { room: liveRooms })`. It joins the record's room whenever
it has no draft of its own, and in a room it replaces the autosave of the body
with §6 and keeps writing frontmatter itself. Those writes name the fields
they change and not the record's revision, which every checkpoint moves. It
owns the ordinary write of handed-back text: an `update` with `body`,
`body_base` and `body_base_text` and no `if_revision`, merged by lines, with
the conflict handling the session already has when the merge is refused. A
checkpoint that was on its way when the room closed decides what that text is
merged against: the checkpoint's body when it landed or is still pending on
the device, the shadow when it was refused. The room knows a checkpoint has
landed by its own entry, which carries the room data it sent. When the
replica's answer for the checkpoint was lost, the session asks for its receipt
before it chooses, and when the replica cannot say either, the record does: it
has the checkpoint's body or it does not. A room does not count as saved while
a checkpoint is on its way or its entry has not arrived, and sends no other
checkpoint meanwhile, so text taken back in that time is saved again. Text written on top of a body
write that is still pending also names the revision that write leaves, as an
offline save does today: if the log refuses the pending write, a merge alone
would remove its text from the later one, so the two are refused together and
the session asks. Releasing the last lease sends one more checkpoint of
unsaved text before leaving, so that text keeps its identity for the peers who
hold it, and the leave follows the replica's answer to it, because a replica
takes a checkpoint only from a member. `flush` has the room save and,
when the room cannot within its time, takes the text back and writes it that
way. Yjs is an optional peer dependency that only the
`@mdbase-dev/sdk/room` entry point imports, so apps that ask for no room do
not load it. `docs/sdk-record-editing.md` is the guide.

The Editor uses `records.open` and supplies the room provider for live editing.

**The editor binding** is `roomBinding` in `@mdbase-dev/ui/room`, so the SDK
stays free of any editor. It needs only the room's Yjs text, not the SDK.
`y-codemirror.next` binds a whole document, so this is our own sync extension:

- *Ranges.* The room's text can be a part of the editor's document, from a
  position to the end: Obsidian's buffer holds the frontmatter too. And the
  document can be a part of the text: the Editor shows a note's heading in a
  title field, so its document begins after it. Each start is read when the
  editor is bound and again after a change that reaches before it. A change
  at or after a start is mapped to its exact place on the other side; one
  that crosses a start makes the binding read both parts again and carry the
  difference over.
- *Undo is the editor's own history.* Changes that come from the text are
  dispatched as remote changes outside the history, as `@codemirror/collab`
  does, so undo takes back only what was typed here, and vim mode and
  Obsidian keep the history they have. `y-codemirror.next` needs Yjs's undo
  manager in place of it; that was the plan in the first draft of this
  section and is not needed.
- *Line breaks.* CodeMirror counts every line break as one character, and a
  room's text holds the note's own, so a text with `\r\n` is mapped position
  by position. In such a text a change from others is carried over as one
  replacement, which can leave a cursor beside an identical neighbouring
  line a line off.
- *Cursors* are drawn from presence: the binding gives the app this
  editor's selection as Yjs relative positions in a plain value
  (`replica-client-api.md` §11) and draws the values the app hands back.

**Contracts.** Made with this revision:

- `room-profile.md` (new): documents, client IDs, applying an entry, the diff,
  checkpoint data, messages and frames, the rules of taking part.
- `intent.md` §7: `room` gains `data`, a checkpoint always carries
  `if_revision` and is never merged. §5 says a room checkpoint is the room's
  own write.
- `log-entry.md` §9: concurrent checkpoints are settled by rejection.
- `sealed-envelope.md` §2, §6 and §9: room messages are signed by the device.
- `replica-client-api.md` §5 and §15: `submit` key 11 and the rooms section.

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
  question 8. While the log is out of reach, a record session with a draft
  checkpoint stores what was typed in the room and is not saved as its device
  draft, and removes it when the log is back or the room has saved, so an app
  can leave the session in the room while the log is away and the room saves
  its text, merged, on return. In reach of the log nothing is stored: a
  device has one draft per record, and two of its windows in the room would
  meet over it (#2654). Without a draft checkpoint the app still ends the
  room to keep the text as a pending write.
- **A checkpoint over the entry limit.** A checkpoint's entry holds its edits,
  its `data` and the whole document, in at most 1 MiB sealed. One that does not
  fit is rejected with `too_large` every time, so a save that large cannot go
  through a room. The room ends for that session and its text is handed back
  to be written as an ordinary edit, which has no `data`; the session then
  joins again.
- **Closing.** The module's `close` hands back what is not saved, and `flush`
  resolves when the log has it. A session that closes sends a last checkpoint
  first. When that does not land, the record session makes the write without
  `if_revision` described in the first item, from the draft it retains for the
  next time the record is opened. If a peer that held the same text saves in
  between, the text can be saved twice, as in the first item.
- **Losing the right to write.** A session that may no longer write the record
  cannot save what it typed. The room ends for it and the text stays its
  draft, which the replica refuses until the person may write again.
- **Frontmatter beside a room.** A frontmatter write and a checkpoint are two
  mutations of one record, so one delays the other: a checkpoint is refused
  while the session's replica has the frontmatter write pending, and saves
  again once its entry arrives.
- **Memory.** A session's retained-data budget does not count the room's two
  documents. A room's body is at most 1 MiB and a replica serves at most 16
  records with rooms.
- **A reset among people editing together.** Text handed back after a reset
  has lost its Yjs identity. After a long absence nobody else still holds it
  unsaved. After the log lost its tail they do: the participants were typing
  together a moment before, each holds the others' unsaved text, and what was
  typed in the last seconds before the loss can be saved twice.
- **A crashed tab** loses what it typed since its last delivered update or
  checkpoint. The SDK's draft checkpoints (ADR 0014) do not cover text typed
  in a room yet (open question 2): they keep the session's own draft, which is
  frontmatter and text a room handed back. The intent is that they keep the
  room's text as text with the revision it was made against, and on reopen the
  person chooses, so that the room needs no storage of its own and no Yjs
  state is persisted. Until then, text taken back while a checkpoint of it is
  on its way is kept only if the page lives until that checkpoint settles.
  Storing it as a draft against the checkpoint's body was tried and removed:
  when the checkpoint is refused, keeping that draft undoes a peer's text.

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
| Control: checkpoints merged by lines instead of refused | 1,500 | 13 |

These runs include about 7,000 returns of a replica that skipped entries after
a long absence (§5). A return while the session's own messages are still on
their way, which is what a lost tail looks like, failed 4 of 6,600 sessions
with repeated text: the limit in §10.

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
session; everything in a real replica (`room-entry`, the reset, a checkpoint's
rejection); a real stream's timing against the constants in §3 and §6; the
binding under a real room and anything in Obsidian.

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
- **In Obsidian, the editor owns the file while a room is bound.** No fence:
  the replica never writes the file and reads only its frontmatter, and the
  plugin puts confirmed frontmatter into its own buffer from its record
  session. Dropped because:
  - The replica cannot tell an old frontmatter saved late from a new edit
    that restores it. A property goes from A to B in the log. Either Obsidian
    saves A before it has seen B, or it shows B, the person sets A again, and
    it saves. The file, the base and the log are the same in both. Taking A
    undoes the other person's change in the first case; leaving it loses this
    person's in the second. The fence's result says which buffer took which
    change.
  - A collection without sync confirms a write only once the file has it, and
    the plugin would put a change into the buffer only once it is confirmed.
  - The plugin already offers the fence, reports its open files and applies
    what it is sent. The missing half is in the replica and the daemon.

## Open questions

1. **Typing during a join.** The editor is read-only until state arrives: the
   record session refuses `setBody` from the moment it asks for the room. If
   that proves noticeable, keystrokes made against the confirmed body can be
   applied to the document once it arrives, as an ordinary edit.
2. **Draft checkpoints in a room.** ADR 0014 advances a draft's base only on an
   acknowledged save by this session. In a room another member may save this
   session's text. As built, the draft checkpoint holds only the session's
   own draft (frontmatter, and text a room handed back), so text typed in a
   room is not on the device until a checkpoint is. Storing it needs the room
   to tell the draft checkpoint when the shadow comes to contain it, or a
   reload offers a draft that is already in the record. A production run
   showed the second half of this already happens with the text a room hands
   back when a page is reloaded or closed. Two rules now cover it: a room
   hands back only text typed in that session, and a draft whose text the
   record already has is dropped without asking.
3. **Message size.** State transfer is framed at 12 KiB and paced at one frame
   per 50 ms, so a 1 MiB note takes several seconds to join. Whether the
   64 KiB profile limit is worth negotiating depends on measured join times.
4. **Stale members.** A silently lost member no longer threatens the text. It
   still shows in presence and delays a joiner by the §5 timeout. The service
   could drop members whose socket has stopped answering pings, read when it
   handles a join or a send, at no cost while a stream is idle.
5. **Checkpoints while the log is unreachable.** A second checkpoint could be
   queued behind a pending one: its `data` would again be everything since
   the shadow, and its `if_revision` the revision the pending one will leave.
   If the first is refused the second is too, and if both land the repeated
   items change nothing. That needs the replica to report the optimistic
   revision. It would also let a room save while another local write to the
   record is pending. Not designed further and not built.
6. **Leaving while others type.** `flush` waits until the log holds everything
   the document shows, which a peer's steady typing can delay. A session that
   only wants its own typing saved before it closes needs a narrower test.
7. **The hosted replica.** It serves neither presence nor rooms, because it has
   no connection for a stream membership to belong to. Apps that reach a
   collection only through it get no rooms until it does.

Settled since the last revision: what `room-entry` needs from the replica (§9),
that room messages are signed from the first release (`open-questions.md` Q21,
`sealed-envelope.md` §9), and that Obsidian is a planned participant (below).

## Obsidian

Obsidian is where most notes are written, and its editor is CodeMirror 6, so a
plugin can be a room participant with the same module and profile as the web
apps. A person in Obsidian and a person in the Editor would share a room. It
is the last step of the build order because more is missing there than
elsewhere.

The plugin (`mdbase-dev/mdbase-obsidian`, read at `755db233`) syncs a vault in
one of two ways, and neither is the shared file-backed host of
`runtime/packages/obsidian-runtime`:

- **Attached to the daemon.** The plugin is an SDK client of the daemon on
  this machine. The daemon's replica owns the files.
- **Owning the sync itself.** The plugin runs the SDK's application host in an
  iframe and mirrors the vault from TypeScript.

What is there, and what is missing:

- **The stream.** Both ways already give the replica a stream transport: the
  daemon has its own, and the application host has the SDK's. No new host
  interface is needed. Both are tested with the SDK the plugin uses, in this
  repository, where a daemon and a log service can be run: two SDK clients
  connected as the plugin connects, over one daemon's localhost link, see
  each other's presence and share a room; and the SDK's application host
  shares presence and a room with a daemon on another device through the
  log service's browser socket. Neither runs the plugin's own code, which
  adds its connect options on one side and its hidden page on the other.
- **The editor fence.** The contract (`replica-client-api.md` §14) and its
  frames exist. The replica does not serve it: `fence_report` and
  `fence_result` answer `unavailable`, `fence` is not offered in the
  handshake, and nothing produces a `fence_apply`. The daemon's host queue has
  no operation for one.
- **Obsidian saves the buffer every 2 seconds.** With a room bound to the
  editor, the file then holds peers' typing before any checkpoint has put it
  in the log. Ingest would capture it as an outside change, and the same text
  would arrive twice. The rule belongs in the replica, which knows from
  `room_join` which records a local session holds a room for: while there is
  one, a body change read from the record's file is not captured, and a
  confirmed body change is not published into its editor, because the room
  already carries both. Frontmatter goes through the fence as usual, so the
  replica has to split what it read from the file into frontmatter and body
  with Core's parser, not by position.
- **A crash leaves the file ahead of the log.** On restart there is no room,
  so ingest must capture the difference as an ordinary edit, with the limits
  of §10. This is the rule's acceptance test, because the obvious
  implementation fails it: a file observation that was set aside must not be
  acknowledged as known, or the reconciliation at startup takes the log's
  body for the newer one and writes it over the file.
- **The buffer is the whole file.** The binding maps the room's text to the
  body's range (`editorFrom`, §9), and asks where the body begins after every
  change made in the editor: a block typed at the top of a file becomes
  frontmatter when its closing line is typed, and leaves the room's text then.
  While a block is not valid, as when its closing line is being edited, the
  answer "no block" sends the YAML to everyone as body, and a checkpoint can
  write it there. The plugin answers what Core would read (below).
- **Undo** needs nothing: the binding of step 6 keeps the editor's own
  history, and Obsidian's undo stays in place.
- **The plugin does not edit through `records.open`** and pins an SDK without
  rooms. Attached to the daemon, the SDK client and the editor are in the
  same window. Owning the sync, the client is in the iframe and the editor in
  its parent, so the binding needs a client port beside the editor.

Another client on the same machine can join a room for a note that Obsidian
has open without a binding, as during a staged rollout of the plugin. The
file rule below decides it: Obsidian's saves of that file are edits from
outside.

A review of the fence and the file rule against the code found cases that
both have to cover. Those that need only Obsidian have been run in it (below).

- **One editor holds the file.** Other sessions on the machine may join the
  room; a second session that declares the file is refused. The file rule
  ends when that editor leaves, not when the room is empty, or an edit made
  to the file afterwards is never captured.
- **A daemon that restarts while Obsidian keeps the note open** has lost the
  session and not the editor. What it kept about the file has to be read
  before the reconciliation at startup, which would otherwise write the log's
  body over the file or capture the file's.
- **Rename and delete.** The fence names one path. A record deleted, or
  renamed by the daemon, during a room closes the note's views in Obsidian,
  and what was typed since the last save is written to neither path. It is
  in the room if the binding sent it. Where the plugin renames through
  Obsidian, the views follow and so does the save. A future wire method for
  renaming through the editor could carry its buffer across the move.
- **Two panes or windows on one note** are several editors that Obsidian
  keeps level, with one save. The plugin's fence reports one hash for a
  path, which fits. The binding does not: a change it makes in one view is
  replayed in the others, so a binding in each would send it once per view,
  and a binding in one sees the person's typing in another pane only as that
  replay. Which view is bound is decided below (the plugin).
- **A fence request that fails** is not an answer of "not open". Only an
  explicit answer from the holder can release the current text change.
- **A collection without sync** shows a write as confirmed only once the file
  has it (`replica-client-api.md` §6). A field changed by another app on the
  machine therefore has to reach the buffer before it is confirmed, or the
  write waits on a save that only its confirmation would cause.
- **Waiting for publication.** While people type, the bytes the fence
  expects may never be on disk as a whole. What ends a `wait: published` has
  to be the effect of the write, and it has to survive a restart: the waits
  for ordinary files live in memory, while the fence keeps its mutation outcomes
  with the file obligations.
- **Where the plugin owns the sync**, its own code writes the vault and the
  open editors. A rule in the replica does not reach it; the same rule has
  to be in that code.

### What Obsidian does

Measured in Obsidian 1.14.4, in a vault made for it: one note in a pane, in a
split and in a second window. A plugin recorded every change of every view
and every write of the file, and stood in for a peer by dispatching changes
into an editor, as the binding does. No room and no daemon took part.

- **Any change is saved 2 seconds later, whoever made it.** A change
  dispatched by a plugin starts the same timer as a typed one. While changes
  keep arriving, a save happens about every 2.1 seconds with whatever the
  buffer holds then. The file therefore holds states that were never the
  whole of anyone's edit, and the bytes a fence expects are on disk only when
  nothing arrived in the 2 seconds before a save.
- **A save outlives the plugin.** A change dispatched 200 ms before the
  plugin was disabled was saved on time. The file rule cannot take the end of
  the binding for the end of the saves.
- **One note has several editors and one save.** A change in one view is
  replayed in the note's other views about 10 ms later, as a transaction of
  the same ranges whose user event is `set`. One write follows, with the text
  they all hold.
- **A property committed in the Properties view** changes every view at once
  (`set`, the range of the value), not while it is typed, and writes the
  whole buffer immediately, without the 2 second wait.
- **A write to the file from outside** reaches every view within
  milliseconds. With nothing unsaved, the views take the file's text and
  nothing is written back. With a change unsaved, a view that itself
  received a change since the last save merges the file's text with its own,
  also while changes keep arriving, and nothing is lost. A view that only
  followed another takes the file's text without the unsaved change, and is
  brought level by the next save, up to 2 seconds later. A write of the
  frontmatter alone, as the fence makes, behaves the same. A binding in a
  view that follows would see unsaved text deleted and typed again, and send
  both to the room.
- **A delete or a rename from outside closes the note's views.** A change
  not yet saved is written nowhere: Obsidian does not save to the old path. A
  rename through Obsidian (`vault.rename`, which the plugin uses where it
  owns the sync) carries the views, and the pending save goes to the new
  path.

Not run: the daemon restarting while the note stays open, which has nothing
to observe until the replica serves the fence (8.2), and a real room, which
needs the binding (8.4). Obsidian's side of both is the above: it keeps
saving every 2 seconds whether a daemon is there or not.

### Serving the fence (8.2)

What the fence is for, in the code as it is. The replica replaces a file's
text A with B while Obsidian has the note open. Obsidian usually notices and
merges B into what it holds. When its save lands first, the file holds A with
the typing, ingest reads that against B, and the log records B's reversal as
the person's edit: no conflict, no hold. Delivered to the buffer first, B is
in what Obsidian saves.

- **Who holds a fence.** A session of the app that hosts the replica on this
  machine, which includes the plugin’s link, on a file-backed replica with sync and an immediate store.
  One session holds a path: a report naming a path another session holds is
  refused whole. The claim ends with the session. Only a record's file is
  held. A report may name other files a view shows, a type's definition
  among them; they are not claimed and are written as before. Only mirrored
  paths may be held. Excluding a folder ends its claims and returns its files
  to ordinary publication.
- **A write of a held path goes to the buffer**, as `fence_apply` against the
  last verified file text, one delivery at a time for a path. A removal or move uses
  ordinary conditional publication against the known file and ends the source claim. After
  `applied` the replica queues later changes until a save shows the delivery,
  the owner reports its buffer clean at the verified file, or the path is
  released. The next delivery starts from the verified file. After `buffer_changed` it merges
  the returned buffer, the document it was changing and its target with
  Core's record merge and asks again against the returned buffer. Where they
  overlap it asks nothing more. The write stays outstanding, the editor's
  text reaches the file with its next save, and that read is merged against
  what the file held before the write: the overlap then makes the hold an
  edit from outside makes (`replica-client-api.md` §8.1), with the file's
  bytes as `mine`. No hold is made from a buffer. `not_open` from the
  session that holds the path is the only answer after which the replica
  writes the file itself. An answer that failed, cannot be read or is late
  is not that answer, and neither is a session that has gone. Reporting the
  path again revokes any earlier permission and offers a failed or expired
  request again. A request in flight or an overlap still waits.
- **What the replica keeps.** What it knows of a file stays what it read or
  wrote there. What an editor accepted is not that, and is kept apart: a durable obligation for the file at that path, made in the transaction
  that changes its wanted state. It records the last verified file and the
  ordered targets whose mutations still await publication. It also keeps the
  last acknowledged logical target and the hash of the buffer which accepted
  it until a live read shows that buffer or a save built on the delivery,
  the owner confirms its clean buffer matches the file, or the path is released. This permits
  a delayed save to arrive before the editor reports after a restart. The new
  process verifies its stored file text by reading the live path. When an unsettled
  read cannot supply the indexed bytes, or the live file has become non-text,
  the row waits for verified text. Ordinary ingest retains its evidence.
  At most 16 targets wait on a path. Adding another ends the oldest receipt
  as unpublished. A target removed on expiry, failure, or pruning passes the
  pieces it still has to show to its successor. Each such mutation
  keeps its own deadline and outcome, including the result of ordinary sibling files. Without it, a
  restart between `applied` and the save finds a file that is neither what
  it wrote nor what it wants and holds the person's typing as of unknown
  origin.
- **When the write has reached the file.** A document is two pieces of
  source: what comes before the body, with the frontmatter block and its
  delimiters, and the body. Core's parser divides them. A read of the file
  shows a write when each piece the write changed reads exactly as the write
  left it; a piece it did not change may hold anything. So a change of a
  field is shown while the body is being typed in, a change of the body
  while a property is being edited, and a write of both needs both: a save
  from before it can carry the new body with the old field. The pieces are
  compared as text, not field by field: a write can change a comment or the
  order of keys and no field. Writes of one record wait in order, and a
  read that shows a later one has shown those before it. A save of the
  acknowledged buffer captures only the person's difference from its logical
  target. A later save also uses that target when Core’s merge of the delivery
  and the save against the previous file is clean and equals the save. That
  reads the save as the editor's buffer with the delivery in it. A writer that
  made the same change by itself on the old file writes the same bytes, and
  its copy of that change is then taken for the delivery's: a later write of
  the value stands over it and no conflict is recorded. Reading it the other
  way would have every save typed beside a delivered change put that change
  back after a peer had changed it again. Otherwise
  the changed source pieces distinguish a save built on the delivery from earlier typing. When it shows some changed pieces and the others still have
  their old file text, those pieces remain owed. The acknowledgement waits. When the owner reports clean after acknowledging and that report matches the
  verified file, in either arrival order, the replica reoffers the missing piece, including a reversal made before the save. A read of unchanged
  live bytes can show such a target. Evidence from a file the store replaced
  is an ordinary external edit and proves nothing about the live path. A read that shows
  neither is an edit from outside and is merged as one; when the file then
  holds exactly the document the replica wants, the file is at or past the
  write, and it counts as published whatever the merge made of it. Core
  merges a field's entry whole, with its comment, so an edit of a value
  made at the same time as a write of that entry's comment keeps the old
  comment, as it does between two devices. Nothing weaker counts. A piece
  rewritten since proves nothing by itself, and a write whose file never
  reaches the wanted document has its wait for publication run out
  (`replica-client-api.md` §6). The path obligation survives expiry and a
  handoff to ordinary publication. If publication fails, the next live read
  drives the outstanding change again. The obligation ends when the file has
  reached the wanted state and the editor's delivery has reached the file,
  or the holder has gone and the file has reached that state. When a later write deletes the record, verified
  absence at its former path publishes the preceding writes and the delete in order.
- **When the session is gone**, by a disconnect or because the daemon
  restarted, the replica cannot ask. A save outlives the plugin by at most
  Obsidian's 2 seconds, so an outstanding write waits 5 seconds for a
  session to hold the path again and is then settled against the file as an
  ordinary write is. An Obsidian that stays open without the plugin is an
  editor without a fence, like any other.
- **Order.** Collections with sync first: there a receipt does not depend on
  the file. A collection without sync confirms only what is published (§6),
  so the fence is offered there once a write through it stays pending until
  the file shows it. The released plugin already asks for `fence`, so the
  replica offers it only where all of this holds.

### The file rule (8.3)

Decided after reading the plugin (`324d03d`) against the SDK it is about to
pin (0.7.8), with experiments on the binding and the record session.

- **When the rule holds.** For a record whose path one session holds through
  the fence and whose room that same session is in. Nothing else turns it
  on. A plugin without rooms never joins a room, and another app's session
  that joins one holds no path. With either, the file is captured and written
  as it is today, and the room's members get what Obsidian saved as an entry.
  That settles the case left open above: Obsidian without a binding is an
  editor from outside, and its saves are edits from outside.
- **What it does.** The two pieces of a document (above) are treated
  differently. A change of the part before the body is captured, and is
  written through the fence, as without a room. A body read from the file
  that differs from the record's is set aside: it is not captured, and it is
  not taken as what the file is known to hold. A confirmed change of the body
  is not sent to the editor and not written to the file, because the room
  has applied the entry to its text. A file whose body is the record's is
  known, as always, so what the replica knows of the file follows the room
  whenever typing pauses for longer than a save.
- **When it ends.** Renaming or deleting the file or note, losing the file, or
  opening a choice releases the binding. A verified draft at the source of a
  peer rename or delete is offered on its own note. A file the record only
  typed on from is no draft. After a peer's rename with no draft, the holder
  stays in the room without a bound file: Obsidian closes the pane whose file
  moved, and the checkpoint sent on leaving carries the words not yet saved
  to the file onto the renamed note. The holder can rejoin at the current
  name after resolving any choice.
- **Leaving and reclaim.** A saved body matching the confirmed body, the last
  agreement, or a remembered confirmed body takes the current record body.
  So does a saved body the record extends by one run of text, which is a
  peer's sentence saved part-way.
  Otherwise the replica gives the holder 15 seconds for a final checkpoint.
  It submits the file body if no body change was confirmed since agreement.
  Concurrent changes use the ordinary three-way merge and conflict choices.
  A lost local session can reclaim within 15 seconds, including after
  restart. Losing the link to the log service leaves the binding active.
- **Another program that writes the file** while the rule holds is not
  captured by the replica either. Obsidian reloads the file into the buffer,
  the binding sends the difference to the room, and it is saved as the
  person's typing. A program that writes an old copy of the file takes back
  what was typed since, in the room as it would in the file.
- **How the plugin knows.** The hello marker `room-file-v1` advertises this
  capability. The rule applies whenever one session both holds the file
  and joins its room. `fence` and `room-v1` without it are a replica that would
  capture every save of a bound note, so the plugin binds nothing there.

### The plugin (8.4)

- **No record session.** `records.open` holds a person's unsaved text and
  writes it. In Obsidian the buffer's home is the file, and the replica
  writes what the file holds. A session in a room would write once too
  often: text the room hands back becomes the session's draft and goes out
  as an `update`, while Obsidian saves the same text to the file and the
  replica captures it there. With SDK 0.7.8 a dirty reset left the session
  `unsaved` with the text, and one `flush` wrote it. So the plugin joins the
  room itself. The room entry point (`@mdbase-dev/sdk/room`) gains
  `joinRoom(client, record)`: the call the record session makes, returning
  the handle it drives (the Yjs text, the status, whether this member may
  write, whether everything is saved, `flush`, `close`). Whoever takes the
  handle calls its `listen` once, and what the replica sent meanwhile is
  applied then, in order: a caller is never told about a room it does not
  yet hold. A second join for the same record on one client waits for the
  first to leave. Text handed back when a room ends
  is in the buffer already and reaches the log through the file (above), so
  the plugin drops it. Frontmatter is not the room's: Properties and the
  YAML block are saved to the file and captured from it.
- **When a note joins.** A note shown in a Markdown view, in Source mode or
  Live Preview, in a vault attached to a daemon that admits `fence`,
  `room-v1` and `room-file-v1`, whose path the plugin's session holds. It
  joins when its buffer has nothing unsaved and its body is the record's
  confirmed body, with no write of the record pending on the device. When
  the room is live the plugin looks again. A buffer that is as it was is
  bound, in one transaction with `showRoomText`, which brings in what others
  have typed and not saved. If the person typed meanwhile, the plugin leaves
  the room and tries again at the next pause. Nothing is blocked and nothing
  is asked: until a note is bound it is edited as today, and it stays so
  after a refusal (16 rooms, 16 members, a body over 1 MiB, no right to
  write). Reading mode, canvas cards and embedded editors are never bound.
- **One binding for a note.** Obsidian keeps a note's views level by
  replaying each change in the others (above). The room is joined once for
  the record and its text is bound in one view, the one the person last put
  the cursor in; when they go to another view of the note, the binding goes
  there first. A change replayed into the bound view from another view is
  then the person's typing and goes to the room, and a change the binding
  dispatches is replayed in the others by Obsidian. For such a note the
  fence reports and applies to the bound view alone. Known limit: for up to
  2 seconds after the binding moved to a view that had only followed, a
  write of the file from outside makes that view drop the unsaved text and
  take it again at the next save, and the room sees it deleted and typed
  again.
- **Where the body begins** is what Core says of the buffer as it is, after
  every change: there is a block when the buffer begins with a `---` line
  and a later line is `---`, and the body follows that line. The buffer is
  what Obsidian saves and the file is what the replica reads, so no other
  answer agrees with the record. The plugin applies Core's rule itself and
  is tested with Core's cases. Known limits, both of them states the file
  already passes through: while a block's closing line is being edited its
  YAML is body, in the room as in the file; and a `---` typed above a note
  that has a rule further down makes everything between them frontmatter
  until the block is finished or undone, which takes that text out of the
  room and puts it back as new text.
- **Rename and delete.** The room is the record's, so a rename through
  Obsidian changes nothing for it; the plugin reports the new path at once
  so that the same session holds it. A rename or delete from outside closes
  the note's views (above), the binding ends with them and the plugin leaves
  the room, which saves what the binding had sent.
- **A connection that returns.** The SDK joins the room again on the new
  connection. The plugin reports its open paths on every new connection, not
  only the first, so that the session holds the path again within the
  replica's 15-second room reservation. Holding the path and being bound
  again are two moments. A note whose file and record agree is bound within
  a few seconds. A note whose file is ahead of the record, because both sides
  typed while the daemon was away, is admitted after the exit merge of §14.1
  has been confirmed, which can take a little longer than the reservation.
  Until then it is edited as an ordinary note.
- **A desktop app that stops.** After a crash the daemon's ownership marker
  stays and the plugin connects again when the daemon returns. After a
  graceful stop the marker is released, and the plugin's ownership rule can
  resume its own sync before the app returns; the note is then no longer
  bound (mdbase-obsidian#342).
- **Cursors.** A bound note joins presence for the record with the state
  `{ selection }`, the value the binding's `onSelection` gives or null, and
  draws the peers whose state has one. The Editor uses the same state, so
  each draws the other's. A cursor is keyed by the peer's `session`, named by
  the account's display name where the plugin has it and by the app's label
  otherwise, and coloured from a fixed palette by the session's first byte.
  Nothing a peer sends chooses a colour or a name.
- **No setting.** Live editing is on where the three markers are, and absent
  with an older daemon without a notice. The status bar shows whether the
  open note is live.
- **Size.** The plugin's bundle has a budget of 5 MiB, and the SDK 0.7.8
  alone puts it 9,795 bytes over. The room entry point, the binding and Yjs
  add 106,977. Encoding the embedded sync host in Base85 in place of Base64
  frees about 234,000, and comes first.

## Build order

1. **The room module in the SDK**, with the simulation's scenarios as its
   tests and a real CodeMirror binding. **Done** (§11). It runs against an
   in-memory log and stream behind the module's port, not `MemoryReplica`.
   It is built into the package from step 5.
2. **Contracts.** **Done** (§9).
3. **Log service**: accept `sig` on ephemeral messages. **Done** in the code
   (the envelope shape rule in `mdbn-wire`, checked by the log conformance
   suite). It must be released to production before step 4 ships.
4. **Replica**: `room-v1`. **Done** (§9). The stream plumbing of presence
   (link, join, refusal, backoff, rekey, seal and open) is shared with rooms;
   room messages are signed and verified; `room-entry` comes from the apply
   path, after the durability barrier; `reset`; `submit` key 11; relay between
   local sessions. The hosted replica serves neither.
5. **SDK**: room mode in the record session, `MemoryReplica` serving the
   room methods, the Yjs entry point. **Done** (§9).
6. **UI package**: the CodeMirror range binding, `@mdbase-dev/ui/room`.
   **Done** (§9). Its tests run two editors on two copies of a Yjs text. The
   room module's editor scenarios (§11) pass with it in place of
   `y-codemirror.next` when run by hand. Step 7 exercises both in the Editor suite.
7. **Editor**: adopt room mode, which means editing through `records.open`
   (§9), and show remote cursors from presence. **Done.** Two record sessions and real CodeMirror views are tested together,
   including ordinary draft recovery after timed hand-back (see §10).
8. **Obsidian** (above), as five changes:
   1. A test that presence and a room reach a peer through each of the
      plugin's two ways of syncing. **Done**, in this repository (above).
      The native log gateway did not serve browser sockets, so the SDK's
      application host had never been run against it; it does now.
   2. Replica and daemon: serve the fence of §14. **Done.**
   3. Replica: the file rule (above), advertised by `room-file-v1`, with the crash
      case and the restart as its tests. **Done**, and reduced in #2626 to
      the rule above after the plugin had run against it. Its accepted
      limits are in #2596.
   4. Notes of a vault attached to the daemon (above), as four changes:
      the plugin's embedded sync host in Base85; `joinRoom` in the SDK's
      room entry point; the plugin on that SDK, reporting its paths on every
      connection and applying the fence to one view; the binding, presence
      and the status, with a run in Obsidian against a daemon. **Done.**
      The run used two Obsidian 1.14.4 instances on separate computers.
      Three minutes of overlapping typing with autosave converged with every
      marker present once in both panes, both files and both confirmed
      reads, and each side drew the other's cursor. Closing the note, an
      abrupt stop of Obsidian, an abrupt daemon restart, frontmatter edits,
      renames from either side, a peer's delete and an append by another
      program behaved as described above. Network cuts of 30 and 90 seconds
      on the daemon's own connection while both typed also converged.
      That first run converged through checkpoints alone, because LAB's log
      service predated signed room messages. Repeated against a current log
      service, keystrokes reached the other computer in 7–44 ms, before any
      save, and cursors returned after a rejoin. The reduced rule of #2626
      was then run the same way: closing the pane, stopping Obsidian and
      restarting the daemon while the other person typed mid-sentence, and
      a rename or delete by either side during typing, each left every word
      once, with a choice only for the delete. One outcome remains: a
      rename about a second after the other person stops typing can leave
      a second note with the same text at the old name
      (mdbase-dev/mdbase-obsidian#349).
   5. Plugin: the same for a vault whose sync the plugin owns. **Done**
      (mdbase-dev/mdbase-obsidian#351). The sync iframe keeps the
      application client and serves each bound note's room over a message
      port (`serveRoomPort`); the sync pass leaves a bound file's body to
      the room. On two computers keystrokes arrived in 8–14 ms, and closing
      or stopping Obsidian mid-sentence lost and doubled nothing. Losing
      the connection ends the room, so edits on both sides of a cut can
      leave a conflict copy beside a note that already holds both
      (mdbase-dev/mdbase-obsidian#344).
