// Record sessions in a live room when events race: a release, a flush, a
// reconnect or a peer's save landing between two steps of another. Over
// MemoryReplica, with the fixture of record-room.test.ts.
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { uuid } from "../src/codec.js";
import { memoryWriteLedgerStore } from "../src/index.js";
import { liveRooms } from "../src/room/index.js";
import { connect } from "../src/thin-client.js";
import { clientFrame } from "../src/wire.js";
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
