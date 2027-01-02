# Architecture

mdbase editor is a client-side application deployed as one static site. The
editing workspace uses an explicitly authorized collection grant. The design
keeps collection transport, lifecycle, editing state, and rendering separate.
Account administration lives on the separate Connect portal; the editor has no
account console. The **Open Connect** command carries collection context there,
and old `/connect` bookmarks forward to the portal without creating a gateway or
SDK owner (`src/main.tsx`).

## Dependency direction

```text
React composition (App, feature views)
        │
        ├── collection index controller ──┐
        ├── file inventory / asset stores ┤
        ├── note session store            ├── narrow gateway contracts
        └── operation coordinator ────────┘
                                              │
                                  NativeEditorGateway over @mdbase-dev/sdk

Open Connect command ── collection-context link ── Connect portal (account APIs only)
```

The route entry point lazy-loads `App`. Connect links open the canonical server
origin with `?collection=<id>`; the portal remembers valid collection context
without selecting an arbitrary collection. **Open editor** returns to the
Editor with collection context, where the SDK reuses an existing authorization
or begins the standard approval transaction.

Views may depend on model types and pure domain helpers. They do not own remote
request generations, snapshot tokens, mutation queues, or authoritative note
documents. Infrastructure implements `CollectionGateway`; it does not reach
into React.

Editor formats SDK error codes in the active locale and preserves field
diagnostics. Errors created within Editor carry their translated operation-specific
message through the same gateway boundary.

## Collection index

`CollectionIndexController` is the single authority for the visible collection
index. It exposes immutable snapshots through the external-store contract and
owns:

- cancellable structure and content requests;
- request generations and collection snapshot tokens;
- progressive structure/content status;
- hydration deduplication and retry state;
- reconciliation of accepted creates, updates, renames, and deletes with older
  in-flight snapshots.

An accepted mutation is overlaid onto older results so stale pagination cannot
roll the UI backwards. The overlay is retired after a refresh that began after
that mutation; otherwise an old local value could hide a later remote edit.

A pending delete owns one removal overlay. Confirmation commits that overlay,
and refusal rolls it back to reveal the latest observed row.

Structure and content are intentionally separate. The complete folder and
metadata index becomes usable first. Note bodies hydrate only on demand: for
titles taken from note text and for unlinked mentions. Hydration requires an explicit successful
structure-completion state; a stopped or failed list request is not treated as
complete.

Upload progress renews the Editor’s 45-second wait. When that wait expires,
the SDK retains the original transfer and mutation ID. User cancellation
reaches the SDK separately.

## Collection files

Files are a collection-scoped index and an on-demand asset pipeline, not note
fields. `FileInventoryController` progressively lists descriptors, owns request
identity and cancellation, and exposes failures. It applies uploads and
removals received during a request to each progress page and the final
result by file ID. A new request starts with a fresh inventory. The native
gateway follows file cursors until the runtime marks the inventory complete.
A full terminal page without a cursor is ambiguous on older runtimes, so
the gateway logs a warning and stops. Native file changes
carry no descriptor, so the Editor coalesces them into a file inventory refresh
instead of rereading their IDs as notes. Notes and files
share the virtualized collection browser and folder tree while retaining
separate identities and navigation behavior.

`FileAssetStore` downloads only assets that a visible embed or file workspace
acquires. Entries are keyed by file identity and revision, concurrent reads are
deduplicated, oversized previews are rejected before download, and object URLs
are revoked on revision changes, eviction, and collection reset. Both entry
count and byte budgets bound the cache.

