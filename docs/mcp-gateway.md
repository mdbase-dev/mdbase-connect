# Hosted MCP gateway

## Purpose and boundary

`services/mcp` is the deployable `mdbase-mcp` service. It gives OAuth-capable
MCP hosts one remote endpoint:

The managed endpoint is `https://mcp.mdbase.dev/mcp`.

It remains in the `mdbase-connect` repository because its upstream grants,
relay cryptography, and request path must stay compatible with Connect. It is a
separate deployment and database because it terminates application-side relay
encryption and can see operation inputs and results in memory. The Connect
control plane remains payload-blind.

The gateway persists only:

- MCP OAuth clients, access tokens, refresh tokens, and connection-set IDs;
- collection IDs, display names, exact operations, and contract scopes;
- encrypted upstream Connect credentials;
- encrypted P-256 private keys and monotonic relay counters.

It does not persist record payloads, operation results, collection-relative
record paths, or local filesystem paths. Local filesystem paths are never sent
to either the gateway or the Connect control plane.

## Authorization flow

The gateway implements Streamable HTTP MCP, OAuth 2.1-style authorization code
with PKCE, Dynamic Client Registration, authorization-server metadata, and
OAuth Protected Resource Metadata.

1. An MCP host connects to `/mcp` and receives an OAuth resource challenge.
2. The host dynamically registers and starts the gateway OAuth flow.
3. The gateway redirects to the existing mdbase connect authorization screen.
4. The user chooses one collection and its exact operations.
5. Connect issues one collection-scoped capability to the gateway.
6. The gateway issues the MCP host a capability for that new connection set.

`add_connection` creates a random, single-use browser link valid for ten
minutes. Following it repeats steps 3–5 and adds one independently approved
collection to the same set. Every tool call still requires the opaque
`connection_id`; there is no implicit cross-collection query or write.

`reconnect_collection` creates the same kind of single-use link for an existing
connection. It passes that connection's collection ID as an advisory hint, so
the approval screen opens on the expected collection without bypassing the
user's choice or compatibility checks.

Each connection set is its own application installation to Connect: the
gateway signs that set's authorization requests with an installation key kept
for the set's lifetime (`mcp-installation:<connection set id>`). Connect keeps
one live grant per installation and collection, so approving a collection in
one MCP host (or a second sign-in of the same host) does not replace another
host's grant for it, while `reconnect_collection` in a set replaces only that
set's own grant. A new sign-in therefore leaves the earlier sign-in's grant in
place; the user revokes it in mdbase connect when it is no longer wanted.
Native connections approved before this used one installation for the whole
gateway (`mcp-application-identity:v3:…`) and stay bound to it.

An MCP host can disconnect by posting its `client_id` and refresh `token` as
form data to `/oauth/revoke`, the RFC 7009 endpoint in the authorization-server
metadata. An access token submitted there ends only that token. The endpoint
returns HTTP 200 for a revoked or unknown token.

Revoking a refresh token or revoking its family retires the whole local
connection set. The gateway also retires a set once its latest refresh token
has been expired for more than 30 days, one full refresh-token lifetime.
After retirement the gateway no longer holds the set's upstream credentials.
The Connect grant stays listed under **Apps** until the person revokes it
there. Other sign-ins keep their own connections, including sign-ins using
the earlier shared installation.

Revoking or narrowing the application grant in mdbase connect remains the final
authorization control. The local connector independently enforces its cached
exact grant before opening a local collection.

## Tools

Read access provides:

- `list_connections`, `add_connection`, `reconnect_collection`, and
  `describe_collection`;
- `list_changes`, `query_records`, `read_record`, and `validate_collection`;
- `read_type`.

When the MCP OAuth grant includes `mdbase:write`, the gateway also advertises:

- `create_record`, `update_record`, `delete_record`, and `rename_record`;
- `create_type` and `update_type`.

Every tool sets `readOnlyHint`, `destructiveHint` and `openWorldHint`
explicitly. `update_record`, `update_type`, `delete_record` and `rename_record`
are destructive because they overwrite, remove or move existing data, so hosts
that honour the hint ask before running them. A rename refuses a target path
that is already taken, but the old path stops resolving and `update_refs`
rewrites links in other records. A host may use the gateway without the
plugin skills, so the server also sends MCP `instructions` and tool
descriptions that carry the same rules: start with `list_connections`, use
`add_connection` for an unlisted collection, use collection-relative paths only,
confirm deletions, bulk changes and type changes first, and report saved paths.
Each tool also repeats its `title` as `annotations.title`, ends its
description with a link to its entry on https://mdbase.dev/apps/mcp/tools/,
and gives every parameter a JSON type; Anthropic's directory checks all three.
`services/mcp/src/mcp.test.ts` checks the hints, metadata and instructions.

