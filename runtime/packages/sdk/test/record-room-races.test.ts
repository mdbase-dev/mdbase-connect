// Record sessions in a live room when events race: a release, a flush, a
// reconnect or a peer's save landing between two steps of another. Over
// MemoryReplica, with the fixture of record-room.test.ts.
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { Float64 } from "../src/cbor.js";
import { Write } from "../src/client.js";
import { uuid } from "../src/codec.js";
import { mdbaseError } from "../src/errors.js";
import { memoryWriteLedgerStore } from "../src/index.js";
import { DEADLINE_MS } from "../src/request-deadline.js";
import { liveRooms } from "../src/room/index.js";
import { Room } from "../src/room/room.js";
import { connect } from "../src/thin-client.js";
import type { FramePort } from "../src/transport/port.js";
import { revisionOf } from "../src/values.js";
import { clientFrame, roomEntryPush, roomJoinResult } from "../src/wire.js";
import { BODY, clients, fixture, leases, live, saved, shows, snap, text } from "./record-room.fixture.js";

function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

it("keeps text taken back while its checkpoint was on its way, when the lease is released", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    f.replica.stallConfirmations();
    text(a).insert(text(a).length, "Temporary\n");
    await vi.waitFor(() => expect(f.stored().body).toBe(BODY + "Temporary\n"), { timeout: 3000 });
    text(a).delete(BODY.length, "Temporary\n".length);
    expect(text(a).toString()).toBe(BODY);
    a.release();
    f.replica.confirmAll();
    f.replica.stallConfirmations(false);
    const reopened = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(reopened);
    expect(await reopened.session.flush()).toMatchObject({ ok: true, record: { body: BODY } });
    expect(f.stored().body).toBe(BODY);
});

it("hands back unsaved text when the session may no longer write", async () => {
    const capabilities = ["collection.read", "records.edit"];
    const f = await fixture({ capabilities });
    const c = await f.client();
    const a = await f.open(c);
    text(a).insert(0, "Typed as a writer. ");
    capabilities.splice(1, 1);
    // The next roster push carries the changed writer flag.
    const other = await f.client();
    await other.call("room_join", new Map([[0, uuid.enc(f.record.id)]]));
    await new Promise(resolve => setTimeout(resolve, 15));
    a.release();
    const reopened = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(reopened);
    expect(snap(reopened).body).toBe("Typed as a writer. " + BODY);
});

it("saves through the room when a lease is released, so a peer that holds the same typing does not repeat it", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    const b = await f.open(await f.client());
    const addition = "Shared ending\n";
    text(a).insert(text(a).length, addition);
    await shows(b, BODY + addition);
    a.release();
    const again = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
    leases.push(again);
    expect(await again.session.flush()).toMatchObject({ ok: true });
    expect(await b.session.flush()).toMatchObject({ ok: true });
    expect(f.stored().body).toBe(BODY + addition);
});

it("asks for the room again on a new connection when the first join was lost with the old one", async () => {
    const f = await fixture();
    const inner = f.replica.connector();
    let dropped = false;
    const c = await connect({
        connector: { description: inner.description, async open(...args) {
            const out = await inner.open(...args);
            const send = out.port.send.bind(out.port);
            out.port.send = (frame) => {
                const request = clientFrame.dec(frame);
                if (!dropped && request.kind === "request" && request.method === "room_join") {
                    dropped = true;
                    out.port.close();
                    return;
                }
                send(frame);
            };
            return out;
        } },
        app: { name: "review", version: "1" }, reconnect: { minDelayMs: 1, maxDelayMs: 5 }
    });
    clients.push(c);
    const a = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(a);
    await vi.waitFor(() => expect(dropped).toBe(true));
    await c.get(f.record.id);
    await live(a);
});

it("catches up on typing it missed while its connection was away", async () => {
    const f = await fixture();
    const a = await f.open(await f.client());
    const inner = f.replica.connector();
    const resume = gate();
    let close: (() => void) | undefined;
    let joins = 0;
    const bClient = await connect({
        connector: { description: inner.description, async open(...args) {
            if (close) await resume.promise;
            const out = await inner.open(...args);
            close = () => out.port.close();
            const send = out.port.send.bind(out.port);
            out.port.send = (frame) => {
                const request = clientFrame.dec(frame);
                if (request.kind === "request" && request.method === "room_join") joins++;
                send(frame);
            };
            return out;
        } },
        app: { name: "review", version: "1" }, reconnect: { minDelayMs: 1, maxDelayMs: 5 }
    });
    clients.push(bClient);
    const b = await f.open(bClient);
    f.replica.stallConfirmations();
    close!();
    await vi.waitFor(() => expect(f.replica.sessionCount).toBe(1));
    text(a).insert(0, "Missed. ");
    resume.resolve();
    await vi.waitFor(() => expect(joins).toBe(2));
    await shows(b, "Missed. " + BODY);
});

