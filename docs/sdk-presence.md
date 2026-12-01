# SDK: presence

Presence shows who else has a record open and what they say they are doing
there. It is for display. It is never a lock: a peer shown as editing does not
stop anyone saving, and a save can still conflict.

```ts
const client = /* an MdbaseClient */;
if (!(await client.presence.supported())) return; // show nothing

// Show this session on the record.
await client.presence.join(record.id, { editing: false });
// Change what it says; faster than 10 a second coalesces to the latest.
client.presence.update(record.id, { editing: true });

// Watch everyone else on it.
const stop = client.presence.subscribe(record.id, (peers) => {
  for (const peer of peers) {
    peer.session;  // 16 bytes, the same for as long as that peer stays joined
    peer.account;  // account UUID when the replica can vouch for it
    peer.app;      // app label; a hint, not an authority
    peer.state;    // whatever that peer passed to join/update
  }
});

// When the record closes.
stop();
await client.presence.leave(record.id);
```

`state` is any plain value up to 4 KiB. Agree its shape between the apps that
will read it; the SDK does not interpret it.

## What the list means

- It never contains the watching session itself. Another tab or app on the same
  device is a peer like any other.
- `account` comes from the watching device's own verified copy of the
  collection's policy, not from what the peer claims. Resolve it to a name with
  the people directory ([sdk-people.md](sdk-people.md)). It is absent for a
  session the replica cannot attribute.
- A peer stays listed until it leaves, its app closes or its connection to the
  collection ends. Nothing expires on a clock, and nothing is sent while
  nothing changes.
- A peer whose network drops without closing the connection notices within
  about 40 seconds and shows only local sessions, but everyone else keeps
  listing it until the service sees that connection end. That can take minutes.
  Treat the list as "was here recently", never as proof that someone is
  reachable now.
- While this device is offline the list holds only sessions on this device. It
  fills again when the connection is back.
- A web app whose tabs are all hidden suspends its connection after pending
  writes are sent, so it drops out of other people's lists and returns when a
  tab is shown.

## Where it works

`supported()` is false, `join` rejects with `unavailable` (reason
`not_implemented`) and a subscription stays empty when:

- the runtime the app was built against predates presence;
- the collection is reached through the hosted replica (a server or integration
  using a grant against a hosted collection). An app opened with `createMdbase`
  runs its own replica and has presence on hosted and private collections alike.

A local-only collection has presence between the sessions on that device.

## Limits

A replica serves 16 records with presence at a time and 16 joined sessions per
record; past either, `join` rejects with `rate_limited` and a new subscription
stays empty. Leave and unsubscribe records the user has closed.

## Testing

`MemoryReplica` serves presence between its clients. Pass `presence: false` to
exercise the unsupported path.
