// Two independent SDK sessions on the local collection of the fixture daemon.
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { readLocalLink } from "@mdbase-dev/sdk/node";
import { liveRooms, roomText } from "@mdbase-dev/sdk/room";
import { connect, generateKeyPair, localLinkConnector } from "@mdbase-dev/sdk/thin-client";
import { Frames } from "../dist/room/messages.js";
import { roomEntryPush, roomFramePush } from "../dist/wire.js";

const [stateDir, collection] = process.argv.slice(2);
assert(stateDir && collection, "explicit isolated daemon profile and collection required");
const staticKey = generateKeyPair();
async function attach(name) {
  return connect({
    connector: localLinkConnector({
      collection, localOnly: true, staticKey, link: () => readLocalLink(stateDir),
      webSocket: url => new WebSocket(url, { headers: { Origin: "app://obsidian.md" } }),
    }),
    app: { name, version: "1" },
    features: ["fence"],
    reconnect: false,
    signal: AbortSignal.timeout(15000),
  });
}

async function until(description, check) {
  const deadline = Date.now() + 15000;
  while (!check()) {
    assert(Date.now() < deadline, description);
    await pause(15);
  }
}

const plugin = await attach("mdbase for Obsidian");
let peer;
const leases = [];
try {
  peer = await attach("link peer");
  const write = await plugin.create({ path: "room.md", document: "Hello\n" });
  await write.confirmed;
  const id = write.recordId;
  const participants = [plugin, peer];
  const states = [[], []];
  for (const [i, client] of participants.entries()) {
    assert(await client.presence.supported());
    assert(client.hello.features.includes("room-v1"));
    client.presence.subscribe(id, list => { states[i] = list.map(p => p.state); });
    await client.presence.join(id, i === 0 ? "plugin reading" : "peer reading");
  }
  await until("each session sees the other's presence", () =>
    states[0].includes("peer reading") && states[1].includes("plugin reading"));
  plugin.presence.update(id, "plugin editing");
  await until("peer sees the change", () => states[1].includes("plugin editing"));

  const updates = [0, 0];
  const entries = [[], []];
  for (const [i, client] of participants.entries()) {
    const session = await client.ready();
    const received = new Frames();
    session.onPush("room_frame", raw => {
      const frame = roomFramePush.dec(raw);
      if (frame.record === id && frame.writer && received.join(frame.frame)?.t === "update") updates[i]++;
    });
    session.onPush("room_entry", raw => {
      const entry = roomEntryPush.dec(raw);
      if (entry.record === id && entry.data?.length && !entry.reset) entries[i].push(entry);
    });
    const lease = await client.records.open(id, { room: liveRooms });
    leases.push(lease);
    await until("session joins live room", () => lease.session.getSnapshot().room?.status === "live");
  }
  const [a, b] = leases.map(lease => roomText(lease.session.getSnapshot()));
  assert.equal(a.toString(), "Hello\n");
  assert.equal(b.toString(), "Hello\n");
  const beforePeer = updates[1];
  a.insert(0, "A ");
  await until("plugin typing reaches peer", () => updates[1] > beforePeer && b.toString() === "A Hello\n");
  const beforePlugin = updates[0];
  b.insert(0, "B ");
  const body = "B A Hello\n";
  await until("peer typing reaches plugin", () => updates[0] > beforePlugin && a.toString() === body);
  assert.equal((await leases[0].session.flush()).ok, true);
  await until("both sessions receive the final room checkpoint", () =>
    entries.every(list => list.some(entry => entry.body === body)));
  assert.deepEqual(entries[0].find(e => e.body === body), entries[1].find(e => e.body === body));
  assert.equal((await peer.get(id, { include: { body: true } })).body, body);
  console.log("PASS: plugin link presence, bidirectional typing and confirmed room checkpoint");
} finally {
  for (const lease of leases) lease.release();
  peer?.close();
  plugin.close();
}