it("says so when a flush runs out of time before the replica has answered for the last checkpoint", async () => {
    const f = await fixture();
    const ledger = memoryWriteLedgerStore();
    const releaseSubmit = gate();
    const put = ledger.put.bind(ledger);
    vi.spyOn(ledger, "put").mockImplementationOnce(async entry => {
        await releaseSubmit.promise;
        await put(entry);
    });
    const a = await f.open(await f.client({ ledger }));
    text(a).insert(0, "Keep me. ");
    // Nothing says yet whether the checkpoint will land, so the text cannot be
    // written on top of it or instead of it.
    expect(await a.session.flush({ timeoutMs: 200 })).toMatchObject({ ok: false, problem: { code: "unavailable", reason: "room_checkpoint_unsettled" } });
    expect(snap(a)).toMatchObject({ state: "error", dirty: true, body: "Keep me. " + BODY, room: null });
    releaseSubmit.resolve();
    expect(await a.session.flush()).toMatchObject({ ok: true, record: { body: "Keep me. " + BODY } });
    expect(f.stored().body).toBe("Keep me. " + BODY);
});

it("saves frontmatter with draft checkpoints on while a peer saves the body", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c, { checkpoint: { scope: crypto.randomUUID() } });
    const b = await f.open(await f.client());
    const received = gate();
    const resume = gate();
    const awaitReceipt = c.awaitReceipt.bind(c);
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await awaitReceipt(...args);
        received.resolve();
        await resume.promise;
        return receipt;
    });
    a.session.patchFrontmatter({ title: "New title" });
    const flush = a.session.flush();
    await received.promise;
    text(b).insert(0, "Peer. ");
    expect(await b.session.flush()).toMatchObject({ ok: true });
    resume.resolve();
    const result = await flush;
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(snap(a)).toMatchObject({ state: "saved", checkpoint: { needsReview: false } });
});

it("keeps handed-back text when its pending write is refused after the record moved", async () => {
    const f = await fixture();
    const a = await f.open(await f.client());
    text(a).insert(0, "Handed. ");
    f.replica.editElsewhere(f.record.id, { body: BODY + "Theirs\n" }, { snapshot: true });
    await vi.waitFor(() => expect(snap(a).room).toBeNull());
    f.replica.stallConfirmations();
    expect(await a.session.flush({ timeoutMs: 400 })).toMatchObject({ ok: true, saved: "on_device" });
    // What the record shows while the write is pending is the replica's merge.
    expect(snap(a)).toMatchObject({ state: "saved_on_device", body: "Handed. " + BODY + "Theirs\n" });
    f.replica.reject(snap(a).lastReceipt!.mutation);
    f.replica.editElsewhere(f.record.id, { body: "Peer instead\n" });
    f.replica.stallConfirmations(false);
    await vi.waitFor(() => expect(snap(a)).toMatchObject({ state: "conflict", body: "Handed. " + BODY, remote: { body: "Peer instead\n" } }));
});

it("merges handed-back text against the latest record when the checkpoint has landed and a peer saved after it", async () => {
    const f = await fixture();
    const c = await f.client();
    const submit = c.submit.bind(c);
    const deliver = gate();
    vi.spyOn(c, "submit").mockImplementationOnce(async (...args) => {
        // The SDK has received the entries, but the checkpoint caller has not
        // yet received its submit reply.
        const write = await submit(...args);
        await deliver.promise;
        return write;
    });
    const a = await f.open(c);
    text(a).insert(text(a).length, "First add\n");
    await saved(a, BODY + "First add\n");
    const peer = BODY + "First add\nPeer add\n";
    f.replica.editElsewhere(f.record.id, { body: peer });
    await shows(a, peer);
    text(a).insert(text(a).length, "Last add\n");
    a.release();
    deliver.resolve();
    const again = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(again);
    const update = vi.spyOn(c, "update");
    const result = await again.session.flush();
    expect(update.mock.calls[0]![1].bodyBaseText, JSON.stringify(result)).toBe(peer);
    expect(result).toMatchObject({ ok: true, record: { body: peer + "Last add\n" } });
});

it("saves text typed while an earlier flush was reading", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    const resume = f.replica.pauseReads("get");
    const first = a.session.flush();
    text(a).insert(0, "Typed before save. ");
    const second = a.session.flush();
    resume();
    await first;
    const result = await second;
    expect(result).toMatchObject({ ok: true, record: { body: "Typed before save. " + BODY } });
    expect(f.stored().body).toBe("Typed before save. " + BODY);
});

it("lets a new lease join while the released lease's join is still on its way", async () => {
    const f = await fixture();
    const c = await f.client();
    const session = await c.ready();
    const request = session.request.bind(session);
    const delayed = gate();
    const resume = gate();
    let first = true;
    vi.spyOn(session, "request").mockImplementation(async (...args) => {
        const response = await request(...args);
        if (args[0] === "room_join" && first) {
            first = false;
            delayed.resolve();
            await resume.promise;
        }
        return response;
    });
    const lease = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    await delayed.promise;
    lease.release();
    const again = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(again);
    resume.resolve();
    await live(again);
});

it("keeps the body a peer typed when a recovered frontmatter draft is kept", async () => {
    const f = await fixture();
    const checkpoint = { scope: crypto.randomUUID() };
    const a = await f.open(await f.client(), { checkpoint });
    a.session.patchFrontmatter({ title: "My title" });
    f.replica.editElsewhere(f.record.id, { body: BODY + "Peer one\n" });
    await vi.waitFor(() => expect(snap(a).body).toBe(BODY + "Peer one\n"));
    await a.session.keepDraft();
    a.release();
    const latest = BODY + "Peer one\nPeer two\n";
    f.replica.editElsewhere(f.record.id, { body: latest });
    const c = await f.client();
    const again = await c.records.open(f.record.id, { room: liveRooms, autosave: false, checkpoint });
    leases.push(again);
    expect(snap(again).checkpoint?.needsReview).toBe(true);
    await again.session.reviewDraft("mine");
    expect(await again.session.flush()).toMatchObject({ ok: true });
    expect(f.stored().frontmatter.get("title")).toBe("My title");
    expect(f.stored().body).toBe(latest);
});

