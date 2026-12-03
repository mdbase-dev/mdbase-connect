# SDK: application access and step-up

`createMdbase` replaces the Connect session's `authorize(target)`:
`signIn()` (sign in or choose), `reauthorize()` (the open or requested
collection, `authorize("selected")`), `approve(id)` (`{collectionId}`) and
`chooseAnother()`. Call them from the user gesture; the SDK reserves the popup,
and a `signal` replaces `timeoutMs`. There is no per-call capability list
(`requestCapabilities`, `requestOperations`, `ensure*`): approval always asks for
the declaration's groups.

`effectiveCapabilities(declaration, connection)` compares the declaration's v2
required and optional groups with the current session's negotiated hello grant,
for step-up UI only, and returns `{values, requiredAvailable, missing}` (null
without a v2 contract). It does not refresh permissions or authorize an
operation; native operation checks remain authoritative. For write access after
a read-only grant, show `missing` and call `reauthorize()`. Reauthorization still
requires user approval and may return another restricted grant.

An approval can also grant, withdraw or replace reminders (`connection.timers`)
for the collection that is already open. The collection is not reopened. Each
tab showing it gets new ports onto the same open replica, and pending writes
stay there. The phase reads `opening` briefly while the tab takes the new
ports, then `phase.connection` is a new connection whose `timers` follows the
consent, and `subscribe` listeners are called. No reload is needed. An approval
that leaves the reminder consent unchanged keeps the same connection.

## Optional file actions at the moment of use

Declare a file action the app needs only sometimes (adding an image, say) in
`requirements.files.optional`, and ask for it the first time the person does
that, from the same click:

```ts
const result = await app.requestAccess({files: ["add"]}, {reason: "Insert images into your notes"});
if (result.status === "granted") await connection.files.upload(path, image);
else if (result.status === "declined") show(describeError("access_declined"));
else if (result.status === "outcome_unknown") show(describeError("outcome_unknown"));
// A cancelled result has reason "closed", "expired" or "aborted".
```

`requestAccess` resolves `granted` at once, with no window, when the action is
already allowed (required, or allowed earlier). Otherwise it opens Connect for
the open collection with the one-line `reason` (at most 140 characters). The
connection stays open and the app keeps its state. An action the manifest does
not declare rejects with `access_undeclared`. Until the person allows it,
`files.upload` (and `replace`, `move`, `delete` when optional) rejects with a
`forbidden` error whose reason is `access_required`; its `describeError` copy
has an "Allow" action that should call `requestAccess`. `files.grant` leaves out
writes not yet allowed.

If the SDK loses track of the receipt, the result is `outcome_unknown`. Its
`requestId` identifies the consent request (null when the SDK never observed
the ID). This ID belongs to the approval, before any file mutation.

File-action consent is advisory on an installation device: Connect records the
person's choice and the SDK enforces it, but the app's own replica is not
narrowed by it.

The Private relay chooser lists the optional file actions it grants. On an
open relay connection, `requestAccess` returns `granted` when the current
grant covers every requested action and its approval listed each optional
action. An earlier approval can still open the collection. For an optional
action it did not list, the SDK returns
`{status: "unavailable", reason: "private_relay"}`. Offer a button that calls
`app.reauthorize()` from a user gesture. After the person approves the
collection again, retry the original file access request.

A Private relay running replica API 1.0 or 1.1 cannot report the scope of a
file grant. On that connection, `files.grant` is `null` and `requestAccess`
returns `{status: "unavailable", reason: "private_relay"}` for required and
optional actions. Reporting the grant scope requires replica API 1.2 or later.

In the browser's unsynced collection, asking for an optional file action
returns `{status: "unavailable", reason: "until_connected"}`. A request for
required actions still returns the connection's current actions.
