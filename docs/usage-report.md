# Operator usage report

`usage report` answers product questions — does setup work, do people approve
applications, which applications are used — from records the control plane
keeps. Almost all of them exist to operate the service; the two activity tables
exist for this report because native sync leaves no other trace. It runs as one
instance-administration command:

```bash
pnpm --filter @mdbase/connect-server instance:admin -- usage report --days 30
```

The window defaults to 30 days and accepts 1–365. Output is JSON with counts
and application names only: no account, collection, grant, or request
identifier, email address, path, query, or record content.

## Push to the operations ingest

With `OPS_METRICS_INGEST_URL` (the full HTTPS `/v1/snapshots` address) and
`OPS_METRICS_INGEST_TOKEN` set, the server posts this report for the 1, 7, 30
and 90 day windows at 00:40, 06:40, 12:40 and 18:40 UTC, with the token as a
bearer. The body is what the command prints, less `beta.recent_signups`: that
is the report's only per-signup list, and the ingest discards it. Each snapshot
stores hundreds of rollup rows, so the server does not push more often.

The push is best effort and never stops the server starting. It stays off,
with one startup warning naming the reason (never the URL or token), when only
one variable is set, the URL is not HTTPS or carries credentials or a
fragment, the token contains whitespace, or `MDBASE_CONNECT_ENVIRONMENT` is not
`production`: the report carries no environment and the ingest files it under
production.

- One instance pushes each slot: it takes a PostgreSQL session advisory lock
  and holds it until two minutes after the slot; an instance that gets the lock
  later skips that slot.
- Each request times out after 30 seconds. A network failure, 429 or 5xx is
  retried once after five seconds; anything else waits for the next slot. A
  missed slot is not made up.
- Logs carry the window, HTTP status or error class, and the ingest host at
  startup: never the token, the URL query, or a response body.

## Figures and sources

| Figure | Source | Decision it informs |
| --- | --- | --- |
| `accounts` | `users`; `sessions.last_seen_at` for `signed_in_in_window` | Growth after public signup. Signing in shows a person, not use, so it does not count as active. |
| `activation` | ever-paired computer (app installations excluded), any local, hosted, or current native collection, an approved application (`grant`: any activated grant or a current app installation), activity in the window | Which setup step loses people. `created_in_window` isolates the recent cohort. |
| `beta` | `beta_access_requests` matched to accounts by normalized email, `invitations` | Request-to-signup conversion; replaces the paginated client-side report. |
| `pairing` | `pairing_requests` created in the window, without an installation pairing | Whether computer pairing fails before approval. |
| `app_pairing` | the same requests with an `installation_device_pairings` row | Whether app installations fail before approval. Each application's `pairing` splits it by application. |
| `consent` | `authorization_requests` expiring in the window | Whether the approval screen loses people. `abandoned_before_sign_in` counts requests that never reached a signed-in account. A denial is counted as `denied`, never as approved. |
| `consent_by_flow` | the same requests split by `authorization_code` and `device_code` | Which authorization flow loses people. |
| `collections` | `collections`, `hosted_collections`, `next_collections` | Local, hosted, and native adoption. |
| `storage` | `account_file_usage`, written by the hourly file quota pass, and active `account_entitlement_grants` | Whether Free's storage limits anyone, before and after the first-month trial. See [Storage](#storage). |
| `transport_users_in_window` | `protocol_usage_telemetry` for direct and relay; the hosted provider's protocol usage, mapped through `account_storage_accounts`, for hosted; `device_activity_days` by device kind for `native` | Direct, relay, hosted, and native reliance. `hosted` is `null` when no provider is configured. |
| `egress` | `egress_bytes`, the server's own hourly byte counts | Which routes, relay traffic and applications drive outbound bandwidth. See [Egress](#egress). |
| `retention` | `users.created_at`, `access_tokens` issuance days, and `device_activity_days` | Whether people come back after setup. |
| `applications` | `grants`, `applications`, `authorization_requests`, `access_tokens`, `installation_device_pairings`, `installation_device_credentials` and `device_activity_days` through them | Which applications are connected and in use, and which lose people at consent. |

## Application approval

An application is approved in one of two ways, and the report counts both:

- a grant, for applications using the relay, a hosted collection or a local
  collection through the connector. Consent figures describe this path;
