// Record sessions in a live room (ADR 0015), over MemoryReplica: the real SDK
// client, room adapter and room module, with the replica's part played by the
// test double. The room module's own convergence is tested in room.test.ts,
// and record-room-runtime.test.ts runs the same path on the real runtime.
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { uuid } from "../src/codec.js";
import { liveRooms } from "../src/room/index.js";
import { revisionOf } from "../src/values.js";
import { connect } from "../src/thin-client.js";
import { BODY, clients, fixture, leases, live, saved, shows, snap, text } from "./record-room.fixture.js";

describe("a record session in a live room", () => {
    it("joins the room, gives its text and refuses to write the body any other way", async () => {
        const f = await fixture();
        const lease = await f.open(await f.client());
        expect(text(lease).toString()).toBe(BODY);
        expect(snap(lease)).toMatchObject({ state: "saved", dirty: false, body: BODY });
        expect(() => lease.session.setBody("Mine\n")).toThrowError(expect.objectContaining({ reason: "record_room" }));
        expect(() => lease.session.resolve({ body: "Mine\n" })).toThrowError(expect.objectContaining({ reason: "record_room" }));
    });

    it("shows a peer's typing before it is saved, and saves it once", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        const b = await f.open(await f.client());
        text(a).insert(0, "Hello ");
        await shows(b, `Hello ${BODY}`);
        expect(snap(a)).toMatchObject({ state: "unsaved", dirty: true, body: BODY });
        expect(await a.session.flush()).toMatchObject({ ok: true, record: { body: `Hello ${BODY}` } });
        await saved(a, `Hello ${BODY}`);
        await saved(b, `Hello ${BODY}`);
        expect(text(b).toString()).toBe(`Hello ${BODY}`);
        expect(f.stored().body).toBe(`Hello ${BODY}`);
    });

    it("saves at a pause in typing without being asked", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        text(a).insert(text(a).length, "Third line\n");
        expect(snap(a).state).toBe("unsaved");
        await vi.waitFor(() => expect(snap(a)).toMatchObject({ state: "saved", body: `${BODY}Third line\n` }), { timeout: 4_000 });
    });

    it("keeps both people's text when they type at once", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        const b = await f.open(await f.client());
        text(a).insert(0, "A: ");
        text(b).insert(text(b).length, "B was here\n");
        await Promise.all([a.session.flush(), b.session.flush()]);
        const body = `A: ${BODY}B was here\n`;
        await saved(a, body);
        await saved(b, body);
        expect(text(a).toString()).toBe(body);
        expect(text(b).toString()).toBe(body);
    });

    it("takes in an edit made outside the room", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        text(a).insert(0, "Mine. ");
        f.replica.editElsewhere(f.record.id, { body: `${BODY}Theirs\n` });
        await shows(a, `Mine. ${BODY}Theirs\n`);
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, `Mine. ${BODY}Theirs\n`);
    });

    it("saves frontmatter beside the room without naming a revision", async () => {
        const f = await fixture();
        const ca = await f.client();
        const update = vi.spyOn(ca, "update");
        const a = await f.open(ca);
        const b = await f.open(await f.client());
        // The record's revision moves under A while its field edit waits.
        text(b).insert(0, "B. ");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        a.session.patchFrontmatter({ status: "final" });
        text(a).insert(text(a).length, "A.\n");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(1);
        expect(update.mock.calls[0]![1]).toEqual({ patch: new Map([["status", "final"]]) });
        const body = `B. ${BODY}A.\n`;
        await saved(a, body);
        expect(snap(a).frontmatter).toMatchObject({ status: "final" });
        expect(snap(a).room?.status).toBe("live");
        await vi.waitFor(() => expect(snap(b).frontmatter).toMatchObject({ status: "final" }));
        expect(f.stored().body).toBe(body);
    });

    it("asks when a peer changed the field this session is editing", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        a.session.patchFrontmatter({ status: "final" });
        f.replica.editElsewhere(f.record.id, { frontmatter: { status: "review" } });
        await vi.waitFor(() => expect(snap(a).state).toBe("conflict"));
        expect(snap(a).room?.status).toBe("live");
        a.session.resolve({ keep: "mine" });
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, BODY);
        expect(f.stored().frontmatter.get("status")).toBe("final");
    });

    it("starts again from the record after the replica skipped entries, when nothing was unsaved", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        f.replica.editElsewhere(f.record.id, { body: "Replaced\n" }, { snapshot: true });
        await shows(a, "Replaced\n");
        await saved(a, "Replaced\n");
        text(a).insert(0, "Still typing. ");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, "Still typing. Replaced\n");
    });

    it("writes unsaved text as a merged edit when the replica skipped entries, then joins again", async () => {
        const f = await fixture();
        const ca = await f.client();
        const update = vi.spyOn(ca, "update");
        const a = await f.open(ca, { autosave: { idleMs: 20 } });
        text(a).insert(0, "Mine. ");
        f.replica.editElsewhere(f.record.id, { body: `${BODY}Theirs\n` }, { snapshot: true });
        const body = `Mine. ${BODY}Theirs\n`;
        await saved(a, body);
        expect(update).toHaveBeenCalledTimes(1);
        const changes = update.mock.calls[0]![1];
        expect(changes).toMatchObject({ body: `Mine. ${BODY}`, bodyBaseText: BODY });
        expect(changes).not.toHaveProperty("ifRevision");
        await live(a);
        expect(text(a).toString()).toBe(body);
    });

    it("writes nothing when the record already has the text a room handed back", async () => {
        const f = await fixture();
        const ca = await f.client();
        const update = vi.spyOn(ca, "update");
        const a = await f.open(ca, { autosave: { idleMs: 20 } });
        text(a).insert(0, "Mine. ");
        // A peer that held the same words saved them and typed on. The real
        // replica merges a second write of them into a second copy, or
        // refuses it as a conflict.
        const body = `Mine. ${BODY}Theirs\n`;
        f.replica.editElsewhere(f.record.id, { body }, { snapshot: true });
        await saved(a, body);
        expect(update).not.toHaveBeenCalled();
        await live(a);
        expect(text(a).toString()).toBe(body);
        expect(f.stored().body).toBe(body);
    });

    it("asks when the merge of handed-back text is refused", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        text(a).delete(0, 5);
        text(a).insert(0, "Opening");
        f.replica.editElsewhere(f.record.id, { body: BODY.replace("First", "Initial") }, { snapshot: true });
        await vi.waitFor(() => expect(snap(a).room).toBeNull());
        expect(snap(a)).toMatchObject({ state: "unsaved", body: BODY.replace("First", "Opening") });
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict", reason: "body" } });
        expect(snap(a)).toMatchObject({ state: "conflict", remote: { body: BODY.replace("First", "Initial") } });
        a.session.resolve({ keep: "mine" });
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, BODY.replace("First", "Opening"));
        await live(a);
    });

    it("keeps typing on the device when the log is away, and joins again when it is back", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        f.replica.setOnline(false);
        text(a).insert(0, "Offline. ");
        // The room's checkpoint is on the device, pending.
        await vi.waitFor(() => expect(f.stored().body).toBe(`Offline. ${BODY}`), { timeout: 4_000 });
        text(a).insert(text(a).length, "More\n");
        const body = `Offline. ${BODY}More\n`;
        expect(await a.session.flush({ timeoutMs: 400 })).toMatchObject({ ok: true, saved: "on_device", record: { body } });
        expect(snap(a)).toMatchObject({ state: "saved_on_device", dirty: false, body, room: null });
        // Without a room the body is edited as it always was.
        a.session.setBody(`${body}Last\n`);
        expect(await a.session.flush({ timeoutMs: 400 })).toMatchObject({ ok: true, saved: "on_device" });
        f.replica.setOnline(true);
        await saved(a, `${body}Last\n`);
        await live(a);
        expect(text(a).toString()).toBe(`${body}Last\n`);
        expect(f.stored().body).toBe(`${body}Last\n`);
    });

    it("stays in the room while the log is away, keeps a copy of what was typed, and saves it with a peer's text on return", async () => {
        const f = await fixture();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await f.open(await f.client(), { checkpoint });
        const b = await f.open(await f.client());
        f.replica.setOnline(false);
        text(a).insert(0, "Away. ");
        text(b).insert(BODY.length, "Peer.\n");
        await vi.waitFor(() => expect(snap(a)).toMatchObject({ state: "unsaved", checkpoint: { stored: true, needsReview: false } }));
        text(a).insert(0, "Still ");
        await shows(b, "Still Away. " + BODY + "Peer.\n");
        // The copy follows the typing within a quarter of a second.
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(snap(a)).toMatchObject({ room: { status: "live" }, checkpoint: { stored: true } });
        // What a session opened after the page had gone would be offered.
        const other = await (await f.client()).records.open(f.record.id, { checkpoint });
        leases.push(other);
        await vi.waitFor(() => expect(snap(other)).toMatchObject({ body: "Still Away. " + BODY + "Peer.\n", checkpoint: { needsReview: true, baseBody: BODY } }));
        other.release();
        expect(snap(a).room?.status).toBe("live");
        f.replica.setOnline(true);
        await saved(a, "Still Away. " + BODY + "Peer.\n");
        await saved(b, "Still Away. " + BODY + "Peer.\n");
        expect(snap(a).room?.status).toBe("live");
        await vi.waitFor(() => expect(snap(a).checkpoint).toMatchObject({ stored: false, needsReview: false }));
        // Saved: nothing is offered again.
        const later = await (await f.client()).records.open(f.record.id, { checkpoint });
        leases.push(later);
        expect(snap(later)).toMatchObject({ body: "Still Away. " + BODY + "Peer.\n", checkpoint: { needsReview: false } });
    });

    it("stores nothing of a room's typing while the log is in reach, so two windows of a device do not meet over it (#2654)", async () => {
        const f = await fixture();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await f.open(await f.client(), { checkpoint });
        const b = await f.open(await f.client(), { checkpoint });
        text(a).insert(0, "Typed. ");
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(snap(a)).toMatchObject({ room: { status: "live" }, checkpoint: { stored: false, needsReview: false } });
        // B's field edit goes into the device's one draft of this record.
        b.session.patchFrontmatter({ status: "final" });
        await vi.waitFor(() => expect(snap(b).checkpoint).toMatchObject({ stored: true }));
        expect(snap(b)).toMatchObject({ room: { status: "live" }, checkpoint: { needsReview: false } });
        expect(await b.session.flush()).toMatchObject({ ok: true });
        await saved(a, "Typed. " + BODY);
        await saved(b, "Typed. " + BODY);
        expect(f.stored().frontmatter.get("status")).toBe("final");
        expect(snap(b)).toMatchObject({ room: { status: "live" }, checkpoint: { needsReview: false } });
    });

    it("keeps a copy of unsaved typing from the moment the log goes out of reach, and drops it on return", async () => {
        const f = await fixture({ confirmDelayMs: null });
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await f.open(await f.client(), { checkpoint });
        text(a).insert(0, "Typed. ");
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(snap(a).checkpoint).toMatchObject({ stored: false });
        // A window opened before the room has saved finds no draft to ask
        // about, and has the text from the room.
        const other = await f.open(await f.client(), { checkpoint });
        expect(snap(other).checkpoint).toMatchObject({ needsReview: false });
        await shows(other, "Typed. " + BODY);
        other.release();
        f.replica.setOnline(false);
        await vi.waitFor(() => expect(snap(a).checkpoint).toMatchObject({ stored: true }));
        f.replica.setOnline(true);
        await vi.waitFor(() => expect(snap(a).checkpoint).toMatchObject({ stored: false, needsReview: false }));
        expect(snap(a).room?.status).toBe("live");
    });

    it("keeps a copy while the app's own path to the log is down, with the replica linked and saying online (#2635)", async () => {
        // A browser's replica runs in the page: its link stays open and its
        // status stays online when the network goes. The host says so.
        const f = await fixture({ confirmDelayMs: null });
        const client = await f.client();
        const a = await f.open(client, { checkpoint: { scope: crypto.randomUUID() } });
        text(a).insert(0, "Typed. ");
        client.setTransportDeferred(true);
        await vi.waitFor(() => expect(snap(a)).toMatchObject({ room: { status: "live" }, checkpoint: { stored: true, needsReview: false } }));
        client.setTransportDeferred(false);
        await vi.waitFor(() => expect(snap(a).checkpoint).toMatchObject({ stored: false, needsReview: false }));
        expect(snap(a).room?.status).toBe("live");
    });

    it("keeps no copy of text a peer typed", async () => {
        const f = await fixture();
        const a = await f.open(await f.client(), { checkpoint: { scope: crypto.randomUUID() } });
        const b = await f.open(await f.client());
        f.replica.setOnline(false);
        text(b).insert(0, "Peer. ");
        await shows(a, "Peer. " + BODY);
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(snap(a)).toMatchObject({ checkpoint: { stored: false, needsReview: false } });
    });

    it("carries on in the room when another window of the device holds the copy", async () => {
        const f = await fixture();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await f.open(await f.client(), { checkpoint });
        const b = await f.open(await f.client(), { checkpoint });
        f.replica.setOnline(false);
        text(a).insert(0, "One. ");
        await vi.waitFor(() => expect(snap(a).checkpoint).toMatchObject({ stored: true }));
        await shows(b, "One. " + BODY);
        text(b).insert(0, "Two. ");
        await shows(a, "Two. One. " + BODY);
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(snap(b)).toMatchObject({ state: "unsaved", room: { status: "live" }, checkpoint: { stored: false, needsReview: false } });
        f.replica.setOnline(true);
        await saved(a, "Two. One. " + BODY);
        await saved(b, "Two. One. " + BODY);
        expect(snap(b)).toMatchObject({ room: { status: "live" }, checkpoint: { needsReview: false } });
    });

    it("asks nothing about a word typed just before the page closed when a peer was in the room", async () => {
        const f = await fixture();
        const checkpoint = { scope: crypto.randomUUID() };
        const page = await f.client();
        const a = await f.open(page, { checkpoint });
        const b = await f.open(await f.client());
        text(a).insert(0, "Typed. ");
        await shows(b, "Typed. " + BODY);
        // The page goes before the room's pause. Its device keeps the word,
        // and the peer saves it without the wait a present writer is owed.
        page.close();
        await saved(b, "Typed. " + BODY);
        const again = await f.open(await f.client(), { checkpoint });
        expect(snap(again).checkpoint).toMatchObject({ needsReview: false, stored: false });
        await saved(again, "Typed. " + BODY);
        expect(f.stored().body).toBe("Typed. " + BODY);
    });

    it("keeps unsaved text as a draft when the lease is released, and merges it when saved", async () => {
        const f = await fixture();
        const c = await f.client();
        const first = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        await live(first);
        text(first).insert(0, "Unsaved. ");
        first.release();
        f.replica.editElsewhere(f.record.id, { body: `${BODY}Theirs\n` });
        const again = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        leases.push(again);
        expect(snap(again)).toMatchObject({ state: "unsaved", dirty: true, body: `Unsaved. ${BODY}`, room: null });
        expect(await again.session.flush()).toMatchObject({ ok: true });
        await saved(again, `Unsaved. ${BODY}Theirs\n`);
        await live(again);
    });

    it("merges on top of a checkpoint that landed after the room closed", async () => {
        const f = await fixture();
        f.replica.stallConfirmations();
        const c = await f.client();
        const first = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        await live(first);
        text(first).insert(text(first).length, "Saving\n");
        await vi.waitFor(() => expect(f.stored().body).toBe(`${BODY}Saving\n`), { timeout: 4_000 });
        text(first).insert(text(first).length, "Typed since\n");
        first.release();
        f.replica.confirmAll();
        const again = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        leases.push(again);
        const body = `${BODY}Saving\nTyped since\n`;
        expect(snap(again)).toMatchObject({ dirty: true, body, room: null });
        f.replica.stallConfirmations(false);
        expect(await again.session.flush()).toMatchObject({ ok: true });
        // Nothing the checkpoint carried is written a second time.
        await saved(again, body);
        expect(f.stored().body).toBe(body);
    });

    it("merges against the record when a checkpoint in the air was refused", async () => {
        const f = await fixture();
        f.replica.stallConfirmations();
        const c = await f.client();
        const submit = vi.spyOn(c, "submit");
        const first = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        await live(first);
        text(first).insert(0, "Mine. ");
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 4_000 });
        text(first).insert(6, "Typed since. ");
        first.release();
        f.replica.reject(submit.mock.calls[0]![1]!.mutationId!);
        f.replica.editElsewhere(f.record.id, { body: `${BODY}Theirs\n` });
        const again = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        leases.push(again);
        expect(snap(again)).toMatchObject({ dirty: true, body: `Mine. Typed since. ${BODY}`, room: null });
        f.replica.stallConfirmations(false);
        expect(await again.session.flush()).toMatchObject({ ok: true });
        // The refused checkpoint's text is in the merge, once.
        await saved(again, `Mine. Typed since. ${BODY}Theirs\n`);
    });

    it("takes back text whose checkpoint the log refused after the replica took it (#2639)", async () => {
        const f = await fixture();
        f.replica.stallConfirmations();
        const c = await f.client();
        const submit = vi.spyOn(c, "submit");
        const a = await f.open(c);
        text(a).insert(text(a).length, "Kept\n");
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 4_000 });
        // Rejected at head: the record is where the room last saw it, so no
        // entry follows the refusal.
        f.replica.reject(submit.mock.calls[0]![1]!.mutationId!);
        await vi.waitFor(() => expect(snap(a)).toMatchObject({ room: null, dirty: true, body: `${BODY}Kept\n` }), { timeout: 8_000 });
        f.replica.stallConfirmations(false);
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, `${BODY}Kept\n`);
        expect(f.stored().body).toBe(`${BODY}Kept\n`);
    }, 15_000);

    it("writes on top of a checkpoint that is still pending when the flush runs out of time", async () => {
        const f = await fixture();
        f.replica.stallConfirmations();
        const ca = await f.client();
        const update = vi.spyOn(ca, "update");
        const a = await f.open(ca);
        text(a).insert(text(a).length, "Saving\n");
        await vi.waitFor(() => expect(f.stored().body).toBe(`${BODY}Saving\n`), { timeout: 4_000 });
        text(a).insert(text(a).length, "Typed since\n");
        const body = `${BODY}Saving\nTyped since\n`;
        expect(await a.session.flush({ timeoutMs: 400 })).toMatchObject({ ok: true, saved: "on_device", record: { body } });
        expect(snap(a)).toMatchObject({ state: "saved_on_device", body, room: null });
        // If the log refuses the checkpoint, this write must fail with it
        // rather than be merged without the checkpoint's text.
        expect(update.mock.calls[0]![1]).toMatchObject({ body, bodyBaseText: `${BODY}Saving\n`, ifRevision: expect.any(String) });
        f.replica.stallConfirmations(false);
        await saved(a, body);
        expect(f.stored().body).toBe(body);
        await live(a);
    });

    it("leaves the room for the others when a lease is released with nothing unsaved", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        await live(a);
        const b = await f.open(await f.client());
        text(a).insert(0, "Done. ");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        a.release();
        text(b).insert(text(b).length, "Alone\n");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        await saved(b, `Done. ${BODY}Alone\n`);
    });

    it("joins again after the connection to the replica is replaced", async () => {
        const f = await fixture();
        const a = await f.open(await f.client({ reconnect: { minDelayMs: 1, maxDelayMs: 5 } }));
        const b = await f.open(await f.client({ reconnect: { minDelayMs: 1, maxDelayMs: 5 } }));
        f.replica.dropConnections();
        await vi.waitFor(() => expect(f.replica.sessionCount).toBe(2), { timeout: 4_000 });
        text(a).insert(0, "Back. ");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        // Only the room gives B's text the entry.
        await shows(b, `Back. ${BODY}`);
        await saved(b, `Back. ${BODY}`);
        text(b).insert(0, "Both. ");
        await shows(a, `Both. Back. ${BODY}`);
    });

    it("saves what was typed while the connection to the replica was down as soon as it is back", async () => {
        const f = await fixture();
        const transport = f.replica.connector();
        let reachable = true;
        const client = await connect({ app: { name: "test", version: "0" }, reconnect: { minDelayMs: 1, maxDelayMs: 5 },
            connector: { ...transport, open(...args) {
                if (!reachable) throw new Error("the replica is out of reach");
                return transport.open(...args);
            } } });
        clients.push(client);
        const a = await f.open(client);
        reachable = false;
        f.replica.dropConnections();
        await vi.waitFor(() => expect(client.link).not.toBe("open"));
        text(a).insert(0, "Away. ");
        // The room has tried to save and could not.
        await new Promise(resolve => setTimeout(resolve, 900));
        expect(snap(a)).toMatchObject({ dirty: true, room: { status: "live" } });
        reachable = true;
        await vi.waitFor(() => expect(f.stored().body).toBe(`Away. ${BODY}`), { timeout: 3_000 });
        await saved(a, `Away. ${BODY}`);
        expect(snap(a).room?.status).toBe("live");
    });

    it("writes a save too large for a checkpoint as an ordinary edit", async () => {
        const f = await fixture();
        const ca = await f.client();
        const update = vi.spyOn(ca, "update");
        const a = await f.open(ca, { autosave: { idleMs: 20 } });
        const big = `${"x".repeat(99)}\n`.repeat(6_000);
        text(a).insert(text(a).length, big);
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, BODY + big);
        expect(update).toHaveBeenCalledTimes(1);
        await live(a);
    });

    it("ends when the record is deleted", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        f.replica.deleteElsewhere(f.record.id);
        await vi.waitFor(() => expect(snap(a)).toMatchObject({ state: "deleted", room: null }));
    });

    it("lets a viewer watch, with nothing of its own to save", async () => {
        const f = await fixture({ role: "viewer" });
        const a = await f.open(await f.client());
        f.replica.editElsewhere(f.record.id, { body: `Seen. ${BODY}` });
        await shows(a, `Seen. ${BODY}`);
        await saved(a, `Seen. ${BODY}`);
        expect(await a.session.flush()).toMatchObject({ ok: true });
    });
});