it("retains a writer's unsaved text when the reconnect joins as a viewer", async () => {
    const capabilities = ["collection.read", "records.edit"];
    const f = await fixture({ capabilities });
    const c = await f.client({ reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    const a = await f.open(c);
    text(a).insert(0, "Keep me. ");
    capabilities.splice(1, 1);
    f.replica.dropConnections();
    await vi.waitFor(() => expect(snap(a).room === null || !snap(a).dirty).toBe(true));
    a.release();
    const b = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(b);
    expect(snap(b).body).toBe("Keep me. " + BODY);
});

it("keeps an undo across a rename that leaves the checkpoint revision valid", async () => {
    const f = await fixture();
    const ledger = memoryWriteLedgerStore();
    const put = ledger.put.bind(ledger);
    const pending = gate(), send = gate();
    vi.spyOn(ledger, "put").mockImplementationOnce(async entry => {
        pending.resolve();
        await send.promise;
        return put(entry);
    });
    const c = await f.client({ ledger });
    const a = await f.open(c);
    text(a).insert(0, "Undone. ");
    await pending.promise;
    text(a).delete(0, "Undone. ".length);
    f.replica.renameElsewhere(f.record.id, "notes/moved.md");
    await vi.waitFor(() => expect(snap(a).record.path).toBe("notes/moved.md"));
    a.release();
    send.resolve();
    await vi.waitFor(() => expect(f.stored().body).toBe("Undone. " + BODY));
    const b = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(b);
    expect(await b.session.flush()).toMatchObject({ ok: true, record: { body: BODY } });
});

it("keeps an unreviewed body across a second reload without a room", async () => {
    const f = await fixture();
    const checkpoint = { scope: crypto.randomUUID() };
    const original = await (await f.client()).records.open(f.record.id, { checkpoint });
    original.session.setBody("My draft");
    await original.session.keepDraft();
    original.release();
    f.replica.editElsewhere(f.record.id, { body: "My draft" });
    const second = await (await f.client()).records.open(f.record.id, { checkpoint });
    expect(snap(second)).toMatchObject({ body: "My draft", checkpoint: { needsReview: true, baseBody: BODY } });
    await second.session.keepDraft();
    second.release();
    f.replica.editElsewhere(f.record.id, { body: "Later remote" });
    const third = await (await f.client()).records.open(f.record.id, { checkpoint });
    leases.push(third);
    await third.session.reviewDraft("mine");
    expect(snap(third).body).toBe("My draft");
});

it("conflicts when a peer changes a newly edited field during readback of a different room field", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    const lookup = c.awaitReceipt.bind(c);
    const waiting = gate(), resume = gate();
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await lookup(...args);
        waiting.resolve();
        await resume.promise;
        return receipt;
    });
    a.session.patchFrontmatter({ title: "Local title" });
    const flush = a.session.flush();
    await waiting.promise;
    a.session.patchFrontmatter({ status: "Local status" });
    f.replica.editElsewhere(f.record.id, { frontmatter: { status: "Peer status" } });
    resume.resolve();
    const result = await flush;
    expect.soft(result).toMatchObject({ ok: false, problem: { code: "conflict" } });
    expect(f.stored().frontmatter.get("status")).toBe("Peer status");
});

it("requires a choice when typing during no-room recovery overtakes a peer body edit", async () => {
    const f = await fixture();
    const c = await f.client();
    const write = await c.update(f.record.id, { body: "First saved" });
    await write.confirmed;
    const lookup = c.awaitReceipt.bind(c);
    const waiting = gate(), resume = gate();
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await lookup(...args);
        waiting.resolve();
        await resume.promise;
        return receipt;
    });
    const a = await c.records.open(f.record.id, {
        recovery: { mutationId: write.mutationId, recordId: f.record.id, baseRevision: null },
    });
    leases.push(a);
    const flush = a.session.flush();
    await waiting.promise;
    a.session.setBody("Later local");
    f.replica.editElsewhere(f.record.id, { body: "Later remote" });
    resume.resolve();
    const result = await flush;
    expect.soft(result).toMatchObject({ ok: false, problem: { code: "conflict" } });
    expect(f.stored().body).toBe("Later remote");
});

it("recovers a refused body merge while another edit of the record is pending", async () => {
    const f = await fixture();
    const c = await f.client();
    const peer = await f.client();
    const a = await f.open(c);
    text(a).insert(0, "Handed. ");
    f.replica.editElsewhere(f.record.id, { body: BODY + "Peer line\n" }, { snapshot: true });
    await vi.waitFor(() => expect(snap(a).room).toBeNull());
    f.replica.stallConfirmations();
    expect(await a.session.flush({ timeoutMs: 250 })).toMatchObject({ ok: true, saved: "on_device" });
    const mutation = snap(a).lastReceipt!.mutation;
    const resume = f.replica.pauseReads("get");
    try {
        f.replica.reject(mutation);
        await peer.update(f.record.id, { patch: { title: "Another pending edit" } });
        expect((await c.receipt(mutation)).state).toBe("rejected");
    } finally {
        resume();
    }
    await vi.waitFor(() => expect(snap(a).record.frontmatter.title).toBe("Another pending edit"));
    expect(snap(a)).toMatchObject({ state: "conflict", body: "Handed. " + BODY });
});

