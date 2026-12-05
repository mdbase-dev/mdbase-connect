# Replica client API

Status: draft for review, 2026-10-04.

This is what apps and plugins call on a replica: the desktop daemon, the shared runtime
in an Obsidian app process, or the hosted replica. It is the same API whether the
client is in the same process, on the same machine, or remote through the relay. Only
the transport differs (§12).

**What changes from the prior SDK protocol:**

| Today | Here |
|---|---|
| 1 s polling of `changes` | live queries and change feeds are pushed (§4) |
| 117 problem codes, with internal states leaking (`fresh_request_required`, `generation_expired`, `file_index_warming`, `cursor_capacity_exhausted`, `connector_busy`) | 15 codes, each with one recovery action (§9). Internal states become status or stream events, never errors. |
| Whole-file `if_revision` filled in by default | field-level intents. CAS only when the caller asks (`intent.md` §5). |
| A custom per-grant relay envelope (per-request ECDH, counters, replay windows) | one Noise session per connection (§12) |
| Writes acknowledged when a connector committed them locally | receipts that say exactly what is known: optimistic, then confirmed at a log position, or rejected (§6) |

## 1. Framing

Every transport carries the same frames, `mdb-cbor/1` encoded (except in-process, §12.1):

```cddl
; ---- client frames (replica-client-api.md §1) ----
client-frame = c-request / c-response / c-push

c-request  = { 0: 0, 1: uint, 2: tstr, 3: any }        ; request ID, method, params
c-response = { 0: 1, 1: uint, ? 2: any, ? 3: problem }  ; request ID, result | problem
c-push     = { 0: 2, 1: tstr, 2: any }                 ; push type, payload
```

- **Request IDs** are chosen by the sender and unique per session.
- **Both directions.** The replica also sends requests to a client that offered a
  callback service (the editor fence, §14).
- **Cancellation.** A client cancels a request with `cancel {id}`. The cancelled
  request completes with `cancelled`.

## 2. Session

```cddl
; ---- session (replica-client-api.md §2) ----
hello-params = {
  0: [+ version],        ; api versions the client supports
  1: tstr,               ; client name (app ID)
  2: tstr,               ; client version
  ? 3: [* tstr],         ; features the client wants: "fence", "presence-v1", "attachment-v1", ...
  ? 4: tstr,             ; timezone: IANA zone used for this session's writes and queries
}
hello-result = {
  0: version,            ; negotiated api version
  1: tstr,               ; runtime version
  2: sem,                ; the replica's semantics version
  3: uuid,               ; collection
  4: grant-info,         ; what this session may do
  5: sync-status,        ; current status (§7)
  ? 7: bstr,             ; head witness: the replica's latest signed head-witness (log-entry.md §11), remote sessions
  6: [* tstr],           ; features granted
}
grant-info = {
  ? 0: uuid,             ; grant ID (absent for the hosting app itself)
  1: [+ capability],     ; capabilities (policy.md §5)
  2: role,               ; the granting member's role
  ? 4: [+ path],         ; file_folders: the grant's file-namespace folder scope (API 1.2); key 3 reserved
}
```

From API 1.2, `file_folders` is the effective grant's folder scope: present means
file reads, listings and writes are limited to those folders, absent means the whole
file namespace. Before API 1.2 its absence says nothing about the scope. `capabilities`
are the role-effective capabilities in force; file actions follow from them
(`policy.md` §5): list and read need `collection.read`, add needs `records.create`,
replace and move need `records.edit`, delete needs `records.delete`.

`hello` is the first request. Before it, every other request fails with
`unauthenticated`. Version negotiation is in §13.

From API 1.3, session status responses and pushes include the current effective
`grant` at key 12. Clients use it to update role-dependent controls without
reopening the collection. Earlier producers omit it; retain their negotiated
hello grant. Synced hosting applications follow their device account's signed
membership once bootstrap establishes it. Their pre-bootstrap Host authority
is unchanged. During recovery, status remains available even if the current
grant cannot be resolved; its optional grant is then absent.

### Feature negotiation is not operation or permission discovery

`hello-result.features` is the intersection of the features requested in this
hello and the markers this producer admits. It is not a complete feature catalog.
Retain the exact requested list alongside the current hello: distinguish **not
requested**, **requested / negotiation pending**, **requested but not negotiated**,
and **negotiated**. A failed hello or an unavailable current session is an error,
not a negative feature result. Absence of an unrequested marker says nothing about
support. Do not use a prior session's hello to certify a new session.

The current Replica producer admits `fence` (§14), `room-v1` (§15),
and `room-file-v1` on a host serving both. Its other markers include `presence-v1` (§11), `validate-page-v1`
(`validate` pages, §4), `file-stream-failure-v1`, `bases-discovery-unreadable-v1`
(app Bases discovery request version 2, which skips and names records it cannot
classify instead of refusing), `bases-row-properties-v1` (app Bases execute
request key 7 / response key 10 projected effective row properties and catalog
types), `contract-query-order-v1` (`query_contract_v1` key 6 `order_by` and
page sizes up to 1000, §4.1.1), `contract-query-order-mtime-v1` (indexed
`file.mtime` ordering and `has(file.mtime)` / `!has(file.mtime)` index
qualification in `query_contract_v1`, plus `file.mtime` exposure in queries,
§3.1, §4.1.1; granted only by replicas whose store maintains the query index,
not the hosted replica's `LogCache`), `submit-external-source-v1` (`submit`
key 10 `source = external` for mirroring observed on-disk files without running
`api` lifecycle, §5; granted only to non-hosted `Host` sessions) and `attachment-v1` (bare codec support), plus qualified `attachment-v1.read` and
`attachment-v1.materialize` directions when that replica admits them.
`attachment-v1.write` is not granted by this producer. Directions are not implied
by the bare codec marker. This source list is not a qualification of a deployed
producer, transport, app session or UI; testing substitutes may advertise
other markers and are not evidence of native negotiation.

Legacy Connect names `query-metadata-v1`, `read-many-documents-v1`, and
`query-record-revisions-v1` are **not native aliases**. Ordinary reads use
`collection.read` and the corresponding public operation, not one of these hello
markers. Typed query/selection metadata belongs to `query-result` (§4); record
identity/revision belongs to `record-view` (§3). SDK `queryPages` preserves ordinary
query pages/cursors; SDK `readMany` composes ordinary gets, not a native bulk RPC,
transaction or common snapshot. No negotiation marker proves those stronger
semantics. `describe` is catalog/contract inspection, not a feature catalog.

The hello grant capabilities and role are snapshots, separate from negotiated
markers and current RPC authorization. Every RPC must retain its existing current
authority checks; read failures, revocations, stale cursors and unsupported query
semantics remain their real errors, never converted to `false` capability or an
unrequested fallback. See the SDK's operation mapping for legacy consumers.

## 3. Record views

```cddl
; ---- records (replica-client-api.md §3) ----
record-view = {
  0: uuid,               ; id
  1: path,
  2: hash,               ; revision of the exact bytes
  3: fm-map,             ; frontmatter (persisted logical values, including decoded path fields)
  ? 4: fm-map,           ; effective_frontmatter (spec 03; on request)
  ? 5: tstr,             ; body (on request)
  ? 6: tstr,             ; document: exact source (on request)
  7: [* tstr],           ; types
  8: record-state,
  ? 9: [* issue],        ; diagnostics (on request)
  ? 10: fm-map,          ; values: canonical select output (order is in columns)
  ? 11: int,             ; mtime: capture time of the last confirmed byte change, milliseconds
}
record-state = {
  0: &( confirmed: 0, pending: 1 ),   ; pending: the local view includes unconfirmed changes
  1: seq,                ; confirmed_seq: the last log position that changed this record
  ? 2: hold-ref,         ; present when the record is held on this replica (§8.1)
  ? 3: uint,             ; unresolved: number of unresolved conflicts on this record
}
issue = { 0: tstr, 1: &( warning: 0, error: 1 ), 2: tstr, ? 3: value }   ; code, severity, message, details
```

Reads return the **local view**: confirmed state plus this replica's pending mutations.
That is the optimistic view an app wants to display. `record-state` says which parts
are not yet confirmed.

### 3.1 Capture time

`mtime` is the `op-clock.instant` of the mutation that last changed the record's
bytes, in milliseconds since the Unix epoch. Every replica stamps it when applying
that mutation, so it is the writing device's capture clock, not a device file mtime
or a log timestamp. A rename or a write of identical bytes keeps the existing time.
A record whose latest change is pending reports its last confirmed time.

Absent means unknown: the record has not changed since adoption or since a replica
that predates the field built the snapshot this replica installed. It is never
inferred from a host stat, sequence or snapshot time, is not part of the state
digest, and is not exposed as `file.mtime` to Bases. Ordinary and contract queries
expose it as `file.mtime` (a CEL timestamp / RFC 3339 instant when present, absent/null
when unknown; `order_by` orders it as a temporal value with ascending `file.path`
tie-breaks).

## 4. Reads, live queries and change feeds

All of these require `collection.read`. The history reads (§4.4) also require
`history.read` and a session without a folder scope.

