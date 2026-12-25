# Runtime-backed notifications

Connect notifications wake an application even when it is not running.
Applications declare criteria; the collection authority evaluates them with
the mdbase Runtime and sends an opaque signal to the Connect control plane.
Connect never receives a record path, frontmatter, body, or runtime event
payload.

Delivery is deliberately separate from evaluation. An application may use any
combination of:

- standards-based Web Push for browsers and installed PWAs;
- Connect-managed Firebase Cloud Messaging (FCM) for native iOS and Android;
- a signed developer webhook that sends through the application's own
  notification infrastructure.

## Bundled application declaration

Notifications use the bundled v1 application manifest:

```json
{
  "manifest_version": 1,
  "id": "dev.mdbase.tasks",
  "name": "Worklog",
  "homepage": "https://tasks.example",
  "redirect_uris": ["https://tasks.example/auth/mdbase/callback"],
  "requirements": {
    "contracts": [{ "id": "example.work-item", "version": "1.0.0" }]
  },
  "notifications": {
    "criteria": [{
      "id": "task.changed",
      "event": {
        "id": "mdbase.record.modified",
        "version": "1.0.0"
      },
      "if": {
        "$expr": "\"task\" in event.data.types"
      },
      "debounce": "5s",
      "minimum_interval": "1m",
      "presentation": {
        "title": "Tasks changed",
        "body": "Open Worklog to see the latest changes.",
        "tag": "task-changes"
      }
    }],
    "native_delivery": {
      "mode": "managed_fcm",
      "firebase_project_id": "worklog-production"
    }
  }
}
```

Criteria use the same `{ id, version }` contract requirement as record
requirements and workflows; there is no separate “runtime contract” shape.
The authority resolves that requirement to one exact JSON Schema artifact
before admitting work. Criteria use canonical event contracts and CEL. Presentation copy is
static manifest data; expressions cannot interpolate private record content
into a notification. Each grant stores an exact copy of the criteria locally
or at the hosted authority, which remains the final authorization boundary
immediately before dispatch.

The authorized grant stores an exact snapshot of each criterion. An effective
manifest change has a new normalized digest and therefore creates a distinct
application UUID with no inherited grants. Existing grants remain pinned to
the old UUID and signed digest. They are never migrated by family identity;
the new version uses the ordinary authorization flow so the user can review
it.

Registration only validates discovery data and durably coalesces one repair
scan for that exact application. It returns without waiting for provider or
relay work. A leased background worker periodically scans active grants and may
remove criteria no longer declared by that exact version, but it never adds or
rewrites authorized criteria. Provider synchronization uses the declaration
identity from each grant's signed authorization proof. Repair failures remain
pending for bounded retry and do not make registration fail.

`mdbase.runtime.timer.fired` is the portable scheduling event. The authority stores one-shot,
generation-fenced timers durably and fires overdue timers once after restart.
An application can use that event for reminders without remaining connected.
Timer operations are exact grant permissions, and every timer is namespaced
under the calling grant before it reaches Runtime. A timer can therefore wake
only the criterion that created it, even when several applications use the
same collection authority.

Declare an `mdbase.runtime.timer.fired` criterion, request the timer operations, and reconcile
the desired namespace whenever application state changes:

```ts
await connection.reconcileTimers({
  namespace: "task-reminders",
  criterionId: "task.reminder",
  timers: [{
    id: "task-123:reminder-1",
    fireAt: "2026-07-25T10:00:00Z",
    data: { kind: "task_reminder" }
  }]
});
```

`reconcileTimers` is atomic: unchanged timers retain their generation and fired
state, changed timers receive a new generation, new timers are scheduled, and
active timers omitted from the desired set are cancelled. `putTimer`,
`cancelTimer`, and `listTimers` support incremental management. Timer IDs and
optional data remain at the authority; neither is copied into the push signal.
Namespaces contain letters, numbers, dots, underscores, and dashes, and one
reconciliation accepts at most 10,000 timers with up to 16 KiB of private data
per timer.

## Timer compatibility across Connect upgrades

The `notification-timer` implementation uses the independently versioned
`TIMER_SOURCE_VERSION` (`1.0.0`), not the Connect release number. An unrelated
binary release must not invalidate a scheduled timer. Exact event-contract,
collection, grant and criterion checks remain unchanged. An incompatible
adapter change requires an explicit persisted-timer transition; do not bump
this version with a release or accept arbitrary historical sources.