Markdown embed discovery uses the CodeMirror Markdown syntax tree so examples
inside code are not fetched. One resolver handles standard image destinations,
relative paths, and wiki embeds with deterministic normalized matching; unsafe
schemes, traversal, and ambiguous basenames remain unresolved. The attachment menu, clipboard images and file drops share one upload pipeline
and the same note-relative attachment location. For an installation collection, each picker, drop or paste
gesture asks the SDK for `files:add` before any upload. The SDK owns the
decision for that collection. A declined or cancelled request ends the batch.
Relay grants and work before connecting use their existing file grants. Paste/drop uses view-local,
edit-mapped insertion anchors (drop coordinates, not the current selection).
Image upload widgets occupy their own block even mid-paragraph; completed image
references are separated from prose by line breaks. Upload and failure widgets
never enter the saved Markdown. Errors use plain language and only transient
failures offer Retry; permanent size/type/permission failures offer Remove.
The file commits first; only then does the editor insert an independently undoable
Markdown reference. Navigation, removal, deleted anchors and read-only/frozen
notes cannot receive late references; a menu upload's queued links carry the
note editor key they were made for, and leaving that note drops them. A
multi-file selection uploads every file it can and names each one that failed. This makes partial failure explicit: a
committed file survives even if insertion is removed or the later note save
fails. File size/type authorization stays in the collection gateway/SDK.

The notes-list picker and file drop upload directly into the selected folder,
or into `Attachments/` from All notes. They reconcile the file inventory without
editing a note. The native gateway bounds the wait across submission, receipt
and file readback. If that wait expires, Editor reports an unconfirmed outcome
while the SDK retains custody of the original transfer and mutation identity.

## Note editing

The outline, excerpts and word count share a line scanner in `note.ts` that
skips fenced code and lets a bounded excerpt stop as soon as it has enough text.

`NoteSessionStore` keeps SDK record leases by record ID while a note is open,
has a save due, or has writing awaiting a decision. The SDK record session owns
the current record, edits, checkpoints, conflicts and autosave. The Editor
projects its Markdown into title and body controls.