- an app installation, for applications on the next runtime. Pairing the
  installation leaves a device credential and no grant. `app_pairing`, and each
  application's `pairing`, describe this path.

`activation.grant` counts accounts with either. Per application,
`approved_in_window` adds grants and installations approved in the window,
`users_with_active_grant` and `users_with_installation` count the accounts that
hold each, and `revoked_in_window` counts grants only: removing an installation
deletes its credential, so a removed installation is no longer counted anywhere.

## Synthetic applications

Release canaries and test fixtures register real applications and start real
requests on every deployment. Applications whose family is
`bundle:dev.mdbase.release-canary`, `bundle:dev.mdbase.test`, or a dotted child
of either are listed in `applications` with `synthetic: true`, and their
requests are left out of `consent`, `consent_by_flow` and `app_pairing`.
Account figures are not filtered: the canaries never sign in.

## Test accounts

Agent tests run against production with registered test accounts and the real
apps. An operator marks each one with `users mark-test` (and clears a mistake
with `users unmark-test`). Every row a marked account owns is left out of every
figure, including `accounts.total`. A request nobody has signed in to yet has
no account, so a test browser's unclaimed consent request still counts.

## Native companions

An app pairing prepares a second authorization request, bound to the pairing's
challenge, in case the person picks a Private collection. It is attached only
when they do, so most expire unclaimed. These companions are part of their
pairing, which `app_pairing` counts, and are left out of `consent` and
`consent_by_flow`.

## Native collections

`collections.native` counts current collections on the next runtime: not left
sync, and with no deletion fact.

- `total`, `private`, `cloud_copy`: current collections and their sync mode.
- `migrated_from_hosted`: collections the migration moved. They keep their ID and
  their `hosted_collections` row, so they count under `hosted` too. Do not add
  the two totals.
- `created_in_window`: collections created here, excluding migrated ones, whose
  `created_at` is the migration time.
- `active_in_window`: collections a device refreshed a log token for.

## Storage

`storage` counts accounts by the uploaded-file bytes the file quota pass last
measured, across the native collections they own. Log text and snapshots do not
count, as they do not count towards a plan. The pass runs hourly while
`MDBASE_NEXT_FILE_QUOTA` is set, writes one number per account it allocates, and
deletes it once the account holds no collection, so an account appears here
when it owns a native collection and has been measured at least once.

Accounts are split by plan:

- `trial`: Free with the first-month storage trial still running.
- `free`: Free and nothing else, so storage is Free's.
- `other`: any other plan (beta, open beta, Plus, operator), or no grant.