describe("a record session opened with a room that it cannot have", () => {
    it("edits the record without one when the replica serves no rooms", async () => {
        const f = await fixture({ rooms: false });
        const c = await f.client();
        const lease = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        leases.push(lease);
        await lease.session.flush();
        expect(snap(lease).room).toBeNull();
        lease.session.setBody("Ordinary\n");
        expect(await lease.session.flush()).toMatchObject({ ok: true, record: { body: "Ordinary\n" } });
        expect(snap(lease)).toMatchObject({ state: "saved", room: null });
    });

    it("waits for its own draft to be saved before it joins", async () => {
        const f = await fixture();
        const c = await f.client();
        const plain = await c.records.open(f.record.id, { autosave: false });
        plain.session.setBody("Drafted\n");
        plain.release();
        const lease = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        leases.push(lease);
        expect(snap(lease)).toMatchObject({ state: "unsaved", body: "Drafted\n", room: null });
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        await live(lease);
        expect(text(lease).toString()).toBe("Drafted\n");
    });

    it("does not ask again for a room the replica refused until the record changes", async () => {
        const f = await fixture();
        const others = await Promise.all(Array.from({ length: 16 }, () => f.client()));
        for (const other of others) await f.open(other);
        const c = await f.client();
        const join = vi.spyOn(liveRooms, "join");
        const lease = await c.records.open(f.record.id, { autosave: false, room: liveRooms });
        leases.push(lease);
        await vi.waitFor(() => expect(join).toHaveBeenCalledTimes(1));
        await expect(join.mock.results[0]!.value).rejects.toMatchObject({ code: "rate_limited", reason: "room_sessions" });
        lease.session.patchFrontmatter({ title: "Mine" });
        lease.session.patchFrontmatter({ title: "Shared" });
        await lease.session.flush();
        expect(join).toHaveBeenCalledTimes(1);
        expect(snap(lease)).toMatchObject({ state: "saved", room: null });
        // The record changed: the room may have space now.
        leases.splice(0, 1)[0]!.release();
        f.replica.editElsewhere(f.record.id, { frontmatter: { status: "final" } });
        await live(lease);
    });

    it("refuses leases of one record that disagree about the room", async () => {
        const f = await fixture();
        const c = await f.client();
        leases.push(await c.records.open(f.record.id, { room: liveRooms }));
        await expect(c.records.open(f.record.id)).rejects.toMatchObject({ reason: "record_lease_policy" });
    });
});