Opening an editable note loads the room module when its replica serves rooms.
While joining, the pane shows the confirmed note read-only. A live body uses
the shared CodeMirror range binding. A heading shown in the title field is
outside the bound range. Each view keeps its own undo history. Presence
publishes a relative selection for the focused view and withdraws it on blur.
The SDK owns room checkpoints and hands unsaved text back to the same session
when a room ends. Frontmatter uses the record session throughout.
While online, a crash or reload can lose typing since the last room save.
After connection loss, a person who retypes or undoes back to exactly the last
confirmed text can lose that change if the page closes before the earlier room
save settles (#2493). Other offline typing becomes an ordinary recoverable
draft after the timed flush.

In a room, two people changing the same field at the same moment get the later
write, shown to both (#2497).
Withdrawing a comment clears its confirmed text and marks it withdrawn in one write. A peer’s uncheckpointed typing in that comment’s own note survives on the next room checkpoint.

`runNoteOperation` queues explicit commands for each open session. Commands
that replace text use the revision shown. Moving a note uses its ID and source
path. Leaving a note lets its scheduled save finish. A collection switch drains
these saves before releasing the leases.

When a peer renames a note, its session follows the record ID. The open pane
keeps the draft and shows the new path.

Optimistic index changes are made only through `CollectionIndexController`.
Delete uses a staged tombstone until the remote operation succeeds and restores
the summary on failure.

The native record adapter preserves an unknown receipt’s mutation ID when passing
it to Editor save and rename recovery. A missing record on reread marks the
session deleted and keeps the draft available to copy.

## Search

The search index normalizes titles, paths, metadata, and any loaded bodies once
per changed record. `IncrementalNoteSearchIndex` reuses entries whose record
identity and type context are unchanged, and removes entries for deleted paths.
The note list's body matches come from the collection instead
(`BodySearch`): each typed word of three or more characters is asked once
typing pauses as `file.body.lower().contains(term)`, which the runtime answers
from its full-text index. Answers are kept per index revision; an earlier
revision's answer stays shown while the word is asked again. Only the leading
matches are read for excerpts. Body matching is therefore case-insensitive but
not accent-insensitive, and shorter words match titles, paths and metadata
only. Quick open and unlinked mentions search only text already loaded.
`parseSearchQuery` reads a search once for both paths: a "quoted phrase" is
one term, asked of the index whole and never fuzzy-matched, and `#tag`,
`tag:name` and `type:name` are filters, never text to find. The list's tag
filters, typed or chosen from a tag chip, are asked of the collection too
(`BodySearch`, as `file.hasTag(tag)`): record views carry no tags, so only the
runtime sees inline `#tags` in a note's text. A tag matches as the runtime's
`hasTag` matches it, exactly or as a parent of a nested tag, in the case it
is written. Type filters match the loaded types in any case. Tag facets and
suggestions still come from the loaded frontmatter `tags` only.
Unlinked mentions reuse the hydrated
search entries (including their original display titles), caching syntax
exclusions and paragraph bounds by entry identity. Snippets reuse the shared
Markdown-to-prose cleaner; display emphasis offsets remain separate from raw
source mutation offsets. Discovery excludes H1 titles and longer source-title
phrases, and its collapsed footer renders only five results until Show all N.
Only an explicit Link action reads its source note, then flushes and writes through the same
revision-aware session operation queue. Undo refuses changed text rather than
replacing newer edits. The list is virtualized so collection
size does not translate directly into DOM size.

## Links between records

A relation is a field plus its `collection.links` rule (`field` for one link,
`field[]` for a list). The type editor presents the pair as one field type,
"Link": `setTypeFieldLink` writes the schema and the rule together, and
renaming, converting or removing the field carries its rule with it. Rules on
values the field list does not show are left alone and named as YAML-only.

`record-links.ts` reads those rules for a record's types and writes one link
value in the rule's format; `LinkPropertyEditor` edits such a property as
chips and a picker (`@mdbase-dev/ui/link-picker`). Whether a written value
leads anywhere is still the collection's answer (`LinkTargets`); the editor
only narrows suggestions to the rule's target types.

Creating a record while linking (`createLinkedRecord`) decides the path
locally with the new-note model, hands it to the place the link is written
(`LinkCreation`) at once, and creates the record in the background. A type
that requires more than a name first opens `QuickCreateRecord`: a popover
beside that place holding the name and the required properties only, drawn
by the same properties form as a new note. Nothing is written, and the typed
text stays, until the form is confirmed. One form is open at a time, so a
link picker inside it makes name-only records and names the rest in a notice.
The properties panel and the `[[` / `@` completions share all of this.

Backlinks arrive with the properties that hold each link
(`Backlink.fields`), and the footer groups them by the linking note's first
declared type.

## UI boundaries

`App.tsx` is the application orchestrator: connection/session lifecycle,
navigation, active editing commands, and composition. Self-contained UI lives
outside it:

- `editor-commands.ts` owns canonical command labels and shortcuts; menus,
  shortcut matching/help, and QuickOpen bind the same definitions;
- `workspace.ts` owns the open tabs and panes. They are held in a panel workspace
  (`@mdbase-dev/panels`): a tab is a panel whose data is its note history, and a
  pane is a stack of them. The module reads that arrangement as panes and tabs,
  and every change the editor makes is a pure function over it. The library's
  component draws the tab strips and dividers and changes the arrangement itself
  when a tab is clicked, dragged or closed; App hears those changes and shows the
  focused pane's note the same way as for its own. Only the focused pane shows
  the active note session; every other pane reads its tab's session from the
  store, through hooks of its own in `PaneSurface.tsx`, so the number of panes
  is not fixed. The whole panes area is the page's `main` landmark, named for
  what the focused pane shows; a pane is the tab panel of its tab;
- `CollectionRail.tsx` owns folder expansion persistence;
- `NoteSearchField.tsx` owns tag/type filter suggestions and chips;
- `NoteList.tsx` owns list virtualization, keyboard focus, selection gestures,
  search result rendering, and list status copy. `note-list-view.ts` holds the
  pure filter/facet/status types, scope labels, selection/sort/drag vocabulary,
  and browser-local, collection-scoped pin persistence. Both list and search
  controls consume that leaf model; it never imports a view;
- selection and its inline property form live in App independently of the open
  note session. `use-note-actions.ts` owns explicit note mutation orchestration
  (duplicate, rename/move, delete, property/source updates, validation, mention
  linking), request guards, action errors and single/batch Undo state. It consumes
  the existing session store, collection index, mutation scope and serialized
  operation seam; it creates no second record store or write queue. App supplies
  navigation/history/pin and active-view updates, and resets action state at the
  existing collection-transition boundary. Batch actions collect successful
  inverse operations for one Undo and preserve partial failures for retry.
  Property Undo checks the written revision, not a freshly fetched revision, so
  it cannot overwrite later changes;
- `TypeBrowser.tsx` and `PropertiesPanel.tsx` own their feature workspaces.
  `type-presentation.ts` supplies the initial Type draft and readable
  field-kind labels without moving UI copy into schema mutation policy;
- a new note has no workspace of its own: it opens in the ordinary note editor.
  `new-note.ts` is the pure model of a note that is not written yet (where it
  starts, what its type requires, the path it will take); App holds the unsaved
  notes and writes each one once, after which it is an ordinary note session;
- `Brand.tsx` and the dialog/menu components are reusable presentation.

The Types list stays readable with collection read access. Editors whose grant
lacks the declared `definitions.manage` capability can request an access update
from that list. Viewers keep the read-only view.

Heavy editor and type workspaces are lazy-loaded. The metadata-icon glyph CSS
is owned by `PhosphorIcon`, whose only consumer is the lazy Types workspace;
the writing/loading shell uses SVG icons and does not load the icon-picker font
or its full glyph catalog. A URL-restored Types surface reads the selected
source when the collection becomes ready; loaded/dirty drafts and failed reads
are not automatically replaced or retried. Pending source is a loading state,
not a YAML validation error. An application error boundary
contains unexpected render failures and offers recovery.

Accepted uploads and deletes publish their completion while the collection still owns
their scope token, including while the chooser drains. A freeze blocks the next write.

Portal `ConnectApp.tsx` owns account navigation and control-plane actions.
Its management client sends browser credentials only to its own Connect
origin. This account session is not accepted by collection operation routes
as an application grant.

## Invariants

1. Every remote result is accepted only by the request generation that started
   it.
2. Snapshot tokens are explicit request/result data, never hidden mutable
   gateway state.
3. An accepted local mutation cannot be undone by an older list or hydration
   response.
4. A newer authoritative refresh can retire old mutation overlays.
5. At most one write pipeline runs for a note session.
6. Switching collections cancels index work and clears every collection-scoped
   store before loading the next collection.
7. The browser behaviour suite uses the signed-out SDK collection and native gateway.
8. No Connect account response contains record bodies, collection paths, or
   reusable collection credentials.
9. File bytes are fetched on demand, bounded in memory, and never treated as
   part of the collection note index.
10. Every object URL has one store owner and is revoked when its asset leaves
    that store.

## Verification

`pnpm typecheck` uses strict TypeScript with unused code checks. `pnpm test`
covers domain logic, controllers, components, race conditions, and recovery.
The Playwright suite covers browser-local record workflows,
responsive behavior, and a 10,000-note collection. CI runs all three and
builds the app before deployment. Bundle sizes are recorded for the performance
report, not gated.

## Comments

A collection with a type that implements `mdbase.comment` gets comments on
every note. The contract's reading (threads, anchors, the fields a new comment
or a change writes) is shared in `@mdbase-dev/ui/comments`, with the thread
panel and the CodeMirror anchors beside it, so the Editor and other apps agree
on what a comment is. `note-comments.ts` maps the contract onto the type's own
field names; `use-note-comments.ts` derives the open note's threads from the
collection index, so comments written elsewhere arrive with every other
change, and writes through the gateway into the same index.

Comment records are ordinary notes: they appear in lists and open like any
other file. A stored anchor counts positions in the note's stored body, which
includes a heading title the editor shows separately and may keep `\r\n`, so
positions are shifted to and from the editor's text and the quote remains the
authority. There are no comments before a collection is connected.