`update_record` takes `unset`, the frontmatter fields to remove, beside `patch`,
`body` and `document`. It needs an mdbase-next collection; a legacy authority
refuses it rather than ignoring it.

The Connect grant may be narrower than the MCP OAuth scope. In that case the
gateway rejects an unavailable operation and tells the user to reconnect with
broader collection access; it never expands the upstream grant itself.

### Narrow output and typed changes

`query_records` accepts `output: "metadata"`: supporting authorities return path,
types, revision and selected `values`, without full frontmatter/file/body fields.
Do not combine it with `include_body: true`. The gateway discovers both
`query-metadata-v1` and `query-record-revisions-v1` through that connection's
approved `describe`, never through relay/control-plane advertisements. Missing
support fails before any extended query; use an ordinary query on old authorities.
Discovery failures are errors, not evidence of missing support. Cursor output is
pinned by the authority; do not switch mode mid-cursor.

MCP does not expose file stat or request file permissions. `read_record` remains
record-only, with its original required `path`. The application declaration and
its permissions are unchanged; metadata queries and typed changes use existing
query/describe/changes approvals and require no new consent.

Feature evidence is request-local to the selected tenant+connection and credentials;
there is no persistent/global capability cache. Authentication renewal repeats
query discovery, so evidence is not borrowed across a refreshed route or grant.
Ordinary query/read calls are unchanged. Old-authority choices retire only after
B1's minimum-authority, consumer-pin, N-1/rollback and connection-cache gates close.

`list_changes` preserves raw `events` and adds `typed_events` using the public SDK
normalizer. Record revisions, previous revisions/types, changed fields and
`bodyChanged` appear only when the authority supplied them. Unknown/malformed event
payloads stay `kind: "unknown"` with raw data, never guessed updates. A reset page
still requires rebuilding from current state; it is not a sequence of edits.

## MCP App view

The gateway ships an [MCP App](https://modelcontextprotocol.io/extensions/apps):
one interactive view, `ui://mdbase/collection-view.html`, that hosts supporting
MCP Apps render in the conversation instead of the JSON text.

- `query_records` results show as a table: one row per record, opened by its
  name, with columns from the query's `select` (or the first few frontmatter
  fields), a kind icon per column and **Load more** for the next cursor page.
  The name heading and each field column heading order the query by that field,
  a second click reversing it; the view asks `query_records` again with the new
  `order_by`. When a page or an order does not come, the rows shown stay and the
  reason is given beside them. Grouped results with no records show their groups.
- `read_record`, `create_record`, `update_record` and `rename_record` results
  show the record as a card: its properties in the shared property list, with
  the type's declared fields from `describe_collection`, and its body rendered
  with the Editor's live preview. A card the model's call produced starts
  folded to four properties: the ones an `update_record` changed, then the
  type's required ones, then the rest. **Show more** unfolds the other
  properties and the body. A record opened from the table, or a view shown full
  screen, starts unfolded.
- **Back** returns to the screen underneath as it was left, at the row or link
  that was pressed. It asks before discarding a new record or a body with
  unsaved text.
- An `update_record` result marks the properties it set and lists what it
  set, removed and whether it changed the body.
- When the connection was approved for `update`, each property is edited in
  place, on the card and in the table's field columns (choices, switches,
  dates, numbers and text; lists and links are changed on the card). One edit
  is one `update_record` call with `if_revision` set to the revision the view
  last saw, `patch` for a new value and `unset` for a removed one, so a change
  made elsewhere is refused rather than overwritten and the old value comes
  back. The body is edited with **Edit text**, then saved whole with **Save**
  as one `update_record` `body`; ticking a task box saves the body with that
  box changed. After each save the view tells the model what changed
  (`ui/update-model-context`) where the host supports it.
- When the connection was approved for `create` and the results are all of one
  type (or the query names one), **New <type>** opens a form with a title and
  the type's declared properties; **Create** makes the record with one
  `create_record` call, shows it, and adds it to the top of the results. When it
  is refused, the required fields still empty are marked.