it("preserves an undo when a confirmation was received before its room entry", async () => {
    const f = await fixture();
    const c = await f.client();
    const s = await c.ready();
    const on = s.onPush.bind(s);
    const deferred: Array<() => void> = [];
    vi.spyOn(s, "onPush").mockImplementation((type, callback) =>
        on(type, type === "room_entry" ? payload => deferred.push(() => callback(payload)) : callback));
    const a = await f.open(c);
    const submits = vi.spyOn(c, "submit");
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(deferred).toHaveLength(1), { timeout: 2000 });
    const checkpoint = await submits.mock.results[0]!.value;
    await checkpoint.confirmed;
    expect(f.stored().pending).toBe(false);
    text(a).delete(0, "Temporary. ".length);
    expect(text(a).toString()).toBe(BODY);
    a.release();
    for (const deliver of deferred.splice(0)) deliver();
    const b = await c.records.open(f.record.id, { room: liveRooms, autosave: false });
    leases.push(b);
    expect(await b.session.flush()).toMatchObject({ ok: true, record: { body: BODY } });
});

it("does not flush a pending checkpoint's body as the result of undoing that text", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    f.replica.stallConfirmations();
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(f.stored().body).toBe("Temporary. " + BODY), { timeout: 2000 });
    text(a).delete(0, "Temporary. ".length);
    expect(text(a).toString()).toBe(BODY);
    const result = await a.session.flush({ timeoutMs: 300 });
    f.replica.stallConfirmations(false);
    if (result.ok) expect(result.record.body).toBe(BODY);
    else expect(snap(a).dirty).toBe(true);
});

it("reclaims a released room after its locally pending checkpoint confirms", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    f.replica.stallConfirmations();
    text(a).insert(0, "Final. ");
    await vi.waitFor(() => expect(snap(a).record.state.state).toBe("pending"), { timeout: 2000 });
    a.release();
    f.replica.confirmAll();
    await vi.waitFor(() => expect(c.ledger.getSnapshot().pending).toHaveLength(0));
    expect((await c.get(f.record.id)).state.state).toBe("confirmed");
    for (let i = 0; i < 64; i++) {
        const other = f.replica.seed({ path: 'notes/other-' + i + '.md', body: 'Other' });
        leases.push(await c.records.open(other.id));
    }
});

it("allows a new checkpoint scope after the released room's final save landed", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    text(a).insert(0, "Final. ");
    a.release();
    await vi.waitFor(() => expect(f.stored()).toMatchObject({ body: "Final. " + BODY, pending: false }));
    const b = await c.records.open(f.record.id, { checkpoint: { scope: crypto.randomUUID() } });
    leases.push(b);
    expect(snap(b)).toMatchObject({ state: "saved", body: "Final. " + BODY });
});

it("does not leave a phantom write in the durable ledger when a client with room typing closes", async () => {
    const f = await fixture();
    const ledger = memoryWriteLedgerStore();
    const c = await f.client({ ledger });
    const a = await f.open(c);
    text(a).insert(0, "Closing. ");
    c.close();
    a.release();
    const next = await f.client({ ledger });
    await vi.waitFor(() => expect(next.ledger.getSnapshot().restored).toBe(true));
    expect(next.ledger.getSnapshot()).toMatchObject({ pending: [], rejected: [], saveState: "saved" });
});

it("bounds a second flush by its own deadline while the first read is paused", async () => {
    const f = await fixture();
    const a = await f.open(await f.client());
    const resume = f.replica.pauseReads("get");
    const first = a.session.flush();
    text(a).insert(0, "Second. ");
    const second = a.session.flush({ timeoutMs: 50 });
    try {
        const result = await Promise.race([second.catch(() => ({ ok: false })), new Promise(resolve => setTimeout(() => resolve("still waiting"), 250))]);
        expect(result).toMatchObject({ ok: false });
    } finally {
        resume();
        await Promise.allSettled([first, second]);
    }
});