| Method | Params | Result |
|---|---|---|
| `describe` | `null` or `{? 0: bool definitions}` | `describe-result` (§4.1): typed catalog summary and registered contracts; `definitions` adds type definitions/schemas and contract schemas |
| `query_contract_v1` | versioned exact contract + bounded continuation (§4.1.1) | ordinary query page + canonical inspection projections |
| `describe_typing` | `{0: [* tstr] types (≤ 64), 1: [* path] paths (≤ 256)}` | `{0: uint catalog_generation, 1: [* {0: path, 1: typing}]}`, one entry per requested path in request order; `typing = &(none: 0, date: 1, date_time: 2)` is `date`/`date_time` only when every listed type declares that format at the path (top-level field paths only; nested or unknown → `none`, empty `types` → `none`). `too_large` over the bounds |
| `get` | `{0: uuid / path, ? 1: include}` | `record-view`, or `not_found` |
| `get_contract_v1` | `{0: 1, 1: uuid / path, 2: tstr contract, 3: tstr exact version, ? 4: tstr type}` | `{0: 1, 1: uuid id, 2: path, 3: hash revision, 4: tstr type, 5: data-map fields, 6: hash contract_digest, 7: hash implementation_digest}`: the record's valid contract view through Core's resolved mapping in the local view. `not_found` (no record; `data_contract_not_found`; `data_contract_not_implemented` when the record has no implementing type), `invalid_request`/`data_contract_ambiguous` (several of its types implement it; details: the types), `invalid_record`/`data_contract_record_invalid` (with issues). Unknown keys are `invalid_request`. READ required |
| `map_contract_write_v1` | `{0: 1, 1: tstr contract, 2: tstr exact version, ? 3: tstr type, ? 4: uuid / path target, ? 5: data-map contract fields, ? 6: [* tstr] contract field refs to unset (≤ 256), ? 7: bool promote}` | `{0: 1, 1: tstr type, 2: data-map patch, 3: [* tstr] unset, 4: [* base-field] base, 5: hash contract_digest, 6: hash implementation_digest, ? 7: uuid id, ? 8: path, ? 9: hash revision}`: contract fields as ordinary top-level record changes, for a `create` of `type` (no target) or an `update` of the target, which must implement the selection (7–9 describe it). Nested record fields are merged with the target's current values and their observed values returned as `base`. Core refuses unmapped contract fields (`invalid_request`/`data_contract_field_unmapped`, details: the pointer), conflicting mappings (`data_contract_field_conflict`), and a write whose resulting view is invalid (`invalid_record`/`data_contract_record_invalid`); selection errors as `get_contract_v1`. With `promote` (API 1.x additive; older producers refuse key 7 as `invalid_request`), an untyped target (no type membership) is mapped through the selected implementing type and the plan also sets the first `explicit_type_keys` key to that type, with the key's observed absence in `base`, so one `update` promotes and writes. A target that already implements the selection maps as usual; one with other types is `invalid_request`/`data_contract_promote_typed`; a collection without explicit type keys is `data_contract_promote_unsupported`. Nothing is written. READ required |
| `plan_type_pack_v1` | `{0: 1, 1: data-map provision {manifest, resources: [{source, document}], ? provides}, 2: tstr installed_by, ? 3: data-map adopt (target → "sha256:…" text, ≤ 256), ? 4: [* tstr] preserve_seed_targets (≤ 256), ? 5: data-map target_overrides (target → target, ≤ 256), ? 6: bool allow_downgrade, ? 7: hash expected_assessment_digest}` | `{0: 1, 1: data-map assessment, ? 2: [* {0: path, ? 1: tstr doc, ? 2: hash base_revision, 3: bool must_not_exist}] writes}`: a Core type pack assessment (spec 05A) over the local view; nothing is written. The assessment has `status` (`install`, `upgrade`, `downgrade`, `reconfigure`, `current`, `conflict`; `downgrade` only when refused for lack of `allow_downgrade`), `applicable`, `definitions_manage` (whether this session may submit the apply), `assessment_digest`, `? current` and `desired` receipts (`id`, `version`, `digest`, `installed_by`, `resources` with `origin_digest` for seeds), `resources` (per target: `source`, `target`, `kind`, `mode`, `action`, `? digest`, `? current_digest`, `? installed_digest`, `? adopted_from_digest`, `? upgrade_baseline {digest, ? version}`, `? reason`), `lock {target, action, digest}` and `? issues`. With key 7 the replica re-assesses and returns `writes`: one mutation's resource puts/deletes, each bound to the reviewed revision (creates are `must_not_exist`), including a same-bytes guarded put for every adopted byte-identical target and the lock; an empty list means the pack is current. Without key 5 the replica uses the collection setup installer's targets (Core `default_target_overrides`): a pack not yet installed goes into the configured `types_folder` / `contracts_folder` (schemas follow the contracts folder's parent), an installed pack keeps the targets its lock receipt records; a present key 5, even an empty map, is used as given. `provides` is accepted and unused. Refusals: `invalid_request`/`invalid_type_pack_request` (malformed input), `invalid_request`/`invalid_type_pack` (pack or staged collection invalid), `conflict`/`type_pack_conflict` (key 7 on an inapplicable plan), `conflict`/`concurrent_modification` (key 7 no longer matches), `conflict`/`type_pack_downgrade`, `forbidden` (key 7 without `definitions.manage`), `upgrade_required`/`type_packs_unsupported` (older replica). READ on an unrestricted session required (as `list_resources`) |
| `get_resource` | `{0: path}` (exactly one field) | `resource-view`, or `not_found`; unrestricted collection READ required |
| `new_type_file` | `{0: tstr source}` (exactly one field) | `{0: tstr name, 1: path}`: where a type file created from `source` goes in the local view, `<types_folder>/<name>.md`, for a `resource_put` with `mustNotExist` (`definitions.manage`). Core derives it: `invalid_record`/`invalid_type_definition` (with the issue) for a missing or unusable name, `conflict`/`type_conflict` (details: existing path) when the name exists under any casing, `conflict`/`path_taken` (details: revision) for an occupied path. The definition is validated when written. READ required |
| `list_resources` | `list-resources-params` below | `list-resources-result`; unrestricted collection READ required |
| `query` | `{0: query, ? 1: include}` | `query-result` |
| `backlinks` | `{0: uuid / path, ? 1: include, ? 2: 1..1000 limit, ? 3: tstr cursor}` | `backlinks-result` (§4.2): the records whose links resolve to the target, one page at a time |
| `resolve_links` | `{0: path from, 1: [1*512 tstr] links}` | `resolve-links-result` (§4.3): where each link, written in `from`, resolves in the local view |
| `record_history` | `record-history-params` (§4.4) | `record-history` (§4.4): one record's versions in the retained log, newest first. Also requires `history.read` (API 1.4) |
| `record_version` | `record-version-params` (§4.4) | `record-version` (§4.4): one version's exact document. Also requires `history.read` (API 1.4) |
| `subscribe` | `{0: query, ? 1: include}` | `{0: sub ID}`, then `query-update` pushes |
| `unsubscribe` | `{0: sub ID}` | — |
| `changes` | `{0: cursor?, ? 1: limit, ? 2: watch: bool}` | `{0: [change], 1: cursor, 2: reset: bool}`, then `changes` pushes if `watch` |
| `validate` | `{? 0: [uuid / path] / null, ? 1: {? 0: uuid after}}` | `[validation-record]`, bounded current-record diagnostics below; key 1 pages every record (`validate-page-v1`) |
| `list_files`, `get_file`, `read_file` | §10 | §10 |

Spec 12 saved views (`mdbase.view` records) are not replica methods: the SDK's
`views.list/execute/readSource` resolve them over `query_contract_v1`,
`get_contract_v1`, `get` and `query` with spec 11 named-view resolution.
`packages/sdk/test/runtime-method-contract.test.ts` checks every SDK request
against the pinned runtime's frame dispatch.

`validate` is a read-only operation over the actual current local records and
catalog, including pending record/definition changes. It reuses Core's
single-record and cross-record checks and explicit-validation severity policy
(`warn`/`off` report warnings). It does not validate an unsaved draft, install
any definitions, or authorize a write. READ is reauthorized before delivery;
existing file-folder visibility applies to file link targets.

A `validation-record` is `{0: uuid, 1: [validation-issue], 2: path, 3: hash}`.
The path and SHA-256 revision belong to the exact current document validated.
A `validation-issue` preserves `issue` fields 0–3 and adds optional field 4
(location), optional field 5 (type name), and required field 6 (Core tier:
`request`, `single_record`, or `cross_record`). Fields 0/1 of the original
validation record result remain unchanged. Generic `issue` elsewhere is unchanged.
Explicit targets retain request order and duplicates. Missing targets, invalid
catalogs, storage faults, or exceeded budgets refuse the whole operation, never
return partial rows or an empty diagnostic substitute.

At most 1000 selections/types/local touched entries are admitted. Paths are
nonempty and at most 4096 UTF-8 bytes; each examined document is at most 1 MiB.
The producer meters at most 4096 record/index work units and 8 MiB of examined
source/overlay data. The encoded result is at most 1 MiB, 4096 issues, 65536 CBOR
nodes and depth 32. Absent/null targets request all current records, enumerated
in bounded pages of 128 with a 1000-record ceiling.
Exhaustion returns `too_large` / `validation_budget`, not truncated diagnostics.

A page (key 1, only with absent/null targets) instead checks the current records
after `after` (exclusive; absent: from the first) in record-ID order, and stops
before the record that would exhaust the same budget: that record is not
returned partially and starts the next page. A page has at least one record
while any remain, and at most 1000; an empty result means none remain. Continue
with `after` set to the last returned ID. Each page is an independent read, not
a snapshot. A record that alone exhausts the budget refuses its page with
`too_large` / `validation_budget`. Producers that grant the `validate-page-v1`
hello feature accept pages; older ones refuse key 1 as `invalid_request`.

Uniqueness checks find the other holders of a value through the store's unique
index, which covers, for every record whatever its types, each field a `unique`
rule names; the rule's scope and spec 12A equality are then checked on each
candidate. A store rederives these entries on open when they were derived by an
older index version or under other resources.
These are selection/read/serialization bounds, not a peak-heap, kernel CPU,
existing Store allocation or downstream UI qualification certificate.

`get_resource` reads the exact authoritative local definition source (including
pending resource replacements), never a Describe projection or filesystem read.
Portable paths must be classified as resources by the current local catalog.
Folder-scoped grants cannot read collection-wide definition sources. Missing rows
are `not_found`; Store read failures remain `unavailable`. The source response is
limited to 1 MiB; larger sources refuse with `resource_budget_exceeded`, never a
partial document. This output limit does not bound the Store's existing row
allocation or catalog compilation.

`list_resources` enumerates the actual tracked definition inventory: configuration,
rows in type/contract folders, registered or managed schemas, and pack/provisioning
receipts. It is not a Describe projection or a valid-catalog filter: malformed,
conflicting and orphan tracked definitions remain visible. It reads the existing
resource store, never the filesystem or a caller-supplied resource inventory.
`folder` is an optional portable relative directory prefix (at most 4096 UTF-8
bytes), not an authorization scope. `text` defaults to false; true includes each
complete exact source. `limit` defaults to 64 and must be 1–128. Returned paths
are at most 4096 UTF-8 bytes, each source at most 1 MiB, and the encoded list-result
CBOR at most 2 MiB. No successful document is truncated, and over-bound rows are
not silently omitted. These are paging/output bounds, not a native heap/CPU or
existing Store source-allocation certificate.

An intermediate page has `complete: false` and a nonempty progress cursor; the
terminal page has `complete: true` and no cursor. Only all pages starting without
a cursor, drained without errors, form a complete inventory. The opaque,
replica-local continuation uses the existing resident cursor registry and binds
session, grant, folder/text/limit selection, head, local view version and Store
generation. Bindings are checked before and after reads. Continuations retain no
source bodies or catalog. Existing shared per-session limits (16 cursors, 1 MiB
resident payload, five-minute expiry) and session-close cleanup apply.

Any pending **resource** overlay, including a deletion, refuses with
`unavailable` / `resource_inventory_pending`. An install, apply fault or unqualified
inventory refuses with `unavailable` / `resource_inventory_unavailable`; neither
can produce a successful confirmed-empty or partial inventory. A folder-scoped
grant refuses with the existing `resource_full_collection_required` reason.
Unknown keys, malformed params/path/cursor are `invalid_request` with
`unknown_param`, `invalid_resource_params`, `invalid_path` or
`invalid_resource_cursor`. Changed or expired bindings are `invalid_request` /
`cursor_stale` or `cursor_expired`. Request/path/page bounds are `too_large` /
`resource_budget_exceeded`; the inherited oversized-source refusal remains
`unavailable` / `resource_budget_exceeded`. Store read failures remain
`unavailable`, never absence. Callers discard an interrupted multi-page inventory;
they must not silently restart or combine pages from different snapshots.

```cddl
resource-view = {
  0: path,
  1: hash,               ; source revision for resource_put/resource_delete CAS
  2: uint,               ; complete UTF-8 source byte count
  3: &(confirmed: 0, pending: 1),
  ? 4: tstr,             ; complete exact source; get_resource always supplies it
}
list-resources-params = {
  ? 0: path,             ; portable folder prefix, <= 4096 UTF-8 bytes
  ? 1: bool,             ; exact text; default false
  ? 2: tstr,             ; opaque resident continuation
  ? 3: 1..128,           ; maximum rows; default 64
}
list-resources-result = list-resources-complete / list-resources-page
list-resources-complete = {
  0: [0*128 resource-view],
  1: true,
}
list-resources-page = {
  0: [1*128 resource-view],
  1: false,
  2: tstr .size (1..4096), ; nonempty progress cursor
}
query = value            ; spec 11: types, where, projections, select, order_by, group_by, summaries, summary_functions, limit, offset, timezone, context
include = { ? 0: bool, ? 1: bool, ? 2: bool, ? 3: bool }   ; effective, body, document, diagnostics
query-result = {
  0: [* record-view],
  ? 1: tstr,             ; cursor for the next page
  2: bool,               ; complete: false while a snapshot install is in progress (snapshot.md §8)
  3: uint,               ; as_of: local view version
  ? 4: [* tstr],         ; columns: canonical select output names
  ? 5: uint,             ; total_count: complete filtered match count BEFORE pagination
  ? 6: [* issue],        ; query diagnostics
  ? 7: view-ref,         ; resolved execute_view source
  ? 8: [* query-group],  ; complete filtered groups/summaries BEFORE pagination
  ? 9: bool,             ; has_more: flat matches AFTER the returned records
}
view-ref = { 0: path, 1: tstr }   ; path, named view
query-group = {
  0: fm-map,             ; values: named grouping tuple ({} without grouping)
  1: uint,               ; count: group matches BEFORE pagination
  ? 2: fm-map,           ; summaries: canonical named reduction outputs
}
query-metadata = {
  ? 0: [* tstr],         ; columns
  ? 1: uint,             ; total_count
  ? 2: [* issue],        ; diagnostics
  ? 3: view-ref,
  ? 4: [* query-group],
  ? 5: bool,             ; has_more
}
query-update = {
  0: uint,               ; sub ID
  1: &( snapshot: 0, diff: 1, reset: 2 ),
  ? 2: [* record-view],  ; added (snapshot: the full result)
  ? 3: [* record-view],  ; changed
  ? 4: [* uuid],         ; removed
  ? 5: [* uuid],         ; order: the full ordered ID list, when the order changed (sorted queries)
  6: bool,               ; complete
  7: uint,               ; as_of
  ? 8: query-metadata,   ; FULL metadata replacement at this as_of, never a delta
}
change = {
  0: uuid,                     ; id
  1: path,
  2: &( put: 0, remove: 1 ),   ; kind
  3: uint,                     ; view version
  ? 5: &( record: 0, file: 1 ), ; entity (API 1.2); key 4 reserved
}
```

From API 1.2 every change names its entity, except a removal the producer cannot
classify (it left no tombstone, so its path is empty too). A client that
follows one entity treats an unclassified removal as possibly its own and an
unclassified put as a reason to re-read.

An explicit query `timezone` must resolve in the runtime’s timezone database or
the request returns `invalid_timezone`. When omitted, calendar expressions use
the first recognized zone from the collection’s `settings.timezone`, the session,
and the host, with UTC as the final default. Cursor pages retain the first page’s
instant and timezone. `now()` denotes that same
instant in every zone.

**Query metadata** follows canonical Core/spec 11 semantics. Counts, grouping and
summaries describe the complete filtered match set before offset/limit, including
`limit: 0`. Groups do not duplicate record bodies or IDs and retain canonical
ordered tuple semantics (missing/null share one group, typed/default/projection
values are not reconstructed by an app). Summaries without grouping use one group
with an empty values map; an empty grouped match set has no groups. `complete`
continues to describe install/local-view completeness, not exact total coverage.

All modes use one request-wide hydration budget of at most 1000 records AND 1 MiB
source, including paging, retries and restarts. A keyset page that would exceed
it ends at the last record that fits and returns `has_more: true` with a cursor,
so `limit` is a maximum: fewer records than `limit` never means the end, only an
absent cursor does. A path-ordered keyset page (no `order_by`) merges pending
local edits into its page and still returns a cursor; any further local change
ends that continuation with `cursor_stale`; it ends at the budget like any
keyset page. A first record that alone exceeds the budget, and windows answered
without a cursor (pending edits merged into an ordered window), still refuse
`too_large / query_budget_exceeded`. Group/summary/CEL allocations need
separate real bounds. An exact indexed aggregate is permitted only with qualified
Core parity and current catalogue/generation/head coverage. Unsupported semantics
or insufficient whole-query budget fail explicitly; no full-row fallback, page
counts, partial groups or approximate totals presented as exact. Schema/codec
availability alone is not native executor or feature qualification.

Live metadata is a full replacement bound to the update's `as_of`. A snapshot
provides requested metadata; an update changing counts/groups/summaries includes a
same-as_of replacement even if the visible record page is unchanged. Reset drops
old metadata. Consumers cannot treat prior metadata as current across an as_of
advance without a replacement. If bounded exact live evaluation is unavailable,
reset or fail explicitly rather than publish stale/approximate metadata. Existing
session, mode, grant, revocation and currentness checks still apply.

**Live queries** are state-based.
- **Updates.** The first push is a `snapshot`, then `diff`s. A diff is sent when a
  changed record matches the query or was in its last result (FEASIBILITY §2.6).
- **Coalescing.** Diffs are coalesced while the client is slow. Because they describe
  state, coalescing loses nothing.
- **`reset`.** Sent instead of an error after a snapshot install, a catalog change that
  alters the query's meaning, or a re-subscribe after reconnect. The next push is a new
  `snapshot`.

**Change feed cursors** are opaque, replica-local view versions. A cursor the replica
can no longer serve (after an install, or after a long gap) returns `reset: true` with
a fresh cursor, never an error. The app re-reads what it caches. That replaces
`cursor_capacity_exhausted` and `generation_expired`.

**While installing** (`snapshot.md` §8), queries answer over installed rows with
`complete: false`, and point reads fetch the record's bucket first. That replaces
`file_index_warming`.

### 4.2 Backlinks

`backlinks` answers "which records link to this one" from the replica's link
index, so an app never has to load and parse every record to show a backlinks
panel. Each referring record is resolved with Core's spec 08 rules over the
local view (pending changes included), the same resolution that rename uses to
rewrite links, and only links that actually resolve to the target are returned.

- **Target.** A record by ID or path in the local view; `not_found` otherwise.
  The target's links to itself are not backlinks and are never returned.
- **Order.** Referring records in bytewise path order. A record's links are in
  position order: frontmatter link fields, then the body, embeds included.
- **Pages.** `limit` (default 128, at most 1000) caps the records per page. A page
  also ends early at the last record whose source fits the 1 MiB per-page
  hydration budget, so fewer records than `limit` never means the end; only an
  absent cursor does. A first record that alone exceeds the budget refuses with
  `too_large` / `backlinks_budget_exceeded`.
- **Continuations** are opaque, replica-local and resident, sharing the query
  cursor pool and its per-session bounds (§4). A continuation binds the session,
  grant, target, include and limit, and the head, local view version and Store
  generation it was issued at. Any local change in between refuses the next page
  with `invalid_request` / `cursor_stale`; callers restart from the first page and
  never combine pages from different views. Expiry is `cursor_expired`; a
  malformed continuation or one issued for another selection is
  `invalid_backlinks_cursor`.
- **`complete`** has the `query-result` meaning: false while a snapshot install is
  in progress (`snapshot.md` §8), when the answer covers installed rows only.
- READ is required. Records are not folder-scoped, so every referring record the
  local view holds is visible to a READ session.

A replica without this method answers `invalid_request` / `unknown_method`; the
SDK reports that as `upgrade_required` / `backlinks_unsupported`.

```cddl
backlinks-result = {
  0: [* backlink],
  ? 1: tstr,             ; cursor for the next page
  2: bool,               ; complete: false while a snapshot install is in progress
  3: uint,               ; as_of: local view version
}
backlink = {
  0: record-view,        ; the referring record
  1: [+ link-view],      ; its links that resolve to the target
}
link-view = {
  0: tstr,               ; raw: the occurrence exactly as written
  1: bool,               ; embed
  2: link-resolution,
  ? 3: tstr,             ; field: the frontmatter field holding it (absent: the body)
}
link-resolution = {
  0: &( record: 0, file: 1, ambiguous: 2, not_found: 3, invalid: 4 ),
  ? 1: uuid,             ; target: the resolved record or file
  ? 2: path,             ; its path
  ? 3: [+ path],         ; candidates: sorted candidate paths (ambiguous only)
}
```

### 4.3 Resolve links

`resolve_links` resolves link occurrences written in the record at `from`
against the local view (pending changes included), with the same Core spec 08
parsing and resolution that `backlinks`, rename and the link index use. It lets
an app follow, preview and diagnose the links in a note being edited, including
an unsaved draft, without a second resolver of its own.

- **`from`** is the collection path the links are written in. It need not name a
  record or an existing folder (a draft not yet created), but it must be a valid
  relative collection path; otherwise `invalid_request`.
- **`links`** are occurrences exactly as written: `[[target]]`, `![[target|alias]]`,
  `[text](destination)` or `![alt](destination)`, with an optional `#anchor`. Each
  must parse as exactly one link spanning the whole entry; anything else (plain
  text, two links, an external URI) resolves as `invalid`. An entry is not
  rewritten or normalized.
- **Bounds.** At least one and at most 512 entries, each at most 4096 bytes; more
  refuses with `too_large` / `resolve_links_budget_exceeded`.
- **Result.** One `link-resolution` per entry, in request order. A record or file
  carries its ID and path; `ambiguous` carries the sorted candidate paths;
  `not_found` and `invalid` carry neither. Titles and aliases are not link keys
  (spec 08), so a link that names only a title resolves as `not_found`.
- **`complete`** has the `query-result` meaning (§4.2).
- READ is required.

A replica without this method answers `invalid_request` / `unknown_method`; the
SDK reports that as `upgrade_required` / `resolve_links_unsupported`.

```cddl
resolve-links-result = {
  0: [* link-resolution], ; one per requested link, in request order
  1: uint,                ; as_of: local view version
  2: bool,                ; complete: false while a snapshot install is in progress
}
```

### 4.4 Record history (API 1.4)

`record_history` lists the versions of one record that the collection log still
retains, and `record_version` returns one version's exact document. A version is
a log entry that put or removed the record. Restoring a version needs no method:
the app writes its document back with an ordinary revision-checked update, which
appends a new entry.

- **Where it runs.** The replica reads the retained log from the log service
  (`log-service-api.md` §5), opens each entry and keeps a small in-memory index of
  record, position, time, author, change and path, with no texts. It builds the
  index on first use, extends it towards older positions as callers page back,
  and drops it when the replica closes or its store generation changes. The index
  is not persisted; the apply verdicts it lists from are (below).
- **Chain.** Every page is checked against the replica's own verified chain: the
  items read must link by `prev` to `chain(H)` at a position the replica already
  applied. A page that does not link refuses with `unavailable` /
  `history_integrity`. Positions above the replica's applied head are not read.
- **Which entries are versions.** Exactly the entries this replica applied
  (`log-entry.md` §4.4). A void entry (§4.3) is never a version. Whether an entry
  applied depends on the state before it, so the history reader does not judge
  entries again: the apply path records its verdicts, in the same transaction as
  each item's head, as a device-local record of the run of positions it judged
  and which of them were void. The run starts where this replica began applying
  items itself: its first apply, a snapshot install, a lost-tail rollback, or a
  store written by a build that kept no record. History stops there. When more
  than 256 positions in the run are void, the run starts after the oldest, so the
  record stays small. An entry that the replica applied but that no longer opens,
  decodes or names an enrolled signer is an internal fault.
- **Kinds.** `deleted` for `remove-record`, and for a record that becomes an
  unindexed file. `created` for the entry that creates the record (a `create`, or
  a promotion of an unindexed or ordinary file) and for a put after a deletion.
  `moved` when the path differs from the version before, or for a `rename` when
  the version before is not listed. Otherwise `edited`.
- **Authors.** `author` resolves the entry's signer and `on_behalf` against
  policy, which is never compacted, so revoked devices and grants still resolve.
  `account` is the signing device's account; for the hosted device it is the
  all-zero service account and `grant_account` names the grant's account. `app` is
  the grant's app ID. `time` is the writer's capture clock (`intent.md` §1), so it
  can disagree with log order; versions are ordered by position.
- **Depth and paging.** Versions are newest first, at positions below `before`
  (default: the replica's applied head and below). One call reads at most 10,000
  log positions below `before`; `limit` (1–200, default 50) caps the versions.
  `next` is present while older versions may exist: pass it as `before`. `from` is
  the lowest position listed, and `from_time` the capture time of the oldest
  readable entry at or above it. History stops at the log's compaction point
  (`retained_from`), below the oldest epoch this device can open, and where this
  replica's verdicts begin; when `next` is absent and the oldest version is not
  `created`, the record's earlier history is no longer available here. Versions
  the log compacts after they were listed drop out of later pages. Archived
  segments and migrated pre-history are not read.
- **Stale cursors.** A `before`, or a `record_version` position, more than 10,000
  positions below the oldest position the index has read refuses with
  `invalid_request` / `history_cursor_stale`: the index was rebuilt since it
  issued that cursor (the replica reopened, or the log was compacted under it),
  and reaching it would read without bound. List from the newest version again.
- **Versions.** `record_version` takes a position from `record_history`. Each
  version's document is read from its own entry, inline or from the entry's blob
  text, and checked against its `revision`. It refuses with `not_found` /
  `version_not_found` when the position is not a listed version of the record or
  is a deletion, `not_found` / `version_compacted` when the log no longer retains
  it, and `not_found` / `version_text_unavailable` when its blob text is missing
  or does not authenticate.
- **Text encodings.** Writers emit whole documents (`log-entry.md` §2.2), so no
  version needs another to resolve. An entry whose record text is a delta refuses
  the scan with `upgrade_required` / `history_delta_unsupported`.
- **Waiting.** While log reads are outstanding the frame layer holds the request
  (at most 8 at once, each at most 5 minutes) and answers when the reads finish.
  A log read that fails refuses with `unavailable` / `history_offline`; a hold that
  reaches its deadline refuses with `unavailable` / `history_timeout`.
- **Capability.** Both methods require `history.read` (`policy.md` §5) as well as
  `collection.read`: history includes text that has since been deleted, and its
  newest version is the current document. A session whose grant has a folder
  scope refuses with `forbidden` / `history_full_collection_required`: history
  spans deleted records and earlier paths, which a scope cannot evaluate.
- **Unsupported.** The hosted replica and local-only collections (which keep no
  log) refuse with `upgrade_required` / `history_unsupported`. A replica without
  these methods answers `invalid_request` / `unknown_method`; the SDK reports that
  as `upgrade_required` / `history_unsupported`.

```cddl
record-history-params = {
  0: uuid,               ; record
  ? 1: seq,              ; before: only versions at lower positions
  ? 2: uint,             ; limit: 1..200, default 50
}
record-history = {
  0: [* history-version], ; newest first
  1: seq,                ; from: the lowest position history covers
  ? 2: int,              ; from_time: capture time (ms) of the oldest readable entry at or above from
  ? 3: seq,              ; next: pass as `before` for older versions
}
history-version = {
  0: seq,                ; the entry's log position
  1: int,                ; time: the writer's capture time, ms
  2: author-ref,
  3: &( created: 0, edited: 1, moved: 2, deleted: 3 ),
  4: path,               ; the path after the entry (before it, for a deletion)
  ? 5: hash,             ; revision: SHA-256 of the document written; absent for a deletion
  6: source,             ; intent.md §1
  7: device-kind,        ; the signing device's kind (policy.md §4.2)
  ? 8: tstr,             ; app: the grant's app ID
}
author-ref = {
  0: uuid,               ; account: the signing device's account
  1: uuid,               ; device: the signing device
  ? 2: uuid,             ; grant: the app grant written through
  ? 3: uuid,             ; grant_account: the grant's account, only when the hosted device signed
}
record-version-params = {
  0: uuid,               ; record
  1: seq,                ; a position from record_history
}
record-version = {
  0: path,               ; the record's path at that version
  1: tstr,               ; document: its exact text
}
```

### 4.1 Describe

The existing `describe` response has the same shape across the replica frame
encoder and SDK decoder:

```cddl
; ---- describe (replica-client-api.md §4.1) ----
describe-result = {
  0: tstr,                   ; spec_version the collection declares
  1: [* type-summary],       ; valid types, in canonical catalog order
  2: value,                  ; effective local catalog settings (older replicas return null)
  3: file-inclusion,         ; current file inclusion policy (§10.3)
  4: [* issue],              ; catalog issues
  5: [* contract-summary],   ; registered contracts, in canonical catalog order
}
type-summary = {
  0: tstr,                   ; type name
  1: path,                   ; type resource path
  2: [* implementation],     ; valid resolved implementations, in catalog order
  ? 3: int,                  ; the type's declared `version`
  ? 4: hash,                 ; revision of the type source in the local view
  ? 5: value,                ; whole type frontmatter (definitions only)
  ? 6: value,                ; resolved schema the type validates with (definitions only)
}
implementation = {
  0: tstr,                   ; contract ID
  1: tstr,                   ; exact resolved contract version
  2: { * tstr => tstr },     ; contract field reference -> record field reference
  ? 3: value,                ; binding, omitted when empty
  ? 4: hash,                 ; implementation digest (spec 05A)
}
contract-summary = {
  0: tstr,                   ; contract ID
  1: tstr,                   ; exact version
  2: path,                   ; contract resource path
  3: hash,                   ; canonical contract digest
  4: tstr,                   ; contract_type
  5: [* tstr],               ; types implementing this exact version
  ? 6: { * tstr => value },  ; resolved schemas by member (definitions only)
}
```

Describe reads the local view, including pending definition changes, so a type's
revision (key 4) equals the revision `get_resource` returns for its path and is a
valid resource CAS base. The implementation's type version is the owning
type-summary's key 3. Keys 5 and 6 of a type and key 6 of a contract are present
only when the request sets `definitions`; their combined encoding is bounded at
8 MiB, over which the request fails `too_large` with reason
`describe_budget_exceeded` and the caller reads definitions with `get_resource`.
Any other param key is `invalid_request` (`unknown_param`). Producers that
predate these keys ignore the param and omit keys 3–6 and implementation key 4,
so a client that asked for definitions treats a type without key 5 as
`upgrade_required`.

Types are summary maps, not type-name strings. The `types`, `issues` and
`contracts` arrays are required even when empty. Only registered contracts and
valid resolved implementations are projected from the current local catalog;
Describe is not a substitute for `get_resource`'s exact source. The shared
`conformance/describe/populated.hex` fixture covers the existing response
encoding. This shape does not add a query contract filter or saved-view RPC.

### 4.1.1 Version-one contract inspection

`query_contract_v1` is an additive, explicitly versioned read method, independent
of the ordinary `query` params (which still refuse an unsupported contract param).
It uses the same READ capability, local view, Core type membership, effective
frontmatter and resolved `Implementation` projector as other reads. It neither
creates contracts nor guesses fields from names. Old producers refuse the method;
SDK callers never fall back to projecting raw frontmatter themselves. It changes
no generic Client API negotiation or persisted representation.

```cddl
contract-query-v1 = {
  0: 1,
  1: tstr,                 ; exact registered contract ID, max 1024 bytes
  2: tstr,                 ; exact resolved version, max 128 bytes
  ? 3: uint,               ; page size 1..1000 (1..128 before contract-query-order-v1), default 128
  ? 4: tstr,               ; session-bound ordinary query cursor
  ? 5: tstr,               ; CEL filter over contract fields, 1..4096 bytes
  ? 6: [+ { "field": tstr, ? "direction": "asc" / "desc" }], ; spec 11 order_by over contract fields / file.*, 1..8 terms (contract-query-order-v1; file.mtime requires contract-query-order-mtime-v1)
}
contract-query-result-v1 = {
  0: 1,
  1: query-result,
  2: [* {0: uuid, 1: [* {0: tstr, 1: data-map, 2: [* issue]}]}],
  3: hash,                 ; registered contract digest
}
```

Projection rows match query record UUIDs and order exactly. Each implementation
entry contains its type name, mapped effective fields and record-schema issues.
Nonempty issues mean inspection data, **not** a valid contract view: retaining
mapped identities lets a directory report an invalid claimant without guessing.
Strict Core `Implementation::view` still rejects those records unchanged.

Key 5 filters projections: the CEL is compiled like a record `where` (an invalid
one is `invalid_request`/`invalid_query`) and evaluated on each implementation's
mapped fields as top-level names (no types, so no defaults; `file.*` is the
record's file). Non-matching projections are dropped, then records left with none;
the page's query records are filtered to match, `total_count` is omitted, and the
cursor continues the underlying walk, so a page may hold fewer than the page size.
As a narrow exception, a filter that is strictly `has(file.mtime)` or
`!has(file.mtime)` qualifies rows in the `st_qmtime` index before pagination so
pages return full windows of known-mtime or unknown-mtime records.
Producers before key 5 refuse the envelope (`invalid_request`), never ignore it.

Key 6 orders results using the spec 11 `order_by` grammar (`{ "field": tstr, ? "direction": "asc" / "desc" }`,
1..8 terms) over contract field references and `file.*`, with the same ordering
semantics and ascending `file.path` tie-break as ordinary record queries. Contract
fields are resolved through the implementing types' field mappings; if implementing
types map an ordered contract field to different record fields, the producer
refuses with `invalid_request` / `contract_order_unsupported`. Replicas that
support key 6 and page sizes up to 1000 advertise the `contract-query-order-v1`
`hello` feature; older SDKs continue sending keys 0..5 with page size 1..128,
and newer SDKs clamp page size to 128 and refuse `orderBy` with
`upgrade_required` / `contract_query_order_unsupported` against replicas without
that feature. Ordering by `file.mtime` additionally requires the
`contract-query-order-mtime-v1` `hello` feature, which is granted only by
replicas whose store supports indexed query paging (not the hosted replica's
`LogCache`). Older producers evaluate `file.mtime` as absent/null: an `orderBy`
naming `file.mtime` silently falls back to path order (which newer SDKs refuse
with `upgrade_required` / `contract_query_order_mtime_unsupported`), and a
filter-only request whose `where` references `file.mtime` (such as
`has(file.mtime)` or `!has(file.mtime)` without an `orderBy` on `file.mtime`)
will silently return different results on older replicas because the SDK does
not parse `where` expressions; callers relying on `file.mtime` in `where` must
check that `contract-query-order-mtime-v1` was negotiated in `hello`. Producers
before key 6 refuse the envelope (`invalid_request`).

The contract/version/digest (and filter and order) are included in the ordinary
cursor fingerprint; all existing session, catalog, head and view-version
invalidation rules apply. Path-ordered pages (no `order_by`) merge pending local
edits and keep their cursor. Ordered pages (`order_by` present) do not currently
merge pending local edits into keyset continuations: while any pending local
edit exists on the replica, an ordered request whose match count exceeds `limit`
— or a full page at `limit` when pending edits leave the ordered result without
a continuation witness — refuses with `upgrade_required` /
`contract_query_cursor_required`, and consumers should fall back to an
unordered (`order_by` omitted) load on that refusal. The method selects every type implementing that exact
record contract, with a 128-implementation/128-mapping cap, a 1 MiB projection
copy budget, and a 2 MiB encoded response cap.
A valid registered contract with no implementations returns a complete empty
page; a missing contract is `not_found` / `data_contract_not_found`. Invalid
catalogs are `collection_invalid`. No cursor is fabricated for whole-scan stores:
a short fixed-type window proves completeness, but a full window without terminal
metadata refuses with `upgrade_required` / `contract_query_cursor_required`.
Readers must consume all continuations, require `complete`, keep one `as_of` and
digest, and reject missing continuations when `has_more` is true. They must not
present a prefix as a complete directory.

## 5. Writes

```cddl
; ---- submit (replica-client-api.md §5) ----
submit-params = {
  0: [+ op],             ; ops (intent.md §3), texts as tstr
  ? 1: uuid,             ; mutation ID; the SDK SHOULD always send one (UUIDv7)
  ? 2: conflict-mode,
  ? 3: tstr,             ; timezone for this write (overrides the session's)
  ? 4: bool,             ; allow_partial: split into one mutation per op (intent.md §8)
  ? 5: [+ uuid],         ; mutation IDs per op when allow_partial
  ? 6: bool,             ; dry_run: plan at the local view, capture nothing
  ? 7: include,          ; what to return in the optimistic record views
  ? 8: &( pending: 0, confirmed: 1, published: 2 ),   ; wait: return now (default), after confirmation, or after local file publication
  ? 9: level,            ; validation: single-record check level for this write (default: the collection's settings.validation)
  ? 10: source,          ; source: api (default) or external (host-mirrored disk files; requires submit-external-source-v1)
  ? 11: bstr,            ; room: checkpoint data of a live room (§15; requires room-v1)
}
submit-result = [+ receipt]     ; one per mutation (several when allow_partial)
```

1. **Capture.** The replica checks the session's capabilities against every operation
   (`policy.md` §5), then captures the mutation (`intent.md` §1):
   - the mutation ID, if the client sent none;
   - `origin`, the clock with the session or request time zone, and the seed;
   - `on_behalf`, the session's grant;
   - `source`, `api` by default, or `external` when key 10 requests `external` on a
     non-hosted `Host` session. Granted (`on_behalf`), local web, and hosted sessions
     are refused with `forbidden` / `external_source_forbidden` (policy V6 voids
     `external` entries carrying `on_behalf`). Only external-allowed ops
     (`document`, `file_put`, `file_delete`, `file_move`) are valid with
     `source = external`; API-only ops such as `create` or `update` are rejected
     with `invalid_request` / `external_op`. Replicas that support key 10 advertise
     the `submit-external-source-v1` `hello` feature on eligible sessions; clients
     fail closed (`upgrade_required` / `external_source_unsupported`) rather than
     falling back to `api` when it is absent.

   Clients never set `origin`, `clock`, `seed`, or `on_behalf`.
2. **Optimistic plan.** The replica plans the mutation at its local view, applying the
   submit-time checks (`intent.md` §6) at the write's `validation` level, or else the
   collection's `settings.validation`. Only `error` rejects a single-record issue.
   A sync tool sends `warn`: spec 04 never rejects files it carries for validity. The
   level is recorded as the mutation's `validated_at`.
   - **Rejection** returns a receipt in state `rejected` immediately.
   - **Acceptance** queues the mutation, applies it to the local view, and returns a
     receipt in state `pending` with the **optimistic results**: the affected records
     as they now read locally.
3. **Confirmation.** The append loop confirms or rejects the mutation later (§6).
   `wait: confirmed` holds the response until then, or until the request is cancelled.
   That is useful for scripts, and wrong for interactive UIs.

**Wait for files.** `wait: published` holds the response until publication is final
(`published` or `not_published`), or the receipt is rejected. This is useful when an
app immediately re-reads a file after writing it. Publication is local: a synced
replica may publish the optimistic view before log confirmation. It does not imply
confirmation at the log. A deferred publication wait is capped at five minutes; if
still unresolved then, it becomes `not_published`, and a later batch result cannot
change that final receipt. Transport holds have the same five-minute ceiling.

**Room checkpoints.** Key 11 makes the mutation a room checkpoint (§15,
`intent.md` §7). Capture sets the mutation's `room` from it.

**Idempotent resubmission.** Submitting a mutation ID the replica already knows returns
its current receipt and does nothing else. If the client never got the first response,
it simply resubmits with the same ID.

**Offline.** With no log service reachable, submits still succeed as `pending`. Status
shows the backlog (§7). Nothing about being offline is an error.

### SDK editor leases are local, not distributed locks

SDK `records.open` composes ordinary reads, observation, updates and receipts into
one shared editor draft/session per UUID/client. Its lease is a local lifetime
reference, not a replica-issued exclusive lock, token or renewable remote lease.
Writer's open/edit/autosave/conflict/recovery/release uses map to that existing
[SDK session contract](../../../docs/sdk-record-editing.md#writer-lease-mapping).

Saves explicitly use the actual full record base/revision CAS and captured
mutation identity. Unknown outcomes retain the original receipt recovery rather
than submit another mutation. Saved requires confirmed, unprotected, same-UUID
full current readback, not receipt confirmation alone. Release does not certify
save, roll back a captured write or unlock other clients. Settled CAS conflict
choices do not authorize resolving native held/unresolved records (§8).

## 6. Receipts

```cddl
; ---- receipts (replica-client-api.md §6) ----
receipt = {
  0: uuid,               ; mutation ID
  1: receipt-state,
  ? 2: seq,              ; position, when confirmed
  ? 3: status,           ; applied | merged | conflicted, when confirmed (log-entry.md §2)
  ? 4: [+ conflict],     ; when conflicted
  ? 5: [* record-view],  ; optimistic results (pending) or confirmed results (confirmed)
  ? 6: problem,          ; when rejected or unknown
  ? 7: publish-state,    ; file-backed replicas only, while pending or confirmed
  ? 9: seq,              ; relocated_from: earlier position after a lost tail (log-entry.md §3.3); key 8 reserved for preflight
}
receipt-state = &( pending: 0, confirmed: 1, rejected: 2, unknown: 3 )
publish-state = &( publishing: 0, published: 1, not_published: 2 )
```

| Method or push | Meaning |
|---|---|
| `receipt {0: uuid}` | the current receipt |
| `await {0: uuid, ? 1: timeout_ms}` | resolves when the receipt leaves `pending`, or at the timeout with the pending receipt |
| push `receipt` | sent to the submitting session at every state change of its mutations |

- **`pending` → `confirmed`** at log position `seq`, with the status. A `conflicted`
  status carries the conflicts: what the record kept, and what this mutation lost.
  The app may show them or resolve them (§8.2).
- **`pending` → `rejected`** with a problem. That happens when an S-class check fails
  at head (CAS, enforced uniqueness, an explicit path taken, a rename race, a body
  conflict) or the grant was revoked. The local view drops the mutation, and live
  queries push the correction.
- **Relocated after a lost tail** (`log-entry.md` §3.3). A confirmed mutation that
  the log service lost, and that had to be re-appended at a new position, stays
  `confirmed`. Its submitter gets a receipt push with the new `seq` and
  `relocated_from` set to the old position. In the one case where its grant was
  revoked in the meantime, it moves to `rejected` (`forbidden`, reason
  `revoked_after_loss`) with `relocated_from`.
- **`unknown`**, with `outcome_unknown`, is rare: a mutation possibly sent before the
  receipts horizon (`snapshot.md` §6).

**Local publication (`published`, key 7).** Present only on file-backed replicas
while the receipt is `pending` or `confirmed`:
- `publishing`: the store has not finished making the mutation's effects visible.
- `published`: the files hold its effects, or a later local view including them. A
  mutation requiring no file change is published immediately.
- `not_published`: final; bytes were not written because a hold or a user's edit
  prevented it, or the five-minute publication deadline elapsed.

A final publication result pushes the updated receipt. Stores that publish inside
`commit` can return the final publication state immediately. In local-only mode,
confirmed implies published; in synced mode, publication may precede confirmation.
Publication does not bypass the store's durability fence: a transport must not
acknowledge a capture or push a receipt before its preceding commits are durable.

The replica keeps receipts for at least 24 hours after they leave `pending`, and
confirmed ones for the receipts horizon.

`receipt` and `await` answer `not_found` when this replica retains no receipt
for that mutation ID that the calling session may see: the replica never took a
mutation with that ID, another grant submitted it, or its receipt is past the
retention above. A client that still holds the exact operation may submit it
again under the same ID: while the replica retains a receipt for an ID it does
not apply that ID a second time, and it refuses the ID to another grant.

### 6.1. Pending-write inventory

`list_pending {? 0: uuid cursor}` returns `{0: [* pending-mutation], ? 1: uuid next}`.
A pending-mutation is `{0: receipt, 1: time-ms captured, 2: [+ runtime-op]}`.
These are actual durable PendingRows in increasing capture order, with their original
mutation UUID, capture clock and exact runtime operations (including FileAttach).
It is not an inventory of upload references, metadata keys, holds or settled receipts.
Legacy Submit admission is unchanged; runtime operations here are recovery evidence,
not permission to submit them through the legacy API.

A current authenticated grant sees only rows submitted under that grant; Host sees
all rows in this replica. Like receipt recovery, no READ capability is required.
Each request scans at most 64 rows plus one lookahead, retaining only one source
row at a time, and returns at most 4 MiB of encoded entries;
a single entry exceeding that budget refuses `too_large / pending_inventory_budget`.
Hidden rows count toward work but their IDs/operations never enter output. Thus an
empty page can have `next`: callers must continue until `next` is absent.

The opaque UUID continuation is bound to the original live session, not a mutation
ID or authority token. At most 16 positions are retained per session for five
minutes; closing/revoking the session drops them. Unknown, expired or foreign
positions refuse `invalid_request / invalid_pending_cursor`. Restart inventory
explicitly on refusal; do not infer an empty queue. Pages are live, not an atomic
snapshot: confirmation can remove rows between pages, and subsequent captures may
appear. Continuation remembers capture order even after the preceding row settles.
This read never captures, retries, remints, confirms or publishes a mutation.

## 7. Status: "confirmed through N, plus pending"

```cddl
; ---- status (replica-client-api.md §7) ----
sync-status = {
  0: &( local-only: 0, synced: 1 ),
  1: seq,                ; confirmed_through: highest log position applied
  2: seq,                ; head_known: highest log head this replica has heard of
  3: uint,               ; pending: unconfirmed mutations
  ? 4: time-ms,          ; oldest_pending: capture time of the oldest pending mutation
  5: uint,               ; holds on this replica
  6: uint,               ; unresolved conflicts in the collection
  7: &( online: 0, connecting: 1, offline: 2 ),
  ? 8: { 0: uint, 1: uint },    ; installing: chunks done, chunks total
  9: [* incident],       ; conditions that need attention
  ? 10: resyncing,       ; present while repairing a lost tail (log-entry.md §3.3)
  ? 11: confirmed-head,  ; authoritative confirmed-prefix handover fence
  ? 12: grant-info,      ; API 1.3: this session's current role-effective grant
}
confirmed-head = {
  0: seq,               ; committed applied position
  1: hash,              ; chain at exactly position 0
  2: hash,              ; policyGeneration = ctl(seq)
  3: hash,              ; neutral confirmed resource+SEM catalogGeneration
}
applied-prefix-params = {
  0: seq,               ; requested historical handover fence
}
applied-prefix = {
  0: seq,               ; local appliedThrough (zero for local-only)
  1: seq,               ; requested handover fence, echoed
  ? 2: hash,            ; historical chain at exactly position 1, never a head hint
}
resyncing = {
  0: &( probing: 0, repairing: 1, rolling_back: 2, awaiting_control: 3 ),
  1: uint,               ; positions still to restore
}
incident = {
  0: &( upgrade_required: 0, waiting_for_key: 1, integrity: 2, access_revoked: 3,
        quota_exceeded: 4, read_only: 5, verification_mismatch: 6, voided_items: 7,
        key_inconsistent: 8, foreign_sync_tool: 9, gone: 10, lost_entries: 11,
        log_regressed: 12 ),
  ? 1: value,            ; details (counts, positions, the other tool's name)
}
```

- **`resyncing`** is present while the replica repairs a lost tail. UIs show
  "Re-syncing…". It is not an incident, and it needs no action. Resurrected mutations
  are counted there, not in `pending`.
- **`lost_entries`** reports items that could not be recovered. Details:
  `{0: author device, 1: count, 2: lowest lost seq, ? 3: [* mutation ID]}`, one
  incident per author. "Control plane" counts as an author.
- **`waiting_for_key`** blocks apply at a sealed item this device has no key for.
  While waiting, the replica reads control items ahead for a `key_grant` to itself
  (`log-entry.md` §4.2). Details, once that read-ahead has run: `{"position": seq,
  "reason": text, ? "at": seq}`. Reasons: `reading`; `no_grant` (none up to `at`);
  `grant_void` (the grant at `at` is void at its position, for example its
  recipient or signer was revoked first); `key_inconsistent`; `unusable` (the grant
  cannot supply the waiting epoch's key); `blocked` (an item at `at` that apply
  could not pass either); `limit` (the work bound). UIs show "waiting for another
  device to approve this one" for `no_grant`.
- **`log_regressed`** is non-blocking and informational. It is raised on every
  lost-tail detection, for ops. Details: `{0: from, 1: to, 2: outcome
  (repaired 0, fallback 1, pending 2)}`.

`get_status`, and `subscribe_status` (which pushes `status` on change, coalesced to at
most 4 per second), require a session with `collection.read`.

`applied_prefix` takes `{0: seq}` and returns `applied-prefix`, with the same READ
authorization. An ahead local replica returns the retained historical chain at that
exact fence. Behind, zero, unretained or ineligible evidence omits key2; storage read
failure returns `unavailable`/`prefix_unavailable`, without raw I/O details. Missing
facts or any error keep the client hosted. Never infer a fence from `asOf`,
`confirmed_through` or `head_known`. Handover uses generation identities, consistent
capture and mandatory session/readiness gates.

**What UIs show.** "Synced through N", plus "k changes waiting" when `pending > 0`.
`confirmed_through < head_known` means catching up. Holds and conflicts are counted
separately, so edits never look silently stuck. The replica handles
`waiting_for_key`, `integrity` and the others by itself where it can. Incidents tell the
UI what the user must act on (update the app, approve on another device, free space).

## 8. Holds, conflicts and device approval

### 8.1 Holds

A hold is local to one file-backed replica. A file there keeps the user's bytes and
does not propagate until resolved (`log-entry.md` §4.4). Holds are visible to every
client of that replica.

```cddl
; ---- holds (replica-client-api.md §8) ----
hold-ref = { 0: uuid, 1: hold-reason }
hold-reason = &( conflict: 0, unknown_provenance: 1, deleted_elsewhere: 2,
                 read_only: 3, editor_busy: 4, suspect_write: 5 )
hold = {
  0: uuid,               ; record or file ID
  1: path,
  2: hold-reason,
  3: time-ms,            ; since
  ? 4: tstr / blob-ref,  ; base: the last common version, when known
  5: tstr / blob-ref,    ; mine: the bytes in the file now
  ? 6: tstr / blob-ref,  ; theirs: the confirmed version (absent if deleted elsewhere)
  7: uint,               ; saves: user saves collected while held
}
```

| Method | Params | Result |
|---|---|---|
| `list_holds` | — | `[* hold]` (pushed as `holds` on change to subscribers via `subscribe_holds`) |
| `resolve_hold` | `{0: uuid, 1: &(keep_mine: 0, take_theirs: 1, use: 2, delete: 3, keep_both: 4), ? 2: tstr / uuid}` | a `receipt`: resolving submits an ordinary mutation. `keep_mine` deletes the record for a held local unlink. For a present record it is a three-way merge preferring mine, and for a file it is a replace. `take_theirs` takes the confirmed version, `use` takes the supplied document (or a completed upload's transfer ID, for a file), `delete` deletes it. `keep_both` (files, and records when wanted) writes mine as a new entry at a distinct path, `name (conflict <device> <date>).ext`, and takes theirs at the original path. **Binary files are never merged.** |

`resolve_hold` requires `records.edit`, or `records.delete` for `delete`. Keeping a local unlink also requires `records.delete`. With
`records.edit`, the resolving mutation also dismisses the record's conflicts (§8.2),
so no replica lists a conflict the hold decision settled. `<device>` in a `keep_both`
path is the host's computer name when it sets one, else the device ID's first eight
hex digits.

The room editor row remembers the displayed sides of its header choice.
When those sides still match, Keep mine and Use apply the chosen header to
the current confirmed body when the chosen body equals the base or the
confirmed body, or a live read of the room file still contains it. Otherwise
the answer submits the entire chosen document.

A header-only answer preserves the current confirmed path and never reverses a rename.
A whole-document answer at a note’s earlier displayed name returns the note to that
name, as it does without a room. One exception applies while the room row at
the missing source is waiting for the watcher to report its move or unlink.
A whole-document answer to that displaced choice uses the note’s surviving
name during this window.

Keep both also preserves the saved file as a conflict copy. If the peer
deletes the record before the answer, the marker clears and the ordinary
choice applies to the complete document. If deletion races a queued header
answer, a surviving independent saved body can still be offered against
deletion on the original ID. The replica settles the header before comparing the body. A body conflict offers the
file and confirmed text on the original record ID through the choices above.

**`suspect_write`** covers files whose provenance could not be verified: torn writes,
the first scan after an OS crash, and the rule that one "missing" observation is not
a delete. The exact rules are a `FilePlatform` concern, pending platform-specific implementation. The reasons
are listed here so apps can explain them.

### 8.2 Conflicts

Conflicts are recorded in the log and synced. They are listed on every replica until
dismissed (`snapshot.md` §3).

| Method | Result |
|---|---|
| `list_conflicts {? 0: record}` | `[* {0: uuid mutation, 1: seq, 2: conflict}]` |
| `subscribe_conflicts` | pushes `conflicts` on change |

To resolve one, the app submits an `update` with the chosen value, plus a
`conflict_dismiss` in the same mutation, or just the dismissal to accept what was kept.

### 8.3 Device approval (end-to-end collections)

The approval flow of `sealed-envelope.md` §5.3. It is offered only to the app hosting
the replica (sessions without a grant), never to granted clients.

| Method | Result |
|---|---|
| `pending_devices` | `[* {0: uuid device, 1: uuid account, 2: device-kind, ? 3: tstr sas, 4: bool exchange_ready}]`. Key 3 is the existing six-digit SAS, emitted only after the verified reveal for the current host exchange |
| `start_approval {0: uuid}` | draws `r_A` only for the current verified enrolment/commitment, then carries it through the control plane's pending-approval channel. Push `approval {0: uuid, 2: bool exchange_ready}` when the current exchange is ready, or `approval_failed {0: uuid, 1: reason}`. Legacy approval key 1 (`sas`) is optional/deprecated and never emitted/reused |
| `approve_device {0: uuid, 1: tstr sas}` | the host passes the six digits the user visually compared (nothing is typed); the replica checks them internally under current policy and appends the `key_grant`. At most 3 failures per commitment survive restart (or lost attempt state requires a fresh logged commitment). Success waits for actual log append/application/disposition |
| `reject_device {0: uuid}` | dismisses the current waiting request here, including after restart, until a fresh commitment is applied. The waiting computer renews unanswered requests automatically, so the prompt can return after renewal (normally five minutes). Cancels an unsent Allow; a sent grant cannot be revoked by Deny. Device revocation is a control-plane action |
| `account_key_setup {0: bstr .size 32 R}` | private collections with the default (password + recovery key) UX: appends the account-key `key_grant` for this account signed as the account-key device derived from `R` (owner or host session only; never over a cloud-copy session). Result: the `key_grant` mutation's `receipt`, `pending` until applied. `R` crosses only the in-process/IPC boundary and is derived and dropped |
| `account_key_unlock {0: bstr .size 32 R}` | this (enrolled, unkeyed) device unlocks with `R`: accepted for processing, result `{}`; progress by `account_key_status`. `invalid_request` if `R` is not 32 bytes; `unavailable` while local-only, installing or faulted |
| `account_key_status` | `{0: &(idle: 0, reading_ahead: 1, pending_grant: 2, keyed: 3, refused: 4), ? 1: problem}`; `refused` carries the typed refusal (`forbidden` for a revoked or wrong-account recovery device, `outcome_unknown` for an uncertain commit) with `details.reason`. No push in v1 (poll) |
| `pending_grants` | grants without an approval in an `e2e` collection: `[* {0: uuid grant, 1: tstr app ID, 2: [+ capability], ? 3: [+ path] folders, 4: tstr client fingerprint}]` (`policy.md` §5.1) |
| `approve_grant {0: uuid, 1: [+ capability], ? 2: [+ path]}` | appends the `grant_approval` with the capabilities and folders the user kept |

`exchange_ready` describes only the current challenge/reveal context, not approval or
key delivery. The approver displays its computed SAS in host-only pending output
and the local app/CLI; it is not logged in debug or telemetry. See
`device-approval.cddl` for the existing-slot allocation.

The new device's side runs in the runtime that enrols it: it displays its own SAS only
once its logged keys/commitment are checked and its reveal state is durably persisted
before sending `r_N`. The waiting computer shows “Check this code matches on your
other computer: 123 456”; the approving computer shows the same six-digit SAS with
“Only allow if this matches the code on <computer>”. The host starts the exchange
when listing requests, then offers one final Allow once the code is ready. Nothing
is typed. `mdbase device pending` shows each code and `mdbase status` shows it on
the waiting computer. Unanswered requests renew on a five-minute timer, even
without an inbox gap. It accepts only a
`key_grant` signed by the verified approver it selected, including after restart
(`sealed-envelope.md` §5.3 step 6).

## 9. Errors

```cddl
; ---- problems (replica-client-api.md §9) ----
problem = {
  0: error-code,
  1: recovery,
  2: tstr,               ; message: for developers; apps show their own text keyed on code and reason
  ? 3: tstr,             ; reason: finer cause (stable, documented per code)
  ? 4: value,            ; details
  ? 5: uint,             ; retry_after_ms
  ? 6: [* issue],        ; issues (invalid_record)
  ? 7: tstr,             ; trace_id
}
error-code = tstr
recovery = &( fix_request: 0, refresh: 1, resolve_conflict: 2, reauthorize: 3,
              repair_collection: 4, retry: 5, free_space: 6, upgrade: 7,
              resolve_outcome: 8, none: 9, contact_support: 10 )
```

**The 15 codes.** Each has exactly one recovery action.

| # | Code | Recovery | When | Reasons and details |
|---|---|---|---|---|
| 1 | `invalid_request` | `fix_request` | malformed params or ops, mutually exclusive fields, bad offsets, unsafe paths, an invalid time zone, a type-membership change or lifecycle failure caused by the request | spec code in `reason` (`duplicate_batch_path`, `type_membership_changed`, `invalid_timezone`, …); files: `digest_mismatch`, `size_mismatch`, `chunk_mismatch`, `excluded` |
| 2 | `invalid_record` | `fix_request` | a write rejected by single-record validation at level `error`, or a resource write that leaves config or types invalid | `issues` |
| 3 | `not_found` | `refresh` | no such record, file, hold, subscription, view or transfer (including an expired transfer) | `transfer_expired` |
| 4 | `conflict` | `resolve_conflict` | the current state doesn't allow this write | `revision` (CAS), `path_taken`, `duplicate_value`, `body`, `body_base_unavailable`, `renamed`; `details` holds the current revision or path |
| 5 | `unauthenticated` | `reauthorize` | no or expired session, or a grant revoked during the session | — |
| 6 | `forbidden` | `reauthorize` | the grant lacks the capability, or the member's role doesn't allow it | `details.capability` |
| 7 | `collection_invalid` | `repair_collection` | the catalog can't be loaded, so writes can't be planned | `issues` of the config and type files |
| 8 | `unavailable` | `retry` | the replica is starting, moving its lease, its renewable grant lease has lapsed, or it is not reachable (no route, relay down, no device online in an end-to-end collection) | `grant_lease_expired`; `retry_after_ms` |
| 9 | `rate_limited` | `retry` | the session is over its request or presence limits | `retry_after_ms` |
| 10 | `quota_exceeded` | `free_space` | the collection is over its storage quota; new content can't be confirmed | — |
| 11 | `too_large` | `fix_request` | a request, op count, presence state or file over its limit | `details.limit` |
| 12 | `upgrade_required` | `upgrade` | the client's API version is unsupported, or the replica cannot write this collection (semantics ratchet, unknown format) | `details.min_version` |
| 13 | `outcome_unknown` | `resolve_outcome` | a mutation's outcome can't be determined (`snapshot.md` §6) | re-read the records and decide |
| 14 | `cancelled` | `none` | the client cancelled the request | — |
| 15 | `internal` | `contact_support` | a bug; the request may be retried once | `trace_id` |

**Mapping from spec codes.** Spec diagnostics (spec 04, 12) keep their codes inside
`reason` and `issues`:
- `path_conflict` → `conflict` / `path_taken`;
- `concurrent_modification` → `conflict` / `revision`, `body` or `body_base_unavailable`;
- `duplicate_value` (enforced) → `conflict` / `duplicate_value`;
- schema issues → `invalid_record`;
- request-tier codes → `invalid_request` with the spec code as `reason`.

**Mapping from log service codes** (`log-service-api.md` §10). Apps never see these.
The replica absorbs most of them, as status or retries. The rest surface as:
- `quota_exceeded` → the `quota_exceeded` incident, plus that code on `wait: confirmed`
  submits;
- `gone` and `forbidden` (this device revoked) → incidents, plus `unavailable` for new
  sessions;
- `upgrade_required` → `upgrade_required`.

**Not errors any more:**

| Old | Now |
|---|---|
| offline, `connector_busy` | the submit is accepted as `pending`; status shows it |
| `generation_expired`, `fresh_request_required`, `change_cursor_reset` | `reset` in feeds and subscriptions |
| `file_index_warming` | `complete: false` |
| `cursor_capacity_exhausted` | cursors are local view versions with no server capacity |
| a held record | `record-state.hold`, and the holds list |

## 10. Files: handles, streams, progress and materialization

Non-record files (images, audio, video, PDFs, other files; `intent.md` §3.7) are
handled through **file handles and streams**. Apps never see:
- blob parts;
- keyed addresses;
- encryption;
- which transport carries the bytes.

The replica does all of that: it stages, hashes, seals, uploads, fetches, verifies and
reports progress.

### 10.1 File views

`content_profile` (SDK `contentProfile`) is optional metadata derived from the
actual persisted FileRow kind and content representation, never from the path,
media class or extension. It distinguishes ordinary file blobs and attachment-v1
content from unindexed Markdown in either representation. An absent value means
unknown (including older replicas); clients must not infer a default. Older SDKs
ignore this optional field. The SDK also treats an unknown future key10 enum
variant as absent without losing the FileView; malformed profile values and
invalid/unknown required fields still fail decoding. This fallback is specific
to this optional profile, not a change to general codec compatibility.

`mtime` is optional persisted producer metadata from native upload commit's
writing-device capture clock. Old/absent values remain absent, not inferred from
sequence or local filesystem stat. Replay, snapshots and captured upload recovery
preserve the original value; metadata-only moves do not retimestamp the bytes.

```cddl
; ---- files (replica-client-api.md §10) ----
file-view = {
  0: uuid,               ; file ID: the stable machine identity
  1: path,               ; human-readable path, suitable for Markdown links
  2: uint,               ; size
  3: hash,               ; content digest (SHA-256) = revision for CAS
  4: media-class,        ; from the extension; never a trusted content type
  5: file-state,
  6: seq,                ; confirmed_seq: last log position that changed it
  ? 7: hold-ref,
  ? 8: int,              ; mtime: writing-device commit/capture clock, milliseconds
  ? 9: tstr,             ; IANA media type from the extension (Core paths::media_type); absent when unknown; never sniffed
  ? 10: file-content-profile,
}
file-content-profile = &(
  ordinary_blob: 0,
  ordinary_attachment_v1: 1,
  unindexed_markdown_blob: 2,
  unindexed_markdown_attachment_v1: 3,
)
file-state = &(
  materialized: 0,       ; the bytes are on this device
  remote: 1,             ; included in the collection, not kept on this device; fetched on demand
  fetching: 2,
  pending_upload: 3,     ; a local add or replace not yet confirmed
)
```

| Method | Params | Result | Capability |
|---|---|---|---|
| `list_files` | `{? 0: path folder, ? 1: [media-class], ? 2: cursor, ? 3: limit}` | `{0: [file-view], ? 1: cursor, 2: complete}` | `collection.read` (within `file_folders`) |
| `get_file` | `{0: uuid / path}` | `file-view` | `collection.read` |

File lists are ordered by path after applying the grant, folder and media filters.
When a positive limit is reached, the replica returns `complete: false` and a
session-bound cursor. Repeat the same selection with that cursor until a short
(possibly empty) terminal page returns `complete: true` without a cursor.
Earlier runtimes could mark a full page complete without a cursor. Clients
should stop and flag that the inventory may be truncated in this case.

File changes appear in the change feed (§4) like record changes. Move and delete go
through `submit` (`file_move` with optional `update_refs`, `file_delete`), with the
file's digest as `if_revision` when the app wants CAS.

### 10.2 Transfers

**Upload** is a resumable, client-identified transfer into the replica. The replica
then turns it into blob parts in the log service.

```cddl
open-upload-params = {
  0: uuid,               ; transfer ID, chosen by the client: opening is retry-safe
  1: path,
  2: uint,               ; size: exact
  ? 3: hash,             ; digest: the client's SHA-256 commitment, verified at commit
  ? 4: uuid,             ; file ID to replace (absent = new file)
  ? 5: hash,             ; if_revision (CAS on replace)
  ? 6: uuid,             ; mutation ID for the resulting file_put
}
open-upload-result = {
  0: uuid,               ; transfer ID
  1: uint,               ; chunk_size: 1 MiB
  2: [* uint],           ; received: chunk indexes already held (resume)
  3: time-ms,            ; expires_at: 24 hours after the last activity
  ? 4: uuid,             ; file_id: natively minted CREATE identity (API 1.1)
}
upload-chunk-params  = { 0: uuid, 1: uint, 2: bstr }      ; transfer, index, bytes (exactly chunk_size except the last)
upload-chunk-result  = { 0: uint }                        ; chunks received
commit-upload-params = { 0: uuid }
commit-upload-result = receipt                            ; for the file_put mutation
abort-upload-params  = { 0: uuid }
```

API 1.1 upload producers return `file_id` in `open-upload-result`; CREATE never
accepts a caller-selected file identity. The optional wire slot preserves API 1.0
responses; newer SDK uploads refuse absent identity before transmitting file bytes,
never substituting a post-confirmation path lookup. `FilesApi.upload` returns a
Write-compatible `FileWrite` with the original native `fileId`. The `file_id` input
continues to mean replacement only; it is not a CREATE identity parameter.

**Replace.** `open_upload` with both `file_id` and `if_revision` replaces the content
of a live Ordinary File, keeping its ID. Only one of them is `invalid_request`
(`attachment_replace_requires_revision`). The session needs `records.edit`, plus the
grant's folder scope for the path. `path` must be the file's current path
(`conflict`, `attachment_replace_target_changed`). `if_revision` must be its current
whole-plaintext digest (`conflict`, reason `revision`). A file with a pending local
change is `conflict` (`attachment_replace_pending`). These checks run at open, at
every staging boundary and at capture. The captured `file_attach` carries
`if_revision`, so the log order enforces the same CAS. The encrypted resume journal
binds the replacement (file and original `if_revision`; create journals keep their
original bytes), and a cold resume whose request does not restate it exactly is
`conflict`, `attachment_upload_scope_changed`. Without `file_id`, an
occupied destination is `conflict`, reason `attachment_destination_exists`.

1. **Open and send.** `open_upload`, then `upload_chunk` in any order. A retried chunk
   must carry the same bytes; different bytes are `invalid_request`.
2. **Commit.** `commit_upload` checks the size, the digest commitment, the grant
   (including `file_folders`), the path, the inclusion policy and quota. It then
   captures a `file_put` mutation and returns its receipt as `pending`.
3. **Upload to the log service in the background.** The replica seals the parts and
   uploads them, skipping parts that already exist (deduplication). It appends the
   mutation only once every part is stored. **Confirmed therefore means the bytes are
   durable in the collection.**
4. **Restarts.** Transfer state is durable in the replica's store. A transfer survives
   a replica restart until it expires, and `open_upload` with the same ID reports the
   chunks already received.

**Download** streams a pinned revision:

| Method | Params | Result |
|---|---|---|
| `read_file` | `{0: uuid / path, ? 1: [offset, length], ? 2: hash revision}` | `{0: uint stream ID, 1: file-view}`, then `file-chunk` pushes |
| `ack_chunks` | `{0: stream ID, 1: uint offset}` | flow control: the replica keeps at most 8 MiB unacknowledged |
| `cancel_stream` | `{0: stream ID}` | idempotent cancellation of this session's matching stream only |
| `fetch_file` | `{0: uuid}` | materializes a remote file on this device (§10.3); progress pushes |

```cddl
file-chunk = {
  0: uint,               ; stream ID
  1: uint,               ; offset
  2: bstr,               ; bytes (≤ 1 MiB)
  3: bool,               ; last: when true, the whole-file digest has been verified
}
transfer-progress = {
  0: uuid / uint,        ; transfer ID (upload) or stream ID (download)
  1: &( receiving: 0, sealing: 1, uploading: 2, appending: 3, confirmed: 4,
        fetching: 5, streaming: 6, done: 7 ),
  2: uint,               ; bytes done
  3: uint,               ; bytes total
}
file-stream-failed = {   ; push, only with the granted `file-stream-failure-v1`
  0: uint,               ; stream ID
  1: problem,            ; why; no `last` chunk will follow
}
```

- **Failure.** A read that cannot complete ends its stream, not the session. With
  `file-stream-failure-v1` granted, the replica releases the stream and sends
  `file-stream-failed`; it may overtake the `read_file` response, and other operations
  are unaffected. Without the feature it closes the session with `closed`, because such
  a client would otherwise wait forever for a `last` chunk.
- **Pinning.** A download reads one blob for its whole life. A concurrent replacement
  doesn't disturb it: blobs are immutable, and GC keeps replaced blobs until the
  horizon.
- **Remote files.** For a file that isn't on this device, the replica fetches its parts
  from the log service (direct transfer, `log-service-api.md` §6), decrypting and
  streaming them as they arrive.
- **Verification.** Each part is authenticated by the AEAD. The whole-file digest is
  checked before the chunk marked `last` is sent. A consumer that must not act on
  unverified bytes waits for `last`. A digest failure ends the stream with `internal`
  and records an incident (`sealed-envelope.md` §4.2).
- **Unindexed Blob Markdown.** `read_file` (SDK `download`/`downloadStream`)
  also reads `unindexed_markdown_blob` as its exact full Markdown source. Only
  authenticated file kind plus content profile selects this path; extension,
  media, size and app input do not. No range, or exactly `[0, size]`, is accepted;
  other ranges fail with `invalid_request`, reason `unindexed_full_read_required`.
  `last` additionally requires the native source reader's complete count, whole
  hash and UTF-8 validation. Invalid UTF-8 ends without `last`.
  Chunks preceding `last` are provisional.
  Both AttachmentV1 profiles retain the existing attachment reader and ranges;
  ordinary Blob support and direct attachment-only APIs are unchanged. Metadata
  lookup/listing does not fetch or accumulate source bytes. The narrow Blob-only
  lease-bound plaintext-part staging and its qualification gates are specified in
  [unindexed-blob-read-custody.md](unindexed-blob-read-custody.md); this adds no
  edit/save semantics and does not change AttachmentV1 region ownership.
- **Convenience reads.** Clients cap `bytes`-returning helpers at 64 MiB, as today's
  SDK does. Larger files use streams.
- **Thin clients never write to object storage directly.** Sealing needs the collection
  key, so every byte goes through a replica. For web apps on a cloud-copy collection,
  that replica is the hosted one.

**SDK shape** (TS, informative), keeping today's facade:
- `files.upload(path, blob, {signal, onProgress, transferId, ifRevision})`;
- `files.uploadStream(path, {size, contentDigest, stream})`;
- `files.list({folder})`;
- `files.downloadStream(file, {signal, onProgress})`;
- `files.move(file, to, {updateRefs})`;
- `files.delete(file)`.

All of them are backed by the methods above.

### 10.3 Inclusion and materialization

Three policies stay independent (Connect `docs/files.md`, "Replication and selective
sync"):

1. **Namespace safety** is mandatory, applied by the core (`intent.md` §3.7), and
   never configurable.
2. **Inclusion** is collection-wide and in the log: which media classes and folders
   are synchronized at all, and an optional size cap. It is set by a `sync_settings`
   mutation (`definitions.manage`), and reported by `describe`.
3. **Device materialization** is per device, never in the log: which included files
   this device keeps on disk. It has no effect on authority or on other devices.

```cddl
materialization = {
  0: &( all: 0, on_demand: 1 ),   ; mode: download everything included, or fetch on demand
  ? 1: [* path],         ; pinned folders: always materialized under on_demand
  ? 2: [* media-class],  ; classes always materialized under on_demand
  ? 3: uint,             ; max_size: under all, larger files stay remote
}
```

| Method | Params | Who |
|---|---|---|
| `get_materialization` | — | any session |
| `set_materialization` | `materialization` | the hosting app only (no grant) |
| `fetch_file` | `{0: uuid}` | `collection.read` |
| `evict_file` | `{0: uuid}` | the hosting app only. It drops the local copy of a confirmed, unheld file and leaves it `remote` |

Native attachment CREATE uses one session-derived context for actual device Host
or Grant subjects. `start_attachment_create` returns the original native UUID and
mutation from the existing bounded positional-source writer; it does not perform
an identity lookup after confirmation. Host has no synthetic `on_behalf` grant.
Current CREATE/device/key/folder/health and collection/wake/store-generation/epoch
checks precede source/object work and capture. The existing hosted source/region
entry points remain HOSTED+Grant-only. Existing Grant V1 encrypted resume bytes
are unchanged. The same bounded codec supports a distinct tagged Host V2 owner
(device/account/transfer) and purpose, not a placeholder grant; see the
resume owner formats in the source.
This source seam may read its first chunk at start: it is not the streamed wire
`open_upload` producer. Native region start/resume now returns the original
(mutation, file) identity before input; device Host/Grant and hosted wrappers use
one writer/journal/rehash/commit implementation. Host resume authenticates its real
device/account owner, rebuilds the committed digest prefix after reopen, and keeps
the same native UUID. Hosted entry points still refuse device profiles and wipe
supplied regions on boundary failures. ClientApi open/chunk/abort now uses this
same leased backing: open returns the original UUID before input, 1MiB fragments
assemble in one bounded 8MiB window, and native authenticated LS staging must pass
its object probe and known encrypted-journal PUT before committed progress. Packet
acceptance is tentative RAM progress, not durability. Commit now drives the same
manifest/probe/capture loop (including empty files) and answers only with the
actual native receipt. Frames holds original upload/commit request IDs across
native backpressure, with at most four 1MiB fragment bodies in total (matching the
SDK's four concurrent requests). Held bodies are wiped on cancel, close or
completion; timeout reports unknown outcome, never a fabricated receipt. Within-
window out-of-order/retry and cross-window deferral are tested. Reconnect/restart
delivery of the authenticated checkpoint and end-to-end package/runtime
qualification remain unfinished; this is not qualified upload delivery. Native
ClientApi uploads persist only an opaque journal reference, scoped to the actual
HostV2/GrantV1 owner+transfer, after known journal PUT and settled local store
commit. Unknown local durability fences the instance; close retains the pointer
and explicit abort retires it. Stored-transfer open now defers its original RPC
while native authenticated LS fetches the bounded encrypted journal and rehashes
its committed prefix in the same exact region lease. Only then does it return the
original native UUID and committed fragment indexes; tentative RAM ACKs are not
resumed. Journal/chunk tamper and stale scopes refuse and wipe. Fresh wire open
also waits for known encrypted zero-prefix journal and local-pointer commits
before exposing identity or accepting file bytes. Zero-prefix cold restart keeps
the original UUID and expiry, including empty files; it claims no committed
chunks. Already-captured recovery authenticates the original journal and requires
its exact owner-scoped opaque reference coupled to the actual FileAttach capture
transaction, then reads the actual native receipt. A marker, journal, or file row
alone cannot certify an outcome. Same-session retries and cold opens keep the
original UUID/expiry; captured recovery neither creates a writer nor rehashes or
uploads the payload. Pending/rejected outcomes remain those actual outcomes.
Captured cleanup preserves recovery references and cannot withdraw the write or
release a successor read lease. Ordinary CREATE still requires an absent
destination. Full package/runtime qualification remains unfinished.

The shared native attachment read pin accepts active, keyed member devices of
kind desktop/mobile/app-runtime/CLI, including viewers without write authority,
or an actual cloud-copy hosted profile. Escrow/recovery, key-only and local-only
profiles do not serve attachment bytes. Pins bind the collection, wake and store
generation; current READ/folder/health checks precede input and output. Hosted
transports must additionally preserve live Noise/admission checks. The existing
hosted native API remains HOSTED-only and delegates to this same reader.

Replica owns one ephemeral read driver and leased region. ClientApi read/ACK/cancel
and the hosted engine's existing bounded object callbacks use this same state;
the hosted engine no longer owns a separate reader or backing. Pin capture precedes
region allocation. Close/revocation cleanup and idle expiry release the exact
lease; transport retirement scrubs pending ciphertext and invalidates old object tickets.
Device reads issue one native-ticket-bound `GetObject` at a time through the existing
authenticated LS capture/decode path. Each reply is at most one sealed chunk, checked
against its pinned size/address, then authenticated in the same leased region; the
transport copy is zeroized. The shared driver emits one bounded typed `file-chunk`
per push drain; the canonical frame encoder zeroizes its temporary plaintext copy.
Queued unsent frames are zeroizing and tagged with their native stream ID so scoped
cancellation can purge them without decoding or copying plaintext. ACK credit gates
both output and the next object read. Hosted reads retain their direct bounded R2
callbacks and live transport admission rather than issuing duplicate device LS calls.
Source-level device RPC/LS/frame tests do not establish complete SDK/native package
or runtime qualification; those remain separate end-to-end checks.

`fetch_file` checks the session's current `collection.read` grant and file-folder
scope before checking device storage support. It admits a request to the existing
attachment reconciliation/materialization driver, not a completed disk publish;
repeat requests reuse the same queued or in-flight fetch. Its current implementation
supports attachment-v1 files on synced device stores that materialize attachments.
Other stores return `unavailable` / `file_materialization_unsupported`; other file
content profiles return `upgrade_required` / `attachment_required`. An external-edit
or hold fence returns `unavailable` / `file_materialization_fenced`. A terminal native
fetch failure is returned unchanged, without restarting that content's fetch.

`evict_file` is host-only and reuses conditional unlink of the materializer's
tracked copy. Held/external-edit-fenced files are refused; changed or locked bytes
are preserved with `conflict` / `file_eviction_drift`. A prior shown path now owned
by another confirmed entity is never unlinked. The confirmed file and collection
log remain unchanged. The remote state is persisted before unlink; the shown marker
is retained until success, so interrupted eviction can be reconciled or retried.
Unknown persistence/unlink outcomes require reopening the instance, not an invented
successful eviction. In-flight fetches are cancelled and late replies cannot publish.
The existing default `all` policy may refetch after reopen or later reconciliation;
eviction does not introduce a persistent on-demand policy.

- **Records and resources are always materialized** on a file-backed replica.
- **What a remote file looks like on disk** (absent, or an OS placeholder through
  Windows Cloud Files or a macOS File Provider) is a `FilePlatform` matter, pending
  platform-specific implementation.
- **The default mode per platform** (desktop: everything; mobile: on demand?) is a
  product decision (`open-questions.md` Q27).
- **Deletions are not inferred from absence.** Changing the mode never deletes
  anything from the collection. A remote file's absence on disk is never ingested as a
  delete.
- **The hosted replica** keeps nothing locally: it serves file bytes straight from the
  log service.

## 11. Presence

Presence says who has a record open and what they are doing there. It is never
an exclusive editing or write permit, and it never touches the log or the
local store. Writer's local editor lease flow does not require it.

A producer that implements this section admits the hello marker `presence-v1`.
The earlier marker `presence` named a producer whose methods returned
`not_yet("presence")`; no producer admits it any more.

The hosted replica does not implement this section yet. It reaches the log
service by unary requests and has no connection for a stream membership to
belong to, so it could show its clients only each other. It does not admit the
marker, and the five methods return `unavailable` with reason `not_implemented`.

Presence uses the ephemeral per-record streams of the log service
(`log-service-api.md` §8, purpose 1). Thin clients have no keys, so the replica
relays for them.

| Method | Params | Notes |
|---|---|---|
| `presence_join` | `{0: uuid record, 1: value state}` | `state` ≤ 4 KiB: "viewing", "editing", a cursor. Joining again replaces the state |
| `presence_update` | `{0: uuid, 1: value}` | the session must have joined. Updates faster than 10 per second per record coalesce to the latest |
| `presence_leave` | `{0: uuid}` | also on session close |
| `subscribe_presence` | `{0: uuid record}` | pushes `presence {0: record, 1: [* peer]}` now and on every change |
| `unsubscribe_presence` | `{0: uuid record}` | also on session close |

```cddl
peer = {
  0: bstr .size 16,      ; session: an opaque pseudonym, new for every join
  ? 1: uuid,             ; account (display names come from the control plane)
  ? 2: tstr,             ; app ID: a label, not an authority
  3: value,              ; state
  4: time-ms,            ; last_seen (the receiving replica's clock)
}
```

All five methods require `collection.read`. A session's own entry is not in the
list it is pushed. One replica serves at most 16 records with presence at a time
and at most 16 joined sessions per record; past either, the call fails with
`rate_limited`.

**Liveness is the transport's, not a timer's.** Nothing in presence is sent
periodically, and no peer expires on a clock. A peer is present from the message
that announces it until one of:

- its replica says it left (a later message without it);
- its device leaves the stream, which the log service reports when the device
  says so or its connection closes (`log-service-api.md` §8.2);
- this replica's own stream connection ends, which empties every list until it
  has rejoined.

A hidden app that suspends its log connection therefore drops out, and comes
back when it is shown again.

**Between replicas.** The replica keeps one stream joined for each record that
has a joined or subscribed session, and seals what it sends under the current
epoch key (`sealed-envelope.md` §9):

```cddl
presence-msg = {
  0: 1,                      ; format version; a receiver ignores any other
  1: [* bstr .size 16],      ; roster: every session of the sending replica joined on this record
  2: [* presence-entry],     ; the state of some of them
}
presence-entry = {
  0: bstr .size 16,          ; session pseudonym, one of the roster
  ? 1: uuid,                 ; grant, when the session is a granted client
  ? 2: tstr,                 ; app ID
  3: value,                  ; state
}
```

- A replica sends a message when one of its sessions joins, updates or leaves,
  and sends every entry again when another device joins the stream. It sends at
  most one message per record per 100 ms; entries that do not fit one message
  follow in the next.
- A replica that is the only member of a stream sends nothing. It knows the
  members from the join reply and the `joined` and `left` events, which the
  service never drops. Someone working alone costs the service one join.
- Stream calls travel on the connection the membership belongs to. The host
  tells the replica when that connection comes and goes; the replica joins its
  streams again each time it comes back.
- A host may hand the replica the answer to a call after pushes that followed
  it on the connection. From the moment it asks to join, the replica keeps
  the stream's membership events and messages, and applies the events on top
  of the join's answer. A message from a device it had not counted as joined
  counts that device in.
- A join the service refuses for what the device is (`forbidden`, or any error
  that is not `rate_limited` or `unavailable`) is not repeated on that
  connection. A join that is rate limited, or gets no answer, is repeated after
  the service's delay or 5 s, doubling to at most 5 minutes.
- A receiver replaces what it holds for the sending device: sessions missing
  from the roster are gone, and each entry replaces that session's state. The
  roster makes every message a correction, so a lost message is repaired by the
  next one from that device.
- The receiver, not the sender, names the account: the grant's granting member
  when the entry carries a grant it knows, else the sending device's account,
  both from its own confirmed policy. The app ID of a granted session likewise
  comes from the grant.
- After a rekey the stream ID changes; the replica joins the new stream and
  announces its sessions there.

Selections SHOULD use positions relative to text, for example Yjs relative
positions once rooms exist, not absolute offsets (ADR 0015).

## 12. Transports

### 12.1 In-process (plugins sharing a runtime)

The shared runtime is one instance per app process. Plugins call
`runtime.connect(options)` and get a port that exchanges the same frames as JS
values, with no encoding:
- data maps are `Map`s;
- 64-bit integers outside ±2^53 are `bigint`;
- byte strings are `Uint8Array`.

The hosting plugin connects without a grant. Another plugin that attaches as a client
of the host (version skew, §13) uses the same port.

### 12.2 Local IPC (the desktop daemon)

- **Endpoint:**
  - Linux: a Unix domain socket at `$XDG_RUNTIME_DIR/mdbase/replica.sock`;
  - macOS: `~/Library/Application Support/mdbase/replica.sock`;
  - Windows: the named pipe `\\.\pipe\mdbase-replica-<user SID>`.
- **Access.** The socket is accessible only to the user. The pipe has an ACL for the
  user's SID only.
- **Framing.** `u32be(length) ‖ mdb-cbor frame`, at most 16 MiB per frame.
- **Authentication** uses the same Noise handshake as remote clients (§12.3), with the
  daemon's replica Noise key, so a local app proves its grant exactly as a remote one
  does. One collection per session; a daemon serving several collections multiplexes
  them by the collection ID in the prologue.

### 12.3 Remote: a Noise session through the relay

Thin clients (web apps, MCP, remote CLIs) reach a replica through mdbase's relay. That
is either an online device replica (in an end-to-end collection) or the hosted replica
(cloud copy). The control plane's routing endpoint lists the available targets for the
collection, with each target's device ID and Noise public key from its `device-enrol`
policy item.

- **Protocol:** `Noise_IK_25519_ChaChaPoly_SHA256` (the Noise Protocol Framework,
  revision 34).
  - The initiator is the client. Its static key is the grant's `client_pk`.
  - The responder is the replica. Its static key is its enrolled `noise_pk`.
  - IK gives mutual authentication with one round trip. The client already knows the
    responder's key from the control plane, the way WireGuard uses it.
- **Prologue:** `"mdbase/v1/client" ‖ collection ‖ grant ID ‖ target device ID`.
  That binds the session to one collection, grant and target.
- **First messages.** The first handshake message's payload is the `hello` request.
  The responder's handshake payload is its response.
- **Authorization.** The replica accepts the session only if an active grant in its
  confirmed policy has this `client_pk` and grant ID.
- **Frames** are `u32be(length) ‖ mdb-cbor frame`, carried across Noise transport
  messages of at most 65,535 bytes.
- **Lifetime.** Sessions end after 24 hours, or 2^30 messages, whichever comes first.
  The client then reconnects with a new handshake. A grant revocation closes them
  immediately (`policy.md` §7).
  A renewable local grant lease lapse instead refuses `hello` and closes existing
  sessions with `unavailable`, reason `grant_lease_expired`, recovery `retry`, and
  `retry_after_ms: 1000`. It is not revoked consent. Pending approval, local denial,
  unknown grants and account/key mismatches retain their precise terminal reasons.
  Relay pipes carry the same lapse reason with existing close code 4000; terminal
  local consent refusals use existing 4403. N-1 SDK (beta.151) decodes the ordinary
  Problem as retryable; it treats an unknown 4000 reason as `unavailable` /
  `pipe_closed` and reconnects, while 4403 remains terminal `forbidden`.
  The native daemon acknowledges a control-plane feed snapshot as `policy_applied`
  only after persisting its grants and cursor together and completing session
  rechecks. A failed save (including failure after rename) clears all serving
  leases and keeps the in-memory cursor at the last successful commit. Identical
  redelivery retries persistence; storage recovery needs no restart. A duplicate
  of an already durable cursor is an ACK retry, not a lease renewal.
- **The relay** is a dumb pipe. It pairs the client's connection with the target
  replica's relay connection by session ID, and forwards opaque Noise messages. It
  sees who connects to which replica, sizes and timing, never content.
- **The hosted replica** terminates the same Noise sessions directly over a WebSocket.
  TLS is underneath on every hop.

**Keys for web apps.** A browser app generates its static key at installation and
keeps it in IndexedDB as a non-extractable key where the platform allows. Otherwise it
keeps the raw key in storage scoped to the app's origin. Its public key is registered
in the grant at consent time.

**Size for thin clients.** A thin client needs only Noise, X25519, ChaCha20-Poly1305,
SHA-256 and a strict `mdb-cbor/1` codec. That is a few tens of KiB of JS. It does not
need the WASM core.

### 12.4 Operator-paired browser (self-hosted)

This transport is separate from managed IPC and relay sessions. The operator
chooses a single collection and exact HTTPS UI origins. The browser connects
to a different, explicitly selected backend. Neither the UI publisher nor a
relay proxies the frames. The following transport bindings are distinct:

- **Pinned WebTransport.** An invitation identifies one literal private IPv4
  address, UDP port and SHA-256 hash of the DER leaf certificate. The browser
  requires this hash in `serverCertificateHashes`; it is not part of the
  CONNECT URL. End-to-end TLS 1.3 terminates on the host. A session targets one
  exact path and one allowed browser Origin, and uses one bidirectional stream.
  Each application message below is wrapped in `u32be(byte_length) ‖ bytes`;
  text messages are ASCII, and replica records retain the inner frame prefix.
  No application datagrams, additional streams or redirects are used.
- **WSS gateway.** A bare HTTPS backend origin selects the existing WebSocket
  binding. A trusted private TLS terminator forwards only the two endpoints to
  the loopback listener, preserving `Origin`. One application message is one
  WebSocket message; there is no outer stream-length prefix.

- `/_mdbase/pair`: the first text message is an eight-digit, single-use code.
  A successful WSS redemption returns one text message (a 32-byte random
  browser secret as lowercase hex) and closes. The pinned binding returns
  the bounded ASCII message `WTP1.<secret>.<first-slot>.<pin0>...<pin31>`.
  A slot is a canonical nonnegative decimal number counting twelve-day periods
  since the Unix epoch. Each pin is a distinct SHA-256 DER leaf certificate
  hash (64 lowercase hex digits), in ascending slot order. The enrollment
  connection verifies only the original invitation pin; the authenticated
  calendar authorizes its successor certificates **only at the same endpoint**.
  The host finishes the response stream. After reading exactly one complete
  response and its FIN, the browser closes the session. The host allows up to
  five seconds for this before closing it itself: a session-close capsule must
  not race the reply's FIN on the browser's receive path.
  Calendar material is never supplied by an unauthenticated refresh, redirect
  or a new invitation. An expired calendar requires explicit re-enrollment.
  The code and resulting authorization are scoped to the collection and UI origin.
- `/_mdbase/replica`: the first text message is the browser secret. Subsequent
  messages are binary, each containing exactly one `u32be(length) ‖ frame`
  record (§12.2), beginning with the ordinary replica `hello`. The existing
  version and feature negotiation applies. No Connect grant, Noise identity,
  task-specific method, cookie or URL credential is required.
- Policy close `1008` means authorization was refused. Ordinary transport
  loss or an unavailable credential database is not a revocation signal;
  those likewise close the session without granting access. Never fall back to a different transport,
  app identity or server. See the [operator guide](../self-hosted.md) for
  storage, revocation, scope and recovery.
- The direct SDK reports the local reason `browser_unsupported` with
  `unavailable` when WebTransport is absent or ignores the certificate-hash
  option. No stream is opened and no credential is sent. A network or TLS
  failure leaves the specific cause to the browser. The app can point users
  to its site’s local-network permission settings while preserving the grant.
- `pairDirect` reports the local reason `code_not_sent` with `unavailable`
  when the pairing connection failed before the code left the browser. The
  code is unused, so the app can ask for the same code again. A pairing
  `unavailable` without that reason may have been redeemed.
- The server holds one deadline of ten seconds from accepting a connection to
  receiving its code or credential. Only a submitted candidate counts against
  the code's five attempts; a peer that closes or times out first does not.

## 13. Versioning and the version-skew rule

**API versions.**
- `hello` negotiates the highest common version.
- A replica serves its current minor and the two previous minors of its major
  (`00-overview.md` §6.4); 1.4 also retains 1.0 and 1.1 for published clients
  that offer nothing newer.
- New methods, push types and optional fields are minor changes. Clients ignore unknown
  push types and unknown fields.
- Removing or changing behaviour is a major change, shipped with one release that
  serves both majors.

**Shared runtimes in one app process.** Each plugin embeds a
byte-identical, versioned runtime build. At load:

1. **Registration.** The runtime registers itself on a well-known global,
   `globalThis.__mdbase_runtime__`, keyed by runtime ABI major. It records its runtime
   version, its `sem`, the API versions it serves, and its instance.
2. **The first runtime per collection hosts**, by taking the folder lease (a
   `FilePlatform` matter, pending platform-specific implementation), if its `sem.major` is at least the log's
   ratchet. Otherwise it attaches as a client: to the desktop daemon if there is one,
   or else it reports `upgrade_required` to its plugin.
3. **A later runtime that is newer** (a higher `sem`, or the same `sem` and a higher
   runtime version) asks the host for a **handoff**:
   1. the host finishes any in-flight append;
   2. it flushes its store and releases the lease;
   3. the newer runtime opens as host;
   4. the old runtime re-attaches as a client of the new host, as long as the new host
      serves its API version. Otherwise its plugin gets `upgrade_required`.

   Pending mutations survive the handoff, because they are in the store, not in
   memory.
4. **A later runtime that is older, or equal**, attaches as a client of the current
   host.
5. **There is never more than one host per collection per device.** The lease enforces
   it.

**The rule in one line:** a host older than the log's semantics major, or older than a
runtime that is present, attaches as a client instead of hosting.

## 14. Editor fence callbacks

A synced, file-backed replica whose store publishes immediately can negotiate `fence` with the session of its
hosting app, including the daemon's approved localhost link. A report replaces
that session's set of open record paths. Other files in a mixed report, including
type definitions, keep their ordinary publication and ingest behavior. If another
session holds any reported record path, the replica refuses the entire report and
preserves the previous claims. A failed report also preserves outstanding callbacks. Closing the session releases its claims.

| Direction | Message | Meaning |
|---|---|---|
| client → replica | `fence_report {0: [* {0: path, 1: bool dirty, 2: hash buffer}]}` | the files open in editors, sent on open, close, dirty change, and after each editor save |
| replica → client | request `fence_apply {0: path, 1: hash base, 2: [+ [uint, uint, tstr]] edits, 3: hash expected}` | apply these edits (Unicode scalar offsets, as `body_edits`, over the whole document) to the buffer whose content hashes to `base`, giving `expected` |
| client → replica | result `{0: &(applied: 0, not_open: 1, buffer_changed: 2), ? 1: tstr buffer}` | `buffer_changed` returns the current buffer, for a merge and retry, or a wait for the editor to save |

A report claims only record paths the store mirrors. If inclusion changes to
exclude a held path, the claim ends and ordinary publication decides its receipts.
Every report that names a path revokes any earlier `not_open` for it. It offers
a failed or timed-out request again. An unanswered request stays in flight,
and an overlap continues to wait for the file.

A change from text to text at a held record path goes to its editor, one
request at a time. A removal or move uses the ordinary conditional file
operation against the last verified file and ends the source claim. A move
destination follows its own claim. Each delivery starts from the verified file.
An editor whose buffer already hashes to `expected` answers `applied` without editing, even when its
buffer differs from `base`. After `applied`, further targets queue until a live
read shows the acknowledged buffer or a save built on the delivered change,
the owner confirms it holds the verified file, or the path is released.
The next delivery starts from the file and covers the outstanding changes.
After a restart the replica verifies its stored file text with a live read
before using it as a base or as proof. A settling file waits for that read.

The owning session's latest report with `dirty = false` ends the acknowledgement
when its buffer hash matches the verified file. The report may arrive before
the live read of that save or after it. A newer dirty report withdraws the
clean report. A clean report can confirm only an acknowledgement already in
force when the report arrived because `applied` supersedes earlier reports. When a path changes owners, a save still
in flight from the previous owner is ordinary outside input and merges like
any other edit from outside, with the attribution described below for a change
it shares with an outstanding delivery. Only a live read or verified file write advances
the known file state. On `buffer_changed` the
replica merges the returned text with the request's base and target using Core's
record merge. It asks again against the returned buffer when the changes merge.
An overlap waits for an actual file read and goes through ordinary external-edit
ingest against the pre-write base, including its conflict hold (§8.1). Only an
explicit `not_open` for the current request from the holder permits ordinary file
publication. A failed answer is a response carrying a problem. The three result values are listed above. Failed, unreadable and stale answers confer no permission to write.

The replica durably tracks the outstanding editor write separately from its last
observation of the file. Publication (§6) requires a read showing the expected
bytes or the source pieces it changed. Core divides the document into the exact
text before the body (including a BOM and frontmatter delimiters) and the body.
Each changed piece must match the expected text. A piece the write left alone
may hold anything. For successive writes to one record, a read publishes the
longest prefix whose last target matches the file on every piece changed in
that prefix. While an acknowledgement is outstanding, its delivery and the verified file
determine the base of the person’s edit. An earlier matching target proves its
receipt independently. A read can also include an intervening edit from outside. Core
merges that edit using its ordinary record merge. When the file holds exactly
the resulting document, it has reached the replica’s document at or after the
write and the write is published. Deleting the record ends its path claim and
invalidates its callback. A verified outside unlink also ends the claim, including when the unlink produces a conflict hold.
Choosing the peer's version of that hold restores the file conditionally on
the path still being absent. Keeping the local deletion deletes the record on all
replicas. Keeping a present zero-byte note preserves it as an empty note. The replica removes the file conditionally against
its last known revision. Verified absence at the former path publishes all
earlier outstanding writes and the delete in order. A save that wins the
conditional removal goes through ordinary external-edit ingest (§8.1). A save
that lands after removal goes through ordinary ingest for a new file.

The path row retains the last acknowledged logical target and the hash of the
buffer the editor accepted, across receipt expiry and restart. While that acknowledgement is outstanding,
the replica chooses the base of the person's edit from a live read in this order.

1. A save hashing to the acknowledged buffer uses the delivered logical target.
   This captures typing carried in a merged retry once.
2. A read equal to the last verified file adds no edit.
3. Core merges the logical target and the save against the last verified file.
   If that merge is clean and equals the save, the save is read as the
   editor's buffer saved with the delivered change in it. The logical target
   is the edit base, including when the person edited another property or
   body region in the same source piece.
4. Otherwise the replica compares the changed source pieces. If one shows the
   delivered text and another still shows the old file text, the save proves
   only what it shows, adds no edit, and leaves the acknowledgement outstanding.
   A shown piece with no other changed piece still at its old text gives the
   logical target as base. With no shown piece the base is the verified file.

Publication still requires file evidence. A delivered change, or a piece of it, that
the person reverts before the editor has saved it is offered again.

Rule 3 is an attribution, not a proof. The same bytes are written by an editor
that took the delivered change and by a writer that made the same change by
itself on the old file: another program, or a previous holder of the path whose
save was still on its way. The replica reads both as the first, because the
holder's editor has the delivered change in its buffer and saves it. For the
second writer the change it shares with the delivery is then the delivery's and
not its own edit: when a later write has changed that value again, the later
value stands and no conflict is recorded for it. What that writer changed
besides is captured as its edit.

After the file shows a newer target, a later save of older text is an ordinary
external edit. A live read can prove an ordered prefix even when its text equals
the previous disk text. Evidence from a file the store replaced at that path
goes through ordinary ingest and cannot prove publication on the live path.
All saves must pass the ordinary provenance checks (§8.1).

Each mutation keeps its own five-minute deadline. If any file fails to publish
or the deadline passes, its receipt becomes `not_published` and stays so across
restart. Up to 16 targets wait per path. Adding a seventeenth ends the oldest
receipt as `not_published`. When a receipt expires, is pruned, or reaches a
final outcome on another path, its successor inherits the source pieces it
still had to show. Later writes can still publish. The obligation to bring the file to
the wanted state survives expiry and handoff to ordinary publication. After a
disconnect or restart an editor has five seconds on the host clock to reclaim
the path. The replica then reconciles it by ordinary conditional publication.
An obligation ends when the live file reaches the wanted state and either
the file has shown the acknowledged buffer or the holder has released the path. If ordinary
conditional publication fails, the next live read drives the obligation again,
even when the receipt has already failed. While the
live file is settling and its indexed text cannot be recovered, the obligation
and receipts are durable. An oversized indexed record or a live read of non-text bytes also leaves the path
guarded with an unverified base. Ordinary ingest keeps its evidence, and receipt
deadlines continue to run. The replica waits for verified text before asking
the editor or publishing to the path.

### 14.1 File held by a room member

When the session holding a file also joins its record's room, it owns the
body in the file. The fence continues to deliver confirmed headers. The
replica captures header edits separately and compares verified body bytes
with confirmed room entries to establish agreement. Store format version 4
keeps the agreement and confirmed-body history on the editor row. The
existing pending mutation records a conditional capture until it settles.
Apart from the recovery lookup below, the room rule adds no reads, hashes,
document copies or scans over editor rows for a note without a room row.
A pending confirmation compares its mutation ID against the active room exits.
Ordinary ingestion has one exception: when a normal unpaired text observation
has the indexed native file identity and is credited to a different note from
the current path owner, the replica acknowledges it with that credit if the
credited note has an open choice at that path whose mine equals those bytes.

Leaving the room or releasing the path starts exit. If the holder loses its
local editor session, it can reclaim its path and rejoin within 15 seconds,
including after restart.
The body decision waits for queued writes and header resolution. An editor
still holding the path supplies a clean report matching the verified file
or releases the path. A local rename of the bound or exit-pending file to
a free name carries its identity and agreement through the correlated move.
If the peer renames that record while the indexed source is missing, its
publication and the retirement of the room row wait through the native
watcher's move window. A correlated move supplies the saved file to the
original record at its latest name. A verified unlink reaches the original
record's ordinary unlink handling. At expiry, a scan with neither report
releases the row to ordinary publication. Reopen starts the native check
at the source and current record paths. The decision drains the watcher’s
opening scan and due observations, including a move to a third name. The
room exit deadline runs while
the watcher checks the move.

Let K be the agreed body, F the verified file body and R the confirmed record body.

1. If F equals R, K or one of the remembered record bodies since agreement,
   the result is R.
2. If no body change was confirmed since agreement, the result is F.
3. Otherwise, align K with F and R by the same longest common subsequences
   of lines as the ordinary three-way body merge. Skip its append-append
   shortcut. Between successive base lines unchanged on both sides, keep a
   one-sided change or an identical change once. For different changes to the
   same chunk, let S be the shorter side and L the longer. Take L only when
   all three conditions hold, in this order.

   - Every Unicode scalar of the base chunk occurs in S in order.
   - L is S with one contiguous insertion. Trim the common prefix, then the
     common suffix of the remaining scalars of S and L. S must have nothing
     left. The insertion offset in S is the end of the common prefix.
   - Trim the base chunk and S the same way. The insertion falls before,
     at either boundary of, or after the region left in S. An insertion
     strictly inside that region gives a choice.

   Taking a longer file chunk also requires that no removal was confirmed
   since agreement. An unresolved chunk, an exhausted alignment budget, or a
   merged document above the synced-record size limit gives a body conflict.
   Inputs are bounded to one MiB.
4. If the result equals R, the file can take R immediately after the gates
   above. A conflict or any other result waits until 15 seconds from exit.
   Recompute on each intervening record revision. Submit the merged body
   conditional on the revision compared. A stale-revision refusal requires a
   fresh decision from K. On confirmation by entry or snapshot receipt, F
   becomes the agreement and the new history starts with the confirmed result. If the file has changed
   again, merge the later save from F using the same elapsed deadline.
   Otherwise the fence delivers the result while the path is held and
   ordinary conditional publication delivers it after release. A merge
   credits a file publication proof only when its body equals the observed
   file body byte for byte.

The deadline reserves a lost holder's row and gives peers time to checkpoint
before an uncertain decision. Expiry of the reservation adds no second wait.
A restart starts the reservation again, so repeated restarts can postpone
the decision. After restart the replica reads the file and recovers F when its hash
matches the indexed observation. A read error leaves the capture unsettled
for retry. A successful read that cannot verify F ends the agreement.
Ordinary ingest offers a changed file against the confirmed record when
its provenance cannot be established.

When a confirmed move leaves a verified draft at the old name, the replica
offers the whole document on the original note. In that transaction it
acknowledges the file observation for the offered bytes and ends the binding.
At handoff an ordinary editor row remains if the file is still claimed or
publication steps are still owed there. Its disk base is the indexed draft.
Ordinary editor handling takes over from then on. A later release can leave
an unclaimed row with no steps. A later genuine save follows ordinary file handling.

A room row can remain at a name its note has left in three circumstances.
A missing source waits for the watcher's paired move or verified unlink until
the existing move window expires. Bytes at a vacated source that cannot yet
be verified, including unreadable text or a read that differs from the
watcher's observation, have one reservation. A matching observation hands
off the draft. Expiry releases the row even if the note was deleted or a
successor owns the name. A verified local move can carry the row while its
mutation is pending. Confirmation binds it at the agreed destination;
settlement elsewhere reconciles its bytes on the original note.
A join is declined while another note owns the claimed path or has a carried
room row there. A different note's open choice displaying that path also
prevents binding, even if the joining note is confirmed there with its own
independent file. Answering that choice removes the restriction. The editor can still report its ordinary claims.
When retirement
ends a member's last binding for that note, the replica sends that member
`room-end` with `file_released`.
A claimed file that is absent at admission has no disk ancestor. The editor
can create the file with its first save. If it leaves the file absent, ordinary
publication can create the confirmed document after the binding ends.

Each room row follows its record ID across a confirmed rename. If an editor
rejoins at the new name while the old file still awaits settlement, both rows
remember body changes on that ID until their own agreements advance or end.
Each keeps the newest 32 confirmed body hashes since agreement and whether
a body-changing entry deleted a nonempty range in its body edits. A body
change without inspectable edits also counts as a possible removal. When an
exit capture confirms, its fresh history records a removal if the result
does not contain F's scalars in order. A snapshot gap counts as a possible
removal and retains the received body's
hash among the 32. A header conflict leaves body agreement active on
verified reads and clean reports. Agreement needs newly observed bytes whose
body matches the record in either order, or a fresh clean report matching
verified bytes with that body. Re-reading unchanged bytes, including after a
timestamp change, supplies no new evidence. An editor’s saves arrive in order,
so an agreement can retire the evidence preceding it.

## 15. Rooms

A room lets the app sessions that have one record open see each other's typing
in its body (ADR 0015). The replica's part is small: it moves the room's frames
between sessions, tells each session exactly what the log does to the record,
and accepts the room's checkpoints. It never reads a frame or a checkpoint's
`data`. What those hold, and what a session does with them, is
`room-profile.md`.

A file-backed editor can request `room-file-v1` at hello. A session that
both joins the room and holds its record path uses the file rule in §14.1.

A producer that implements this section admits the hello marker `room-v1`. The
replica does, in the daemon and in the browser. The hosted replica does not
yet, for the reason it does not serve presence (§11): it has no connection for
a stream membership to belong to. Its room methods fail with `unavailable`,
reason `not_implemented`. A local web session is not offered the marker
and its `room_join` is `forbidden`, reason `local_web_scope`.

Rooms use the ephemeral per-record streams of the log service
(`log-service-api.md` §8, purpose 2).

| Method | Params | Result |
|---|---|---|
| `room_join` | `{0: uuid record}` | `room-join-result`. Joining again returns the current state |
| `room_send` | `{0: uuid record, 1: bstr frame}` | — . The session must have joined. `frame` is at most 12 KiB |
| `room_leave` | `{0: uuid record}` | — . Also on session close |

| Push | Meaning |
|---|---|
| `room-frame {0: uuid record, 1: bstr from, 2: bool writer, 3: bstr frame}` | a frame from another member, and whether its sender may write the record |
| `room-members {0: uuid record, 1: [* room-member], 2: bool link, 3: bool writer}` | who else is reachable, whether the stream is, and whether this session may write the record; on every change |
| `room-entry {0: uuid record, 1: seq, 2: hash, ? 3: tstr body, ? 4: bstr data, ? 5: bool reset}` | the log changed the record |
| `room-end {0: uuid record, 1: tstr reason}` | the session is no longer joined: `removed` (the record was deleted, is no longer an indexed record, or its body passed 1 MiB), `forbidden` (the session may no longer read), or `file_released` (the replica retired the file binding of this session) |

```cddl
; ---- rooms (replica-client-api.md §15) ----
room-join-result = {
  0: bstr,               ; this session's member ID
  1: bool,               ; writer: whether this session may write the record
  2: room-head,
  3: [* room-member],    ; the other members reachable now
  4: bool,               ; link: whether the room's stream is joined
}
room-head = {
  0: seq,                ; the last log position that changed the record (record-state confirmed_seq)
  1: hash,               ; the record's confirmed revision
  2: tstr,               ; its confirmed body
}
room-member = {
  0: bstr,               ; member ID
  1: bool,               ; writer
}
room-msg = {
  0: 1,                  ; format version; a receiver ignores any other
  1: bool,               ; writer: whether the sending session may write the record
  2: bstr,               ; frame
}
```

`room_join` and `room_send` require `collection.read`: a viewer takes part and
is shown the room. A record whose body is over 1 MiB, or that is not an indexed
record, is refused with `too_large`. One replica serves at most 16 records with
rooms at a time and at most 16 joined sessions per record; past either,
`room_join` fails with `rate_limited`, reason `room_records` or
`room_sessions`. `room_send` before `room_join` is `invalid_request`.

A session that can no longer read is put out of the room: it is pushed
`room-end` with `forbidden` and nothing after it. The replica checks this
before each thing it delivers to the room, as it does for each update of a live
query (§4).

**The confirmed record, entry by entry.** A room is built from confirmed state
only, never from the local view (§3).

- `room-head` is the record as confirmed at the replica's applied position. A
  record with no confirmed version, such as one whose create is still pending,
  has no room: `room_join` is `not_found`.
- From then on the replica pushes one `room-entry` for every confirmed entry
  that writes the record, in log order, none merged with another and none left
  out. It carries the entry's position and the revision the entry left, which
  are the record's `confirmed_seq` and revision after it (§3). `body` is
  present when the entry changed the body. `data` is present when the entry's
  mutation is one `update` of this record and carries `room` with `data`.
- An entry that writes the record without changing its bytes is pushed too,
  without `body`. A rename alone is one. A session's position is therefore
  always the record's `confirmed_seq`, which is also what a session that joins
  later is given in `room-head`. An entry that does not write the record is
  not pushed.
- A push is sent only once the entry is durably applied, like every other push.
- `reset`: the replica's confirmed record changed without the entries between.
  It installed a snapshot or a base (`snapshot.md`), or the log lost its tail
  (`log-entry.md` §3.3). The push then carries the record's new position,
  revision and body, the position may be lower than the last one pushed, and
  later entries continue from it. A replica that comes out of such a change
  with the record at the position and revision it last pushed sends nothing.
- While a replica replays a log that lost its tail it pushes nothing for the
  room, and pushes one `reset` when the replay is over if the record moved.
  `room_join` in that time is `unavailable`, reason `resyncing`.
- `reset` is also how a replica tells a session what it could not tell entry
  by entry. A replica that answers `unavailable` to every request while its
  apply recovers delivers nothing to a room and keeps its sessions in it; when
  it serves again it pushes each session `room-members` and one `reset`. A replica that catches up on more than 8 MiB of a room's entries
  before its host delivers them drops those and pushes one `reset` instead, so
  a device that wakes far behind is not handed the body once per entry.

**Members.** A member is another session on this replica that has joined the
record, or another device on the record's room stream. One device is one
member to other devices, however many of its sessions have joined.

- A member ID is a device ID (16 bytes) for another device, and this device's
  ID followed by the session's pseudonym (32 bytes) for a session of this
  replica. IDs order as byte strings, a prefix first.
- `writer` for a session of this replica is whether its grant and role allow
  `records.edit`. For another device it is whether that device may write under
  this replica's confirmed policy (`policy.md`). A device whose joined sessions
  are all read-only is still listed as a writer; the profile tolerates a writer
  that does nothing.
- `room-members` is pushed when a member comes or goes, when a member's
  `writer` changes, when the link comes or goes, and when this session's own
  `writer` changes.

**Frames.** `room_send` delivers the frame to the replica's other sessions
joined on the record and, when the stream is joined and has another member,
sends it on the stream sealed as a `room-msg` under the current epoch key and
signed by the device (`sealed-envelope.md` §9).

- `room-msg.writer` is the sending session's own `writer`. The sending replica
  is the authority on what its apps may do.
- A receiving replica verifies the signature, then pushes `room-frame` to every
  joined session with `from` set to the sending device and `writer` true only
  when both `room-msg.writer` is true and the signing device may write under
  the receiver's confirmed policy.
- Delivery is at most once and in order per sender. A replica sends at most 25
  frames and 256 KiB per second on one stream, which is within what the log
  service allows one sender (`log-service-api.md` §8.2), and queues up to 64
  frames for it. A
  frame that does not fit fails `room_send` with `rate_limited`, reason
  `room_frames`, and reaches nobody, the replica's other sessions included.
- The queue is dropped when the replica leaves the stream (the link went, or a
  rekey moved the room) and when no other member is left on it. A frame the
  service refuses is dropped too. The profile repairs a lost frame like any
  other loss.
- A replica that is the only member of the stream sends nothing on it.

**The stream.** Joining, refusal, backoff, the link coming and going, and
rejoining under a new stream ID after a rekey are as for presence (§11), with
the same rules for events that overtake a join's answer. For both, a replica
counts at most 64 other devices on a stream, the service's own limit
(`log-service-api.md` §8.2), and waits at most five minutes before it asks
again, whatever delay the service names. `link` is true while
the stream is joined. After a rekey the members push shows the link gone and
then back; sessions keep their documents across it.

**Checkpoints.** A session saves the room's text with `submit` key 11 (§5):

- the request is exactly one `update` op for a record whose room the session
  has joined, with `body_edits` and `if_revision`, without `allow_partial` and
  with `source` `api`; anything else is `invalid_request`, reason
  `room_checkpoint`;
- capture sets the mutation's `room` to the record's room stream ID, the
  SHA-256 of the bytes, and the bytes as `data` (`intent.md` §7);
- `data` over 1 MiB is `too_large`;
- it is a write like any other: a session that may not edit is `forbidden`.

A checkpoint's entry carries the edits, `data` and the record's document after
it, and an entry is at most 1 MiB sealed (`log-service-api.md` §4). A
checkpoint that does not fit gets a `rejected` receipt with `too_large`;
saving it again unchanged cannot succeed.

The receipt tells the room what happened. `rejected` with `conflict`, reason
`revision`, means the record had changed first: the room applies the newer
entries and saves again. Submit checks `if_revision` against the local view, so
a session with another pending write to the record is refused at once, and
saves again after that write's entry.

A replica with no log service (local-only) serves rooms the same way: `link`
is false, there are no other devices, and entries come from its own log.

