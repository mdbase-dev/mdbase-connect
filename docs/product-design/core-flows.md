# Core product flows

Status: interaction specification

These flows turn the product principles into a consistent sequence across the
desktop connector and account portal. They do not change the authorization or
collection model described in the architecture documents.

## Shared decision pattern

Every consequential flow should answer five questions in this order:

1. **Who is acting?**
2. **Which collection is affected?**
3. **What exact actions are possible?**
4. **Where does the authority live?**
5. **How can the user stop or reverse this later?**

The final action uses a concrete verb and object. Prefer `Allow Worklog`,
`Pause remote access`, or `Revoke from this computer` over `Continue`,
`Confirm`, or `Manage`.

## Add a local collection

Goal: register an existing mdbase collection or create one without implying
that files are uploaded.

1. The Collections view offers `Add existing folder` and `Create collection`.
2. The native folder chooser establishes the local path.
3. The connector validates `mdbase.yaml` and shows the collection name.
4. The collection appears in the list with `On this computer`.
5. Success copy states that registration does not move or copy the files.

If the folder duplicates the identity of another registered collection, keep
the selected local path visible and offer `Register copy`. Before that action,
state that Connect will write a new identity only to the selected copy's
`mdbase.yaml`, will not change the original, and will treat the copy as a
separate collection with independent app links and approvals. Never silently
rewrite either identity.

If validation fails, keep the selected path visible locally and explain the
specific repair. Never send that path to the portal or control plane.

Removing a collection is not deletion. The confirmation and completion message
must both say that its files remain on disk.

## Connect this computer

Goal: pair the connector to an account without making account infrastructure
feel like a storage migration.

1. Desktop explains that the portal supplies identity and routing.
2. The browser opens a signed-in pairing decision.
3. The portal names the computer and account.
4. The user approves the computer.
5. Desktop updates automatically and reports `Connected securely`.

No token is copied. Pairing copy explicitly states that collection paths remain
local. If the browser cannot complete the flow, preserve the pending state and
offer a retry rather than restarting silently.

## Authorize an application

Goal: let the user make one informed decision about one application and one
collection.

Access is granted to a whole collection. The decision adapts to the number of
compatible collections. When no compatible collection exists and the account
can create one, open directly on creating a collection with a suggested name
from the app and an enabled primary action to create it and continue, keeping
desktop folder setup as a secondary note. When one valid collection is
available, open directly on the access review, which names that collection with
a `Change` action. When several are available, show what the application
requests, then ask the user to choose one; never preselect an ambiguous target.
Creation, desktop handoff, and unavailable collections stay under `Add or
connect another collection` until required. If a chosen collection becomes
unavailable during review, return to the choice and say why.

The page reads from identity to consequence:

1. Application name, origin in mono, trust guidance, and request expiry.
2. Before a collection is chosen: the requested access as a read-only list,
   with higher-impact items marked, and any collection setup the request adds.
3. The collection, marked `Already connected` when the application has access.
4. One list of permissions. Required permissions are fixed and labelled;
   optional ones have a checkbox on the same row. Higher-impact permissions
   carry a warning dot and label. On reauthorization, permissions the
   application does not already have are marked `New`. File actions follow as
   rows under their folder scope.
5. Collection changes that approval will make.
6. Optional content-free notification rules.
7. A sentence stating what the application can use and for how long, the
   higher-impact access included, and why approval is unavailable if it is.
8. `Deny` and `Allow access` (`Set up and allow access` when setup applies).

Optional permissions start selected, except higher-impact ones (deleting
records or files, managing definitions), which start denied and must be chosen.
Describe mandatory type or configuration setup as a consequence, not a choice.
Show type mapping controls only when the collection offers a real existing-type
alternative; keep contract identifiers under `Expert details`. An unavailable
collection stays explainable, but cannot be selected. Preserve the in-progress
collection and permission review for the browser session.

Approval returns the user to the requesting application; if the redirect does
not happen, offer a link back. Denial is a complete outcome, not an error. An
expired or already answered request says so instead of loading indefinitely.
Downloaded files normally keep access only while open, so their review does not
promise lasting access.

## Review and revoke access

Goal: make continuing access and the exact revocation state legible.

Group grants by application, then list each collection separately. Each row
shows:

