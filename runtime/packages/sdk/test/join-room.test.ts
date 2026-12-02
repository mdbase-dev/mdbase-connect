import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { joinRoom, liveRooms } from "../src/room/index.js";
import { BODY, fixture, leases, live, snap } from "./record-room.fixture.js";

const events = () => ({ changed: vi.fn(), ended: vi.fn() });

it("shares typed text through the room and confirms a checkpoint for both editors", async () => {
    expect(liveRooms.join).toBe(joinRoom);
    const f = await fixture();
    const a = await joinRoom(await f.client(), f.record.id);
    a.listen(events());
    const b = await joinRoom(await f.client(), f.record.id);
    b.listen(events());
    await vi.waitFor(() => expect(b.status).toBe("live"));
    a.text!.insert(0, "Hello. ");
    await vi.waitFor(() => expect(b.text?.toString()).toBe("Hello. " + BODY));
    b.text!.insert(0, "Hi. ");
    const body = "Hi. Hello. " + BODY;
    await vi.waitFor(() => expect(a.text?.toString()).toBe(body));
    expect(a.saved).toBe(false);
    await a.flush();
    await vi.waitFor(() => expect([a.saved, b.saved, f.stored().body]).toEqual([true, true, body]));
    a.close();
    b.close();
});

it("closes with a final checkpoint before leaving the room", async () => {
    const f = await fixture();
    const ev = events();
    const room = await joinRoom(await f.client(), f.record.id);
    room.listen(ev);
    room.text!.insert(0, "Last. ");
    const body = "Last. " + BODY;
    const unsaved = room.close();
    expect(unsaved).toMatchObject({ base: BODY, body, flight: { body } });
    await expect(unsaved!.flight!.outcome).resolves.toBe(true);
    expect(f.stored().body).toBe(body);
    expect(ev.ended).not.toHaveBeenCalled();
});

it("hands back unsaved text after a reset without submitting a mutation", async () => {
    const f = await fixture();
    const ev = events();
    const room = await joinRoom(await f.client(), f.record.id);
    room.listen(ev);
    vi.useFakeTimers();
    try {
        const mutations = f.replica["receipts"].size;
        room.text!.insert(0, "Mine. ");
        f.replica.editElsewhere(f.record.id, { body: "From disk" }, { snapshot: true });
        await vi.advanceTimersByTimeAsync(31_000);
        expect(ev.ended.mock.calls).toEqual([[{ base: BODY, body: "Mine. " + BODY }]]);
        expect(f.replica["receipts"].size).toBe(mutations);
        expect(f.stored().body).toBe("From disk");
    } finally {
        vi.useRealTimers();
    }
});

it("waits for the record session on the same client to release the room", async () => {
    const f = await fixture();
    const c = await f.client();
    const lease = await f.open(c);
    const request = vi.spyOn(await c.ready(), "request");
    const waiting = joinRoom(c, f.record.id);
    await setImmediate();
    expect(request.mock.calls.map(([method]) => method)).not.toContain("room_join");
    lease.release();
    const room = await waiting;
    expect(room.text?.toString()).toBe(BODY);
    room.close();
});

it("lets a waiting record session join when its direct predecessor closes", async () => {
    const f = await fixture();
    const c = await f.client();
    const room = await joinRoom(c, f.record.id);
    const request = vi.spyOn(await c.ready(), "request");
    const lease = await c.records.open(f.record.id, { room: liveRooms });
    leases.push(lease);
    await setImmediate();
    expect(snap(lease).room?.status).toBe("joining");
    expect(request.mock.calls.map(([method]) => method)).not.toContain("room_join");
    room.close();
    await live(lease);
});

it("serves three simultaneous joins for one client and record in order", async () => {
    const f = await fixture();
    const c = await f.client();
    const order: number[] = [];
    const join = (i: number) => joinRoom(c, f.record.id).then(room => {
        order.push(i);
        return room;
    });
    const [first, second, third] = [join(1), join(2), join(3)] as const;
    const a = await first;
    await setImmediate();
    expect(order).toEqual([1]);
    a.close();
    const b = await second;
    await setImmediate();
    expect(order).toEqual([1, 2]);
    b.close();
    (await third).close();
    expect(order).toEqual([1, 2, 3]);
});