Hosted migration `0043_notification_timer_source_identity.sql` and the local
connector's idempotent SQLite data migration correct only Connect-owned timer
sources from beta.27 through beta.104 with the exact current timer contract.
Beta.27 first shipped that digest. Other sources, contracts and versions are
not normalized. The migrations preserve IDs, generations, due times, data,
terminal states and all admitted events/runs. Updating fired timer metadata
prevents later reconciliation from rescheduling it solely for a version change.

Both migrations exclude new claims while inspecting/updating and refuse active
claims. Expired claim tokens are cleared so a late old worker cannot commit
against its former lease. The hosted migration additionally retires old-source
writes with a database check: an overlapping predecessor cannot reintroduce an
old identity after migration. Its timer writes can fail until it is replaced;
this does not suspend ordinary record access. The check is intentionally not
validated against unrelated historical records left for exact admission to
reject. The local migration runs before a runtime is exposed for execution,
under the connector's ordinary single-daemon ownership; it is not a perpetual
legacy reader. Retain it until upgrades from these old local profiles are no
longer supported, then remove that migration hook.

This is a forward-recovery transition. Older hosted binaries reject the new
ledger, and older local binaries cannot execute the new timer identity. Do not
downgrade a migrated profile or restore a predecessor image over migrated data.
Managed deployment still needs the normal signed-release, migration-policy and
staging upgrade qualification; source tests do not authorize a rollout.

Notification recovery remains pending/degraded while an overdue timer in a
collection with registered notification grants is `scheduled` or `firing`,
even when it is leased. Future timers and retained timers in a collection whose
last notification grant was revoked do not make the service degraded. Core routing readiness stays separate from outbound delivery
so a control-plane outage cannot cause a provider readiness/restart cycle.
`notification_runtime_error` metrics retain an allowlisted error code and stage,
never diagnostic messages or timer contents.

Regression coverage includes local migration identity/lifecycle preservation,
active and stale claim fencing, compatible release changes without client
reconciliation, and the hosted PostgreSQL recovery/migration/restart sequence
in `pnpm e2e:provider`. The latter replays exact historical record shapes on the
current schema; it does not replace the previous-release binary upgrade gate.

## Browser registration

Register a service worker from a user gesture, then enable all declared
criteria or an explicit subset:

```ts
import { MdbaseConnect } from "@mdbase-dev/connect";

const worker = await navigator.serviceWorker.register("/service-worker.js");
await connection.registerNotifications({
  serviceWorker: worker,
  criteria: ["task.changed"]
});
```

Channel creation and criterion selection are one control-plane transaction.
Calling `registerNotifications` again refreshes an expired subscription and
atomically replaces the selected criteria for the same installation.

The service worker validates the push envelope and displays its static
presentation:

```ts
import { showMdbasePushNotification } from "@mdbase-dev/connect";

self.addEventListener("push", (event) => {
  event.waitUntil(
    showMdbasePushNotification(self.registration, event.data?.json())
  );
});
```

Call `connect.unregisterNotifications(worker)` when the user disables browser
notifications. Connect removes the server channel before unsubscribing the
browser, so a transient server error can be retried without orphaning a live
channel.

## Connect-managed native delivery

Use `managed_fcm` when the application owner accepts Connect as part of the
push-delivery trust boundary. Configure one Firebase project for the
application, put its public project ID in the manifest, and grant Connect's
sender identity permission to send messages to that project. The app obtains
an FCM registration token and registers it after a user explicitly opts in:

```ts
await connection.registerNativeNotifications({
  token: await nativeMessaging.getToken(),
  criteria: ["task.reminder"]
});
```

Call the method again when Firebase rotates the token. When the user opts out,
call `connect.unregisterNativeNotifications()` before deleting the local FCM
token.

FCM is the common delivery API on both platforms: Firebase maps the token to
Android delivery directly and to APNs for the iOS build. The native application
still needs its Firebase Android and iOS configuration, notification
permission handling, an Android channel named `mdbase-updates`, and the APNs
key uploaded to Firebase.