it("keeps room entries that arrive before the reconnect join answer", async () => {
    const f = await fixture();
    const c = await f.client({ reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    const sampled = gate(), resume = gate(), received = gate();
    c.onSession(s => {
        s.onPush("room_entry", received.resolve);
        const request = s.request.bind(s);
        vi.spyOn(s, "request").mockImplementation(async (...args) => {
            const value = await request(...args);
            if (args[0] === "room_join") {
                sampled.resolve();
                await resume.promise;
            }
            return value;
        });
    });
    const a = await f.open(c);
    const resync = vi.spyOn(Room.prototype, "resync");
    f.replica.dropConnections();
    await sampled.promise;
    const changed = "Landed while joining. " + BODY;
    f.replica.editElsewhere(f.record.id, { body: changed });
    try {
        await received.promise;
    } finally {
        resume.resolve();
    }
    await vi.waitFor(() => expect(resync).toHaveBeenCalled());
    expect(text(a).toString()).toBe(changed);
});

it("separates concurrent unterminated appended lines as the runtime does", async () => {
    const f = await fixture();
    const c = await f.client();
    f.replica.editElsewhere(f.record.id, { body: BODY + "Peer" });
    await (await c.update(f.record.id, { bodyBase: revisionOf(BODY), bodyBaseText: BODY, body: BODY + "Mine" })).confirmed;
    expect(f.stored().body).toBe(BODY + "Peer\nMine");
});

// Delay one successful reply beyond the SDK request deadline on an open connection.
async function delayedReply(f: Awaited<ReturnType<typeof fixture>>, method: string) {
    const inner = f.replica.connector();
    let port!: FramePort;
    const c = await connect({ app: { name: "review", version: "1" }, reconnect: false,
        connector: { ...inner, async open(...args) {
            const opened = await inner.open(...args);
            port = opened.port;
            return opened;
        } }
    });
    clients.push(c);
    const send = port.send.bind(port), receive = port.onframe!;
    let target: number | undefined, held: (() => void) | undefined;
    port.send = value => {
        const frame = clientFrame.dec(value);
        if (target === undefined && frame.kind === "request" && frame.method === method) target = frame.id;
        send(value);
    };
    port.onframe = value => {
        const frame = clientFrame.dec(value);
        if (frame.kind === "response" && frame.id === target) held = () => receive(value);
        else receive(value);
    };
    return { c, held: () => held !== undefined, deliver: () => held?.() };
}

it("cleans up a successful membership when the join reply misses its deadline", async () => {
    const f = await fixture();
    const delayed = await delayedReply(f, "room_join");
    vi.useFakeTimers();
    try {
        const a = await delayed.c.records.open(f.record.id, { room: liveRooms });
        leases.push(a);
        await vi.advanceTimersByTimeAsync(0);
        expect(delayed.held()).toBe(true);
        await vi.advanceTimersByTimeAsync(DEADLINE_MS.control + 1);
        delayed.deliver();
        expect(snap(a).room).toBeNull();
        a.release();
        const peer = await f.client();
        const joined = roomJoinResult.dec(await peer.call("room_join", new Map([[0, uuid.enc(f.record.id)]])));
        expect(joined.members).toHaveLength(0);
    } finally {
        vi.useRealTimers();
    }
});

it("retains the undo when an accepted checkpoint's submit reply times out", async () => {
    const f = await fixture();
    const delayed = await delayedReply(f, "submit");
    const a = await f.open(delayed.c);
    f.replica.stallConfirmations();
    vi.useFakeTimers();
    try {
        text(a).insert(0, "Undo this. ");
        await vi.advanceTimersByTimeAsync(700);
        expect(delayed.held()).toBe(true);
        expect(f.stored().body).toBe("Undo this. " + BODY);
        text(a).delete(0, "Undo this. ".length);
        a.release();
        await vi.advanceTimersByTimeAsync(DEADLINE_MS.write + 1);
        delayed.deliver();
        f.replica.confirmAll();
    } finally {
        vi.useRealTimers();
    }
    f.replica.stallConfirmations(false);
    const b = await delayed.c.records.open(f.record.id, { room: liveRooms });
    leases.push(b);
    expect(await b.session.flush()).toMatchObject({ ok: true, record: { body: BODY } });
});

it("saves when a peer has already applied exactly the newly edited field", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await c.records.open(f.record.id);
    leases.push(a);
    const wait = c.awaitReceipt.bind(c);
    const sampled = gate(), deliver = gate();
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await wait(...args);
        sampled.resolve();
        await deliver.promise;
        return receipt;
    });
    a.session.patchFrontmatter({ title: "New title" });
    const result = a.session.flush();
    await sampled.promise;
    a.session.patchFrontmatter({ status: "done" });
    f.replica.editElsewhere(f.record.id, { frontmatter: { status: "done" } });
    deliver.resolve();
    const settled = await result;
    expect(settled, JSON.stringify(settled)).toMatchObject({ ok: true });
    expect(snap(a)).toMatchObject({ state: "saved", dirty: false });
});

async function recovering() {
    const f = await fixture();
    const c = await f.client();
    const w = await c.update(f.record.id, { body: "Recovered" });
    await w.confirmed;
    const wait = c.awaitReceipt.bind(c);
    const sampled = gate(), deliver = gate();
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await wait(...args);
        sampled.resolve();
        await deliver.promise;
        return receipt;
    });
    const a = await c.records.open(f.record.id, { recovery: {
        mutationId: w.mutationId, recordId: f.record.id, baseRevision: null,
    } });
    leases.push(a);
    await sampled.promise;
    return { a, f, deliver };
}

it("does not acknowledge an unsaved edit to another caller when a queued flush is cancelled", async () => {
    const { a, f, deliver } = await recovering();
    a.session.setBody("Next edit");
    const controller = new AbortController();
    const cancelled = a.session.flush({ signal: controller.signal });
    const save = a.session.flush();
    const observed = cancelled.catch(() => {});
    controller.abort();
    deliver.resolve();
    await observed;
    const result = await save;
    if (result.ok) {
        expect(result.record.body).toBe("Next edit");
        expect(f.stored().body).toBe("Next edit");
    } else {
        expect(snap(a).dirty).toBe(true);
    }
});