Each holds `accounts`, `with_files` (more than 0 bytes) and the cumulative
`at_least_25_mib`, `at_least_250_mib` (Free's storage), `at_least_1_gib` and
`at_least_5_gib` (the trial's). The figures are as of the last pass, not over
the window.

## Egress

`egress` reports bytes the Connect server sent and received in the window, to
the hour: the window starts at the beginning of the hour it falls in. Every
instance counts in memory and adds its counts to `egress_bytes` once a minute
and when it shuts down, so a crash loses at most a minute. The counts cover all
traffic, including test accounts and release canaries, because bytes are not
attributed to accounts.

- `http`: response bytes, status line and headers included, as written to the
  socket, before any compression or TLS a proxy in front adds. `bytes` and
  `responses` cover every route; `routes` lists the ten largest by bytes and
  sums the rest under `(other)`. A route is its method and Fastify route
  template (`GET /v1/pairing-requests/:pairingId`), never a URL. The Portal's
  content-hashed files are `GET /assets/*`; requests no route matched,
  including Portal pages served as `index.html`, are `GET (no route)`.
  WebSocket upgrades are left to `websocket`.
- `websocket`: message payload bytes, without WebSocket framing, in `received`
  (from the peer) and `sent` (to the peer, the server's egress) for each kind:
  - `pipe_client_to_device` and `pipe_device_to_client`: Noise pipe bytes.
    `pipe_client_to_device.received` arrives on the client's
    `/v1/next/relay/client` socket and `.sent` leaves on the daemon's
    `/v1/relay` socket; `pipe_device_to_client` the other way round. The two
    sockets can be on different instances. Pipe open and close messages on the
    client socket count as pipe bytes; on the daemon socket they are JSON and
    count as `connector_relay`.
  - `connector_relay`: JSON messages on a daemon's `/v1/relay` socket.
  - `file_relay`: binary file frames on a daemon's `/v1/relay` socket. The
    HTTP request that asked for the file counts under its route.
- `pipe_bundles`: the client side of Noise pipes by the bundle family of the
  application whose grant opened the pipe (`bundle:<id>`), the six largest and
  `(other)`. `(unknown)` is the authentication message before admission and an
  application with no bundle.

HTTP responses are not split by application: that would need a token lookup on
every request. A response whose client disconnects before it finishes is not
counted.

## Consent installations

Each consent figure also counts distinct application installations. An
installation ID derives from a per-browser application signing key, so it
separates one browser retrying from many browsers giving up. IDs are counted,
never returned.

- `installations`: distinct installations that started a request.
- `installations_approved`: installations with at least one approval.
- `installations_abandoned_only`: installations whose abandoned requests were
  never followed by an approval in the window, which is closer to real
  drop-off.
- `abandoned_from_installations_that_approved`: abandoned requests from
  installations that did approve: retries, or a signup detour that eventually
  succeeded.

## Retention

`retention.cohorts` splits the window into whole UTC weeks ending today, and
there are `floor(days / 7)` of them (at least 1, at most 52). Each cohort holds
the accounts created in that week. `active_by_week[n]` counts those accounts
with an access token issued, or a native device active, in the cohort's week
`n`. Week 0 includes setup, so week 1 onwards shows people returning. The most
recent week in every row is the current, partial week. Accounts that only work
directly on the same computer are not counted. Days are database days, which is
UTC on the managed service.

Applications are grouped by `family_identity`, so every declaration digest of
one application counts together; the newest registered name is shown. Legacy
rows without a family identity fall back to their canonical identity.

## What "active" means

An account or application is active in the window when either:

- an access token was issued for one of its grants — tokens last one hour, so
  any application using the relay or a hosted collection refreshes at least
  hourly; or
- the account's connector or provider reported protocol usage; or
- one of its native devices refreshed a log token. Every synced runtime renews
  its log credential every 15 minutes while it runs, on one route, so the first
  successful refresh of a day records a `device_activity_days` row and moves the
  collection's `next_collection_activity.last_active_on`. These write after the
  token commits and failures are ignored, so sync never depends on them. They
  are not joined: there is no history of which account used which collection.
  A desktop app left running counts as active, as an idle application with a
  token always has. Hosted service devices use another route and do not count.
  The window is whole days here, so it can start up to a day early.

An application is active through a device only when the device is one of its
installations. Desktops and the CLI serve every application, so their activity
is attributed to accounts.

Direct same-computer use does not refresh tokens. It is visible only through
the connector's per-account protocol counts, so direct activity is attributed
to accounts, not applications. This is deliberate: the connector does not
report which application used a local collection.

## Known limits

- Native sync recorded nothing before migration `0097_device_activity`. From the
  October migration until that release, `active_in_window`, the transport
  figures, and retention undercount everyone on the new runtime, and that
  history cannot be recovered. `collections.native` and `signed_in_in_window`
  are not affected.
- `paired_computer` counted app installations before this distinction was made
  and now reads lower; nothing about the accounts changed.
- Authorization requests carry no creation time. Their lifetime is capped at
  15 minutes, so `expires_at` stands in for it.
- Local collections registered before migration
  `0033_collection_created_at` have no registration time and are counted in
  `registration_time_unknown`.
- Migrations 0013, 0015, and 0016 deleted incompatible pending authorization
  requests, so consent history before those releases is incomplete.
- MCP client names (Claude, ChatGPT, …) live in the MCP gateway's own database
  and are not part of this report; MCP use appears as the gateway application.

## Retention

The Connect server deletes, once a day, rows that are no longer needed for
authorization and are older than 395 days (about 13 months):

- `protocol_usage_telemetry` rows last updated before the cutoff;
- `device_activity_days` rows older than the cutoff;
- access and refresh tokens that expired before the cutoff;
- pairing requests, and authorization requests that never produced a grant,
  that expired before the cutoff.

An authorization request that produced a grant is kept with that grant.
Account deletion continues to cascade immediately.

`egress_bytes` hours older than 91 days are deleted in the same pass: they name
no account and the longest pushed window is 90 days.