Managed delivery is convenient for a personal or single-owner application, but
it has a real security consequence: the Connect sender identity can send a
notification to installations in every Firebase project that grants it send
permission. Connect cannot read application data through that permission and
does not store the application's APNs key, but compromise or misuse of the
sender could produce misleading notifications. Use a dedicated Firebase
project per environment, grant only `cloudmessaging.messages.create`, keep
staging and production separate, and revoke the grant if the integration is no
longer used.

FCM registration tokens and Web Push endpoint/key material are sensitive
routing identifiers rather than sender credentials. Connect stores them in its
control-plane database so delivery survives restarts. Restrict access to that
database and its backups; disclosure could enable delivery targeting or spam,
but does not grant access to collection records.

For an application distributed to a broader audience, prefer the signed
webhook mode below. It keeps Firebase and Apple credentials entirely in the
developer's infrastructure.

## Developer webhook delivery

Declare one HTTPS endpoint:

```json
{
  "notifications": {
    "criteria": [{
      "id": "task.changed",
      "event": {
        "id": "mdbase.record.modified",
        "version": "1.0.0"
      },
      "presentation": {
        "title": "Tasks changed"
      }
    }],
    "native_delivery": {
      "mode": "webhook",
      "url": "https://api.tasks.example/webhooks/mdbase"
    }
  }
}
```

Connect creates one durable webhook delivery for each matched signal; no
device channel is registered with Connect. The body contains the opaque
connection ID and notification wake-up hint only:

```json
{
  "type": "mdbase.notification.webhook",
  "version": 1,
  "delivery_id": "019...",
  "connection_id": "019...",
  "notification": {
    "type": "mdbase.notification",
    "version": 1,
    "signal_id": "019...",
    "criterion_id": "task.changed",
    "cursor": "42",
    "presentation": {
      "title": "Tasks changed",
      "body": "Open Worklog to see the latest changes.",
      "tag": "task-changes"
    }
  }
}
```

Verify the signature over the exact raw request body before parsing or
enqueueing work. Each delivery carries `mdbase-webhook-id`,
`mdbase-webhook-timestamp` (Unix seconds), `mdbase-webhook-key-id` and
`mdbase-webhook-signature: v1=<base64url>`. The signature is Ed25519 over the
UTF-8 bytes of `<id>.<timestamp>.<raw body>`, made with the key whose `kid`
matches `mdbase-webhook-key-id`. Reject the delivery if the timestamp is more
than five minutes from your clock or if the body's `delivery_id` differs from
the signed header, then claim the delivery before doing work:

```ts
if (await deliveries.claim(event.delivery_id)) {
  await sendThroughYourInfrastructure(event.connection_id, event.notification);
}
```

Fetch and cache keys from
`GET /v1/notifications/webhook-signing-keys` (Ed25519 JWKs). Persist
`delivery_id` before doing work: Connect treats any 2xx response as success and
otherwise retries with leases and exponential backoff. A `Retry-After` header
is respected for retryable responses.

Webhook URLs must use HTTPS. Connect blocks credentials, redirects, loopback,
link-local, private, and otherwise non-public DNS results to prevent server-side
request forgery. Do not use the webhook as record data or authorization proof;
read current state through the ordinary authorized collection API.

## Payload and recovery model

All delivery modes contain only `signal_id`, `criterion_id`, an opaque
authority cursor, and static presentation. The webhook additionally includes
opaque `delivery_id` and `connection_id` values so a developer service can
deduplicate and route work. Treat every notification as a wake-up hint: after
opening, query the collection through the ordinary authorized API. The
underlying record may no longer match.

The authority journals the triggering event and runtime run atomically. Action
invocation IDs become signal IDs, making retries idempotent. Connect uses
durable delivery rows, leases, bounded exponential backoff, and permanent
endpoint disabling. Revoking a grant disables both evaluation and delivery.
Registering a changed declaration creates a new exact application version and
never broadens or rewrites an existing grant.

## Control-plane deployment

Enable only the transports the deployment needs.

Web Push requires one stable VAPID keypair:

```text
MDBASE_CONNECT_VAPID_SUBJECT=mailto:ops@example.com
MDBASE_CONNECT_VAPID_PUBLIC_KEY=...
MDBASE_CONNECT_VAPID_PRIVATE_KEY=...
```

Managed FCM uses Google Application Default Credentials, or an explicit JSON
service-account credential:

```text
MDBASE_CONNECT_FCM_ENABLED=1
MDBASE_CONNECT_FCM_CREDENTIALS_JSON={"type":"service_account",...}
```