it("returns the cancellation result when a no-room flush times out behind background recovery", async () => {
    const { a, deliver } = await recovering();
    const result = a.session.flush({ timeoutMs: 10 });
    const assertion = expect(result).resolves.toMatchObject({ ok: false, problem: { code: "cancelled" } });
    const timer = setTimeout(deliver.resolve, 30);
    try {
        await assertion;
    } finally {
        clearTimeout(timer);
        deliver.resolve();
    }
});

it("keeps a never-dispatched named intent out of the ledger when the client closes", async () => {
    const f = await fixture();
    const ledger = memoryWriteLedgerStore();
    const c = await f.client({ ledger });
    const write = c.update(f.record.id, { body: "Unsent" }, { intent: "named edit" });
    c.close();
    await expect(write).rejects.toThrow();
    const next = await f.client({ ledger });
    await vi.waitFor(() => expect(next.ledger.getSnapshot().restored).toBe(true));
    expect(f.stored().body).toBe(BODY);
    expect(next.ledger.getSnapshot()).toMatchObject({ pending: [], rejected: [], saveState: "saved" });
});

it("checkpoints the handed-back undo across a client reload", async () => {
    const f = await fixture();
    const c = await f.client();
    const checkpoint = { scope: crypto.randomUUID() };
    const a = await f.open(c, { checkpoint });
    f.replica.stallConfirmations();
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(f.stored().body).toBe("Temporary. " + BODY), { timeout: 2000 });
    text(a).delete(0, "Temporary. ".length);
    a.release();
    f.replica.confirmAll();
    await vi.waitFor(() => expect(c.ledger.getSnapshot().pending).toHaveLength(0));
    c.close();
    const again = await (await f.client()).records.open(f.record.id, { room: liveRooms, checkpoint });
    leases.push(again);
    expect(snap(again)).toMatchObject({ body: BODY, checkpoint: { needsReview: true } });
    await again.session.reviewDraft("mine");
    expect(snap(again).body).toBe(BODY);
});

it("keeps an undo handed back while a frontmatter-only write is settling", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    const read = c.awaitReceipt.bind(c);
    const waiting = gate(), settle = gate();
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await read(...args);
        waiting.resolve();
        await settle.promise;
        return receipt;
    });
    a.session.patchFrontmatter({ title: "New title" });
    const save = a.session.flush();
    await waiting.promise;
    f.replica.stallConfirmations();
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(f.stored().body).toBe("Temporary. " + BODY), { timeout: 2000 });
    text(a).delete(0, "Temporary. ".length);
    f.replica.editElsewhere(f.record.id, {}, { snapshot: true });
    await vi.waitFor(() => expect(snap(a).room).toBeNull());
    expect(snap(a).body).toBe(BODY);
    f.replica.confirmAll();
    f.replica.stallConfirmations(false);
    settle.resolve();
    expect(await save).toMatchObject({ ok: true, record: { body: BODY } });
});

it("recovers a pending merged body from its stored draft when reopening without a room", async () => {
    const f = await fixture();
    const checkpoint = { scope: crypto.randomUUID() };
    const c = await f.client();
    const a = await f.open(c, { checkpoint });
    text(a).insert(0, "Local. ");
    f.replica.editElsewhere(f.record.id, { body: BODY + "Peer\n" }, { snapshot: true });
    await vi.waitFor(() => expect(snap(a).room).toBeNull());
    f.replica.stallConfirmations();
    const expected = { ok: true, saved: "on_device", record: { body: "Local. " + BODY + "Peer\n" } };
    expect(await a.session.flush({ timeoutMs: 200 })).toMatchObject(expected);
    await a.session.keepDraft();
    a.release();
    c.close();
    const again = await (await f.client()).records.open(f.record.id, { checkpoint, timeoutMs: 200 });
    leases.push(again);
    const result = await again.session.flush();
    expect(result, JSON.stringify(result)).toMatchObject(expected);
});

it.each(["submit reply", "receipt lookup"] as const)("keeps an undo when the %s reports an unknown outcome", async fault => {
    const f = await fixture();
    const c = await f.client();
    const session = await c.ready();
    const onPush = session.onPush.bind(session);
    // The old room closes before it receives its checkpoint entry.
    vi.spyOn(session, "onPush").mockImplementation((kind, cb) => onPush(kind, kind === "room_entry" ? () => {} : cb));
    const a = await f.open(c);
    const submit = c.submit.bind(c);
    let mutation = "", answer!: () => void;
    const hold = new Promise<void>(resolve => { answer = resolve; });
    vi.spyOn(c, "submit").mockImplementationOnce(async (...args) => {
        const w = await submit(...args);
        await w.confirmed;
        mutation = w.mutationId;
        await hold;
        if (fault === "receipt lookup") throw mdbaseError("outcome_unknown", "submit reply lost");
        return new Write({ mutation, state: "unknown" });
    });
    const receipt = c.receipt.bind(c);
    vi.spyOn(c, "receipt").mockImplementation((id, opts) => id === mutation
        ? Promise.resolve({ mutation, state: "unknown" }) : receipt(id, opts));
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(mutation).not.toBe(""), { timeout: 2000 });
    text(a).delete(0, "Temporary. ".length);
    a.release();
    answer();
    const again = await c.records.open(f.record.id, { room: liveRooms });
    leases.push(again);
    const result = await again.session.flush();
    if (result.ok) expect(result.record.body).toBe(BODY);
    else expect(snap(again).body).toBe(BODY);
});