- **Open in Editor** opens the collection, or the record shown, in the mdbase
  Editor. `list_connections` returns each connection's `editor_url`: the
  Editor the collection's Connect server names in its public
  `/v1/ui-configuration`, with `server` and `collection` set, or `null` when the
  server names none or cannot be reached (cached for five minutes per server).
  The view adds `#note=<path>`; the path stays in the URL fragment, so no
  server receives it, and the Editor opens that note once the collection
  starts.
- **Full screen** asks the host to show the view over the conversation, where
  the host offers it.
- A failed tool call shows its message, and a `reconnect_required` failure
  offers its approval link.

The view adds no access path. It holds no token and calls nothing but the
gateway's own tools, through the host, which applies the same OAuth grant,
tool-approval prompts and Connect grant as a call the model makes. Hosts without
MCP Apps still receive the same text and `structuredContent`.

`services/mcp/view` is the view's source: React, the shared `@mdbase-dev/ui`
components (property list, live preview, save notice, mark, opening screen) and
the ext-apps `App` client. `pnpm --filter @mdbase/connect-mcp build:view` builds
it into `services/mcp/dist-app`, and `build` runs it after the server compile;
the gateway refuses to start without it. The resource carries only a small page
whose script and stylesheet references name the gateway's origin. The gateway
serves the hashed files under `/view/assets/` itself, gzipped when accepted,
immutable and readable from hosts' sandboxed frames, and declares its origin as
the view's only CSP `resourceDomains` entry. So the page is a few hundred bytes
per read, and math, diagrams and other languages load only when a record needs
them. The view's own text is in `services/mcp/view/locales`; run
`pnpm --filter @mdbase/connect-mcp i18n:check` after changing it.

## Local development

Run both TypeScript services directly on the host so each loopback origin can
fetch the other's development manifest:

```bash
MDBASE_CONNECT_DEV_AUTH=1 \
DATABASE_URL=memory \
PUBLIC_URL=http://127.0.0.1:8787 \
pnpm --filter @mdbase/connect-server dev
```

In another terminal, build the view once (`dev` does this too), then start
the gateway:

```bash
MDBASE_MCP_MASTER_KEY=local-development-master-key-change-me \
MDBASE_CONNECT_URL=http://127.0.0.1:8787 \
DATABASE_URL=memory \
PUBLIC_URL=http://127.0.0.1:8790 \
pnpm --filter @mdbase/connect-mcp dev
```

The local connector still points at `http://127.0.0.1:8787`. Generic MCP
clients point at `http://127.0.0.1:8790/mcp`. A hosted Claude or ChatGPT service
cannot reach a loopback development URL; use a secure development tunnel when
testing those hosts.

## Runtime configuration

| Variable | Purpose |
| --- | --- |
| `PUBLIC_URL` | Exact public MCP origin, with no path |
| `DATABASE_URL` | Gateway-only PostgreSQL connection |
| `MDBASE_CONNECT_URL` | Exact Connect control-plane origin |
| `MDBASE_MCP_MASTER_KEY` | Stable random secret, at least 32 characters |
| `MDBASE_MCP_TRUST_PROXY` | `1` only behind the trusted production proxy |
| `HOST`, `PORT` | Listener address; defaults are `127.0.0.1:8790` |

The master key is not recoverable from the database. Back it up in the hosting
provider's secret store. Rotating it without a credential re-encryption
migration requires users to reconnect. Startup verifies a durable encrypted
marker and fails closed when the configured key does not match the database.

## Production finalization

Deploy the gateway from the same immutable mdbase connect release as the
control plane. Give it a separate PostgreSQL database, stable master key,
health check, migration step, and HTTPS origin.

After deployment:

1. Preserve `MDBASE_MCP_MASTER_KEY`; do not regenerate it on routine deploys.
2. Confirm these endpoints return success over HTTPS:
   `/health`, `/ready`, `/.well-known/oauth-protected-resource/mcp`,
   `/.well-known/oauth-authorization-server`, and
   `/.well-known/mdbase-app.json`.
3. Add the deployment's `/mcp` URL as an MCP connector. Complete OAuth, approve
   one collection, call
   `list_connections`, then use `add_connection` to approve a second.
4. Revoke one collection grant in mdbase connect and verify its next tool call
   fails while the other collection remains available.

For a public launch, `MDBASE_CONNECT_REGISTRATION` must either be `open` or the
intended users must be present in the configured identity-provider allowlists.
Opening registration also requires the account lifecycle, privacy, support,
monitoring, backup, and abuse-response gates described elsewhere in this
repository.