Prefer workload identity/ADC where the host supports it. The sender identity
needs only `cloudmessaging.messages.create` on each opted-in application
project.

Signed webhooks require a stable Ed25519 private key and key ID:

```text
MDBASE_CONNECT_WEBHOOK_SIGNING_KEY_ID=connect-2026-07
MDBASE_CONNECT_WEBHOOK_SIGNING_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----...
MDBASE_CONNECT_WEBHOOK_PREVIOUS_PUBLIC_KEYS_JSON=[{"kty":"OKP",...}]
```

During rotation, publish the old public JWK through
`MDBASE_CONNECT_WEBHOOK_PREVIOUS_PUBLIC_KEYS_JSON` while deliveries signed by
it might still be in flight. The hosted provider also requires
`MDBASE_CONNECT_CONTROL_PLANE_URL` and the existing internal provider
credential. `MDBASE_CONNECT_HOSTED_NOTIFICATION_INTERVAL_SECONDS` controls
durable source-outbox recovery and defaults to five seconds.

## mdbase-next timer service (off by default)

`MDBASE_NEXT_TIMERS=1` turns on the mdbase-next opaque timer service. It is the
same for local, synced and end-to-end collections.

- **Routes.** Apps call `/v1/next/collections/:collection/timers/:namespace` with
  their access token. The old-SDK shim uses `/internal/v1/next/timers/:grant/...`.
  The daemon's legacy-layer route waits for device proof of possession (SEC-043).
- **What it stores.** Timers are keyed by grant, namespace and the app's opaque
  ID. The service stores the criterion and a UTC fire time, plus `data` only for
  hosted (cloud copy) collections.
- **Firing.** The control-plane worker fires due timers. Each fired generation
  becomes one row in `next_timer_events`, with data per
  `mdbase.runtime.timer.fired@1.0.0`. Consumers read those events and record
  receipts in `next_timer_event_receipts`. The `notifications` consumer turns
  each event into an opaque signal for the delivery paths above.
- **Revocation.** Revoked grants have their timers cancelled.
- **Retention.** Fired and cancelled timers, events and receipts are deleted after
  7 days, once every consumer has handled the event. They are a history of
  reminder times, which for local and end-to-end collections is the only thing
  mdbase holds about them. Database backups keep them until the backups expire.
  - **Hard ceiling.** Events older than 14 days are deleted whether or not every
    consumer has handled them, so a stalled consumer can't hold history.
  - **Metric `timer_event_hard_ceiling_deleted`** (log line "privacy-safe
    Connect metric") counts those deletions.
  - **Alert.** `timer_event_consumer_lag` is logged when a consumer's oldest
    unhandled event is over an hour old. Alert on it.
- **Device-approved grants.** Timer calls, channel registration, event
  consumption and push and webhook delivery all use one grant resolver. A grant
  on a Private (`e2e`) collection is usable only after a computer serving the
  collection reports its sealed approval (`POST /v1/next/grants/:grant/approval`,
  [next-grant-policy.md](next-grant-policy.md)), and only for the operations
  that approval kept: without `background.schedule` it can list timers but not
  schedule them. The daemon reports each approval it applies, including ones
  already in the log when it starts. Until a report arrives the grant is
  unusable (`403`, reason `grant_not_usable` for channels).
- **Cutover.** `pnpm --filter @mdbase/connect-server next:timers copy-hosted
  <collection>` copies a hosted collection's active timers. It reads
  `MDBASE_NEXT_PROVIDER_DATABASE_URL`.

The contract is mdbase-next `docs/contracts/timer-service-api.md`.

Push targets can be sealed at rest with AES-256-GCM:

```text
MDBASE_NEXT_PUSH_TOKEN_KEY_ID=push-2026-10
MDBASE_NEXT_PUSH_TOKEN_KEY=<base64url, 32 bytes>
MDBASE_NEXT_PUSH_TOKEN_PREVIOUS_KEYS={"push-2026-07":"<base64url>"}
```

With a key set:
- new registrations store only the sealed target, plus the existing hashes for
  uniqueness;
- `next:timers seal-push-targets` seals existing rows and re-seals rows under a
  previous key.

**Before rolling back** to a release that predates sealing, run
`next:timers unseal-push-targets`. Otherwise that release sees incomplete targets
and disables those channels until the apps register again.