it("stays saved when the checkpoint and its reversal both precede the submit reply", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    const submit = c.submit.bind(c);
    const deliver = gate(), returned = gate();
    vi.spyOn(c, "submit").mockImplementationOnce(async (...args) => {
        const write = await submit(...args);
        await deliver.promise;
        returned.resolve();
        return write;
    });
    text(a).insert(0, "Temporary. ");
    await saved(a, "Temporary. " + BODY);
    f.replica.editElsewhere(f.record.id, { body: BODY });
    await shows(a, BODY);
    deliver.resolve();
    await returned.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.stored().body).toBe(BODY);
    expect(snap(a)).toMatchObject({ state: "saved", dirty: false });
});

it("keeps an undo when the record returns to the checkpoint revision before dispatch", async () => {
    const f = await fixture();
    const ledger = memoryWriteLedgerStore();
    const put = ledger.put.bind(ledger);
    const waiting = gate(), dispatch = gate();
    vi.spyOn(ledger, "put").mockImplementationOnce(async entry => {
        waiting.resolve();
        await dispatch.promise;
        return put(entry);
    });
    const c = await f.client({ ledger });
    const a = await f.open(c);
    text(a).insert(0, "Undone. ");
    await waiting.promise;
    text(a).delete(0, "Undone. ".length);
    f.replica.editElsewhere(f.record.id, { frontmatter: { status: "review" } });
    await vi.waitFor(() => expect(snap(a).record.frontmatter.status).toBe("review"));
    f.replica.editElsewhere(f.record.id, { frontmatter: { status: "draft" } });
    await vi.waitFor(() => expect(snap(a).record.frontmatter.status).toBe("draft"));
    expect(text(a).toString()).toBe(BODY);
    a.release();
    dispatch.resolve();
    await vi.waitFor(() => expect(f.stored()).toMatchObject({ body: "Undone. " + BODY, pending: false }));
    const again = await c.records.open(f.record.id, { room: liveRooms });
    leases.push(again);
    expect(await again.session.flush()).toMatchObject({ ok: true, record: { body: BODY } });
});

it("chooses the separator from the first terminator within a single merge input", async () => {
    const f = await fixture();
    const c = await f.client();
    const base = "note\r";
    f.replica.editElsewhere(f.record.id, { body: base + "\npeer" });
    await (await c.update(f.record.id, {
        body: base + "mine", bodyBase: revisionOf(base), bodyBaseText: base,
    })).confirmed;
    expect(f.stored().body).toBe(base + "\npeer\nmine");
});

it("saves a native field type changed while the previous value is being acknowledged", async () => {
    const f = await fixture();
    const a = await (await f.client()).records.open(f.record.id, { autosave: false });
    leases.push(a);
    f.replica.stallConfirmations();
    a.session.patchFrontmatter({ rating: 1 });
    const save = a.session.flush();
    await vi.waitFor(() => expect(f.stored().frontmatter.get("rating")).toBe(1));
    a.session.patchFrontmatter({ rating: new Float64(1) });
    f.replica.stallConfirmations(false);
    f.replica.confirmAll();
    expect(await save).toMatchObject({ ok: true });
    expect(f.stored().frontmatter.get("rating")).toBeInstanceOf(Float64);
});

it("retains a field edit when the other window's matching pending write is refused", async () => {
    const f = await fixture();
    const c = await f.client(), peer = await f.client();
    const a = await c.records.open(f.record.id, { autosave: false });
    leases.push(a);
    f.replica.stallConfirmations();
    a.session.patchFrontmatter({ title: "My title" });
    const save = a.session.flush({ timeoutMs: 400 });
    await vi.waitFor(() => expect(f.stored().frontmatter.get("title")).toBe("My title"));
    a.session.patchFrontmatter({ status: "done" });
    const other = await peer.update(f.record.id, { patch: { status: "done" } });
    await save;
    // A subsequent whole-record write based on the refused peer revision
    // also fails its revision check at the log.
    for (const write of (await c.pendingWrites()).reverse()) {
        if (write.receipt.mutation === other.mutationId) break;
        f.replica.reject(write.receipt.mutation);
    }
    f.replica.reject(other.mutationId);
    f.replica.confirmAll();
    f.replica.stallConfirmations(false);
    await vi.waitFor(() => expect(["saved", "conflict"]).toContain(snap(a).state));
    expect(snap(a).frontmatter.status).toBe("done");
});

it("saves the text in the editor after an undo and a peer rename", async () => {
    const f = await fixture();
    const a = await f.open(await f.client());
    f.replica.stallConfirmations();
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(f.stored().body).toBe("Temporary. " + BODY), { timeout: 2000 });
    text(a).delete(0, "Temporary. ".length);
    f.replica.renameElsewhere(f.record.id, "notes/renamed.md");
    await vi.waitFor(() => expect(snap(a).record.path).toBe("notes/renamed.md"));
    expect(text(a).toString()).toBe(BODY);
    const result = await a.session.flush({ timeoutMs: 300 });
    expect(result).toMatchObject({ ok: true, record: { body: BODY } });
});