- collection name;
- application origin;
- connection date;
- contract scope, when present;
- allowed operations;
- `Save` and `Revoke`.

An application-level action may revoke every grant on the current computer.
The confirmation names both the application and the boundary. A local
connector confirms unbound local revocation after enforcing it; log-bound grants
follow the [revocation status contract](../next-grant-policy.md#revocation-status).
Connect disables its hosted
credentials locally first, shows `Revoking` while provider confirmation is
pending, and shows `Revoked` only after the hosted data authority confirms it.
Never turn a provider outage into a false success message.

## Pause remote access

Goal: provide an immediate, reversible safety control without implying that
grants were deleted.

- The control lives in desktop, where local authority is enforced.
- The label is `Pause remote access`.
- Paused state uses the paused status glyph plus the text
  `Remote access paused`.
- Existing grants remain visible and unchanged.
- Resume is available from the same control.
- The activity log records requests denied by the paused policy.

Do not describe pause as offline, disconnected, or revoked.

## Online and offline behavior

Users should understand availability without choosing a transport.

| Context | Label | Product behavior |
| --- | --- | --- |
| Computer has no portal configured | `Local only` | Local collection work remains available |
| Connector has portal configuration but no route | `Connector offline` | Remote requests cannot currently reach it |
| Connector has a secure route | `Connected securely` | Authorized remote requests can reach the authority |
| User disabled remote access | `Remote access paused` | Connector rejects remote requests locally |
| Browser uses loopback | `Connected directly` | Same-computer requests use the local connector |
| Browser uses relay | `Connected through mdbase` | Encrypted requests use the relay |
| Managed authority | `Hosted by mdbase` | The hosted provider is authoritative |

Direct and relay routes are automatic. Never present them as storage modes or
ask the user to select one. If direct access is unavailable, fallback should be
quiet unless the route explains a failure or materially affects the task.

## Hosted collection

Goal: create a managed collection without making the application contract the
storage model.

1. The portal offers a plain mdbase collection or a compatible starting
   template when a request needs one.
2. The user names the collection.
3. The interface labels its authority as `Hosted by mdbase`.
4. Optional types or contracts are described as setup added to the collection.
5. The collection remains an mdbase collection that other compatible apps may
   use.

Avoid language such as `Worklog database`. Prefer `mdbase collection with
work-item records`.

## Failure and recovery

Errors stay attached to the action that failed and preserve the user's work.

- Pairing failure keeps the desktop's pending context.
- Authorization failure keeps the chosen collection and narrowed permissions.
- Offline state explains what is unavailable and what still works.
- A stale or incompatible collection explains the missing capability.
- Retry actions use the same authorization boundary as the original action.

Unsent note edits have a versioned recovery copy in this browser, isolated by
Connect server, collection, and record path. Copies expire after seven days and
are removed after confirmed saving or explicit discard. On reopening a note,
offer `Restore unsaved edits` and `Discard recovered edits`; do not write on load.
A newer base or changed edited metadata requires conflict review. If browser
storage is unavailable or full, explicitly warn that unsaved edits cannot be
backed up. This is separate from exact recovery of an already submitted write.

Synced-folder conflicts first offer `Review versions`. Show exact Markdown
(including frontmatter) differences, or paths, byte sizes, and digests for binary
files. Explain deletion and replacement consequences before offering a winner.
A changed decision or changed bytes requires a fresh review; previews never
weaken the resolution precondition. Contents travel only between the locally
authorized mirror and desktop, never through an account-management snapshot.

Opening a collection loads its structural inventory and selected note. Other
note bodies load when search or backlinks needs them, rather than automatically
transferring the whole collection. Search and backlinks report incomplete work
until hydration finishes and keep failures retryable.

Never expose raw relay, OAuth, encryption, or provider errors as the primary
message. Expert detail may follow a plain-language summary.

## Product writing

Use:

- `collection`, not `workspace` or `vault`, unless quoting another product;
- `application access`, not `integration`;
- `on this computer`, not `local instance`;
- `hosted by mdbase`, not `in the cloud`;
- `through mdbase`, not `via relay`;
- `allow`, `deny`, `pause`, `resume`, `remove`, and `revoke`.

Keep local, hosted, online, offline, paused, and revoked distinct. These words
describe different boundaries and should never be used interchangeably.