it("rejects a missing room feature without sending any room request", async () => {
    const f = await fixture({ rooms: false });
    const c = await f.client();
    const request = vi.spyOn(await c.ready(), "request");
    await expect(joinRoom(c, f.record.id)).rejects.toMatchObject({ code: "unavailable" });
    expect(request.mock.calls.filter(([method]) => method.startsWith("room_"))).toEqual([]);
});

it("passes through a refusal from a replica that serves rooms", async () => {
    const f = await fixture();
    f.replica.deleteElsewhere(f.record.id);
    await expect(joinRoom(await f.client(), f.record.id)).rejects.toMatchObject({ code: "not_found" });
});

it("reports write access from the join and notifies the editor on a roster change", async () => {
    const capabilities = ["records.read"];
    const f = await fixture({ capabilities });
    const ev = events();
    const room = await joinRoom(await f.client(), f.record.id);
    room.listen(ev);
    expect(room.writer).toBe(false);
    ev.changed.mockClear();
    capabilities.push("records.edit");
    const peer = await joinRoom(await f.client(), f.record.id);
    peer.listen(events());
    await vi.waitFor(() => expect(room.writer).toBe(true));
    expect(ev.changed).toHaveBeenCalled();
    peer.close();
    room.close();
});

it("rejoins the same handle and sends edits after reconnecting", async () => {
    const f = await fixture();
    const c = await f.client({ reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    const room = await joinRoom(c, f.record.id);
    room.listen(events());
    const first = await c.ready();
    f.replica.dropConnections();
    await vi.waitFor(async () => expect(await c.ready()).not.toBe(first));
    const peer = await joinRoom(await f.client(), f.record.id);
    peer.listen(events());
    await vi.waitFor(() => expect(peer.status).toBe("live"));
    room.text!.insert(0, "Back. ");
    await vi.waitFor(() => expect(peer.text?.toString()).toBe("Back. " + BODY));
    await room.flush();
    expect(f.stored().body).toBe("Back. " + BODY);
    peer.close();
    room.close();
});

// Hold the reply after the replica accepted the join. A real room_end can
// then arrive before the handle. A session must retry at the same revision.
it.each(["direct", "wrapped", "record session"])("handles an end buffered during a %s join", async (owner) => {
    const f = await fixture();
    const c = await f.client();
    const session = await c.ready();
    const request = session.request.bind(session);
    let first = true;
    vi.spyOn(session, "request").mockImplementation(async (...args) => {
        const value = await request(...args);
        if (args[0] === "room_join" && first) {
            first = false;
            // A clean reset replaces the text (changed), then an oversized
            // record ends the room. Restore its original body before retry.
            f.replica.editElsewhere(f.record.id, { body: "Reset" }, { snapshot: true });
            f.replica.editElsewhere(f.record.id, { body: "x".repeat(1024 * 1024 + 1) });
            f.replica.editElsewhere(f.record.id, { body: BODY });
            await setImmediate();
        }
        return value;
    });
    if (owner === "record session") {
        const lease = await f.open(c);
        expect(snap(lease).room?.status).toBe("live");
        expect(vi.mocked(session.request).mock.calls.filter(([method]) => method === "room_join")).toHaveLength(2);
    } else {
        const inner = async () => joinRoom(c, f.record.id);
        const outer = async () => inner();
        const room = await (owner === "direct" ? joinRoom(c, f.record.id) : outer());
        expect(room.text?.toString()).toBe(BODY);
        const ev = events();
        room.listen(ev);
        expect(ev.ended.mock.calls).toEqual([[null]]);
    }
});

it("applies frames and entries received before listen in arrival order", async () => {
    const f = await fixture();
    const peer = await joinRoom(await f.client(), f.record.id);
    peer.listen(events());
    const c = await f.client();
    const session = await c.ready();
    const nextPush = (type: string) => new Promise<void>(resolve => {
        const off = session.onPush(type, () => { off(); resolve(); });
    });
    const initialFrame = nextPush("room_frame");
    const room = await joinRoom(c, f.record.id);
    await initialFrame;
    const typed = "Peer. " + BODY;
    const typingFrame = nextPush("room_frame");
    peer.text!.insert(0, "Peer. ");
    await typingFrame;
    const checkpoint = nextPush("room_entry");
    await peer.flush();
    await checkpoint;
    const fileEntry = nextPush("room_entry");
    f.replica.editElsewhere(f.record.id, { body: typed + "File edit" });
    await fileEntry;
    expect(room.status).toBe("joining");
    expect(room.text).toBeNull();

    // The first frame supplies the document, the next frame shares typing,
    // and the file entry then changes that same document.
    const bodies: string[] = [];
    room.listen({
        changed() {
            if (room.text && !bodies.length) {
                const text = room.text;
                bodies.push(text.toString());
                text.observe(() => bodies.push(text.toString()));
            }
        },
        ended: vi.fn(),
    });
    expect(bodies).toEqual([BODY, typed, typed + "File edit"]);
    room.close();
    peer.close();
});

it("refuses a second listener and keeps delivering to the first", async () => {
    const f = await fixture();
    const room = await joinRoom(await f.client(), f.record.id);
    const first = events(), second = events();
    room.listen(first);
    expect(() => room.listen(second)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    f.replica.deleteElsewhere(f.record.id);
    await vi.waitFor(() => expect(first.ended).toHaveBeenCalledWith(null));
    expect(second.ended).not.toHaveBeenCalled();
});

it("can close without listening and releases the room for its successor", async () => {
    const f = await fixture();
    const c = await f.client();
    const room = await joinRoom(c, f.record.id);
    const next = joinRoom(c, f.record.id);
    f.replica.editElsewhere(f.record.id, { body: "File edit" });
    await setImmediate();
    expect(room.text?.toString()).toBe(BODY);
    expect(room.close()).toBeNull();
    const fresh = await next;
    expect(fresh.text?.toString()).toBe("File edit");
    fresh.close();
});

it("keeps an unlistened handle stale across reconnect until it drains both connections in order", async () => {
    const f = await fixture();
    const c = await f.client({ reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    const room = await joinRoom(c, f.record.id);
    f.replica.editElsewhere(f.record.id, { body: "First connection" });
    await setImmediate();

    let rejoined!: () => void;
    const restored = new Promise<void>(resolve => { rejoined = resolve; });
    c.onSession(session => {
        session.onPush("room_entry", rejoined);
    });
    f.replica.dropConnections();
    f.replica.editElsewhere(f.record.id, { body: "While disconnected" });
    await c.ready();
    await setImmediate();
    f.replica.editElsewhere(f.record.id, { body: "Second connection" });
    await restored;

    expect(room.text?.toString()).toBe(BODY);
    const observed: string[] = [];
    const observe = () => {
        const text = room.text!;
        text.observe(() => observed.push(text.toString()));
    };
    observe();
    room.listen({ changed() { if (room.text?.toString() === "While disconnected") observe(); }, ended: vi.fn() });
    expect(observed).toEqual(["First connection", "Second connection"]);
    expect(room.text?.toString()).toBe("Second connection");
    room.close();
});

it("delivers unsaved text if a checkpoint was refused before listen", async () => {
    const f = await fixture();
    const room = await joinRoom(await f.client(), f.record.id);
    f.replica.failNextWrite({ code: "too_large", recovery: "fix_request", message: "Checkpoint too large" });
    room.text!.insert(0, "Mine. ");
    await expect(room.flush()).rejects.toMatchObject({ code: "cancelled" });
    const ev = events();
    room.listen(ev);
    expect(ev.ended.mock.calls).toEqual([[{ base: BODY, body: "Mine. " + BODY }]]);
});

it("keeps the initial text stable when the listener starts after the peer timeout", async () => {
    vi.useFakeTimers();
    try {
        const f = await fixture();
        const peer = await joinRoom(await f.client(), f.record.id);
        peer.listen(events());
        const room = await joinRoom(await f.client(), f.record.id);
        expect(room.text).toBeNull();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(room.status).toBe("joining");
        expect(room.text).toBeNull();
        room.listen(events());
        expect(room.text?.toString()).toBe(BODY);
        room.close();
        peer.close();
    } finally {
        vi.useRealTimers();
    }
});