describe("MemoryReplica rooms", () => {
    it("negotiates file ownership separately from room membership", async () => {
        const memory = await fixture();
        const { features } = (await memory.client()).hello;
        expect(features).toContain("room-v1");
        expect(features).not.toContain("room-file-v1");
        const fileHost = await fixture({ features: ["room-v1", "room-file-v1"] });
        expect((await fileHost.client()).hello.features).toContain("room-file-v1");
    });

    it("refuses a checkpoint from a session that is not in the room", async () => {
        const f = await fixture();
        const c = await f.client();
        const op = c.updateOp(f.record.id, { bodyEdits: [[0, 0, "x"]], bodyBase: revisionOf(BODY), ifRevision: revisionOf(BODY) });
        await expect(c.submit([op], { room: new Uint8Array([1]) })).rejects.toMatchObject({ code: "invalid_request", reason: "room_checkpoint" });
    });

    it("refuses a room for a record that has no confirmed version", async () => {
        const f = await fixture({ confirmDelayMs: null });
        const c = await f.client();
        const write = await c.create({ path: "notes/new.md", frontmatter: {}, body: "New\n" });
        await expect(c.call("room_join", new Map([[0, uuid.enc(write.recordId)]]))).rejects.toMatchObject({ code: "not_found" });
        // A session with a pending record does not ask.
        const lease = await c.records.open(write.recordId, { autosave: false, room: liveRooms });
        leases.push(lease);
        expect(snap(lease)).toMatchObject({ state: "saved_on_device", room: null });
    });
});