it("keeps body text typed after reopening while a room frontmatter save settles", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    f.replica.stallConfirmations();
    a.session.patchFrontmatter({ title: "New title" });
    const first = a.session.flush();
    await vi.waitFor(() => expect(f.stored().frontmatter.get("title")).toBe("New title"));
    a.release();
    await first;

    const b = await c.records.open(f.record.id, { autosave: false });
    leases.push(b);
    b.session.setBody("Typed after reopening");
    f.replica.stallConfirmations(false);
    f.replica.confirmAll();
    expect(await b.session.flush()).toMatchObject({ ok: true, record: { body: "Typed after reopening" } });
    expect(f.stored().body).toBe("Typed after reopening");
});

it("keeps the undo when a rename precedes confirmation and the checkpoint entry is delayed", async () => {
    const f = await fixture();
    const c = await f.client();
    const s = await c.ready(), onPush = s.onPush.bind(s);
    const held: (() => void)[] = [];
    vi.spyOn(s, "onPush").mockImplementation((kind, cb) => onPush(kind, kind === "room_entry" ? payload => {
        if (roomEntryPush.dec(payload).data) held.push(() => cb(payload));
        else cb(payload);
    } : cb));
    const a = await f.open(c);
    f.replica.stallConfirmations();
    text(a).insert(0, "Temporary. ");
    const first = a.session.flush();
    await vi.waitFor(() => expect(f.stored().body).toBe("Temporary. " + BODY));
    f.replica.renameElsewhere(f.record.id, "notes/moved.md");
    f.replica.confirmAll();
    f.replica.stallConfirmations(false);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    text(a).delete(0, "Temporary. ".length);
    a.release();
    for (const deliver of held) deliver();
    await first;
    const b = await c.records.open(f.record.id, { autosave: false });
    leases.push(b);
    expect(await b.session.flush()).toMatchObject({ ok: true, record: { body: BODY } });
});

it("accepts a fresh save after the previous queued save has returned cancelled", async () => {
    const f = await fixture();
    const c = await f.client();
    const w = await c.update(f.record.id, { body: "Recovered" });
    await w.confirmed;
    const read = c.awaitReceipt.bind(c);
    let sampled!: () => void, resume!: () => void;
    const received = new Promise<void>(resolve => { sampled = resolve; });
    const hold = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await read(...args);
        sampled();
        await hold;
        return receipt;
    });
    const a = await c.records.open(f.record.id, { recovery: {
        mutationId: w.mutationId, recordId: f.record.id, baseRevision: null,
    } });
    leases.push(a);
    await received;
    a.session.setBody("Save this");
    const release = setTimeout(resume, 100);
    try {
        await a.session.flush({ timeoutMs: 10 }).catch(() => {});
        const retry = a.session.flush();
        resume();
        expect(await retry).toMatchObject({ ok: true, record: { body: "Save this" } });
        expect(f.stored().body).toBe("Save this");
    } finally {
        clearTimeout(release);
        resume();
    }
});

it("preserves a peer's body edit while a reopened editor settles its metadata save", async () => {
    const f = await fixture();
    const c = await f.client();
    const a = await f.open(c);
    f.replica.stallConfirmations();
    a.session.patchFrontmatter({ title: "New title" });
    const first = a.session.flush();
    await vi.waitFor(() => expect(f.stored().frontmatter.get("title")).toBe("New title"));
    a.release();
    await first;

    const b = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
    leases.push(b);
    expect(snap(b).room).toBeNull();
    b.session.setBody("My new line\n" + BODY);
    f.replica.stallConfirmations(false);
    f.replica.confirmAll();
    f.replica.editElsewhere(f.record.id, { body: BODY + "Peer's new line\n" });

    const result = await b.session.flush();
    // Both a merge and an explicit conflict preserve the confirmed peer line.
    expect(f.stored().body, result.ok ? "flush reported success" : result.problem.code).toContain("Peer's new line\n");
});

it.each([false, true])("keeps the peer body after a closed editor undid a refused checkpoint (title draft: %s)", async (titleDraft) => {
    const f = await fixture();
    const c = await f.client();
    const checkpoint = { scope: crypto.randomUUID() };
    const a = await f.open(c, { checkpoint });
    if (titleDraft) a.session.patchFrontmatter({ title: "My title" });
    f.replica.stallConfirmations();
    text(a).insert(0, "Temporary. ");
    await vi.waitFor(() => expect(f.stored().body).toBe("Temporary. " + BODY), { timeout: 2000 });
    const [pending] = await c.pendingWrites();
    text(a).delete(0, "Temporary. ".length);
    a.release();
    c.close();

    f.replica.reject(pending!.receipt.mutation);
    const peerBody = BODY + "Peer's line\n";
    f.replica.editElsewhere(f.record.id, { body: peerBody });
    f.replica.stallConfirmations(false);
    const b = await (await f.client()).records.open(f.record.id, { checkpoint });
    leases.push(b);
    const review = snap(b).checkpoint?.needsReview;
    expect.soft(review).toBe(titleDraft);
    if (review) await b.session.reviewDraft("mine");
    expect(await b.session.flush()).toMatchObject({ ok: true, record: {
        body: peerBody, frontmatter: { title: titleDraft ? "My title" : "Shared" },
    } });
});
