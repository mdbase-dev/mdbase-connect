// What a draft does when the record changes underneath it, over the real SDK
// and MemoryReplica. The plain cases are in record-leases.test.ts and
// record-checkpoint.test.ts; these are the ones a wider rule got wrong.
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { Write } from "../src/client.js";
import { mdbaseError } from "../src/errors.js";
import { browserDraftStore } from "../src/records/checkpoint.js";
import type { RoomEvents, RoomProvider } from "../src/records/room.js";
import { RecordSessionImpl } from "../src/records/session.js";
import { include } from "../src/records/witness.js";
import { BODY, fixture, shows, snap, text } from "./record-room.fixture.js";

describe("a draft and a change to the body it edits", () => {
    it("keeps the draft when someone else's pending save of the same text is refused", async () => {
        const f = await fixture({ confirmDelayMs: null });
        const client = await f.client();
        const a = await client.records.open(f.record.id);
        a.session.setBody("My text");
        const peer = await f.client();
        const write = await peer.update(f.record.id, { body: "My text" });
        await a.session.flush();
        f.replica.reject(write.mutationId);
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "After rollback" } });
        await vi.waitFor(() => expect((snap(a).remote ?? snap(a).record).frontmatter.title).toBe("After rollback"));
        expect(snap(a).body).toBe("My text");
    });

    it("shows the record as it is now when it returns to the revision the draft was made against", async () => {
        const f = await fixture();
        const a = await (await f.client()).records.open(f.record.id);
        a.session.setBody("My draft");
        f.replica.editElsewhere(f.record.id, { body: "Intermediate" });
        await vi.waitFor(() => expect(snap(a).remote?.body).toBe("Intermediate"));
        f.replica.editElsewhere(f.record.id, { body: BODY });
        await vi.waitFor(() => expect(snap(a).remote?.body).toBe(BODY));
        a.session.resolve({ keep: "theirs" });
        expect(snap(a)).toMatchObject({ body: BODY, state: "saved" });
    });

    it("answers a refused save with the conflict when the person types while it reads the record", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id);
        const update = c.update.bind(c);
        vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
            f.replica.editElsewhere(f.record.id, { body: "Theirs" });
            f.replica.failNextWrite({ code: "conflict", reason: "revision", message: "Moved", recovery: "refresh" });
            try { return await update(...args); }
            finally {
                const get = c.get.bind(c);
                vi.spyOn(c, "get").mockImplementationOnce(async (...args) => {
                    const current = await get(...args);
                    a.session.setBody("My later typing");
                    return current;
                });
            }
        });
        a.session.setBody("Mine");
        await expect(a.session.flush()).resolves.toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(snap(a)).toMatchObject({ state: "conflict", body: "My later typing", remote: { body: "Theirs" } });
    });
});

describe("a stored draft that followed a change", () => {
    it("reports a draft another window settled, after its own save was confirmed", async () => {
        const f = await fixture();
        const c = await f.client();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await c.records.open(f.record.id, { checkpoint });
        const awaitReceipt = c.awaitReceipt.bind(c);
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const receipt = await awaitReceipt(...args);
            const b = await (await f.client()).records.open(f.record.id, { checkpoint });
            await vi.waitFor(() => expect(snap(b)).toMatchObject({
                recovery: null, checkpoint: { needsReview: false, stored: false },
            }));
            return receipt;
        });
        a.session.setBody("Mine");
        const flushed = await a.session.flush();
        expect(snap(a).checkpoint?.problem?.code).toBe("conflict");
        expect(flushed).toMatchObject({ ok: false, problem: { code: "conflict" } });
    });
});

describe("a draft typed during a save, and a record too large to follow", () => {
    it.each(["confirmed push", "applied optimistic record", "merged optimistic record", "no record"] as const)(
        "settles a pending submit followed by a recordless confirmation (%s)", async witness => {
            const f = await fixture();
            f.replica.stallConfirmations();
            const c = await f.client();
            const { session } = await c.records.open(f.record.id, { checkpoint: { scope: crypto.randomUUID() } });
            const send = c.update.bind(c);
            vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
                const write = await send(...args);
                expect(write.state).toBe("pending");
                if (witness === "confirmed push") return write;
                // These handles receive only status when the log confirms. Write
                // can retain the pending record alongside that confirmed status.
                const { records, ...status } = write.receipt;
                const handle = new Write(witness === "no record" ? status : { ...status, records });
                void write.confirmed.then(({ records: _records, ...confirmed }) => handle.update(confirmed));
                return handle;
            });
            const lookup = c.awaitReceipt.bind(c);
            vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
                f.replica.stallConfirmations(false);
                f.replica.confirmAll();
                const { records: _records, ...confirmed } = await lookup(...args);
                session.patchFrontmatter({ title: "Later" });
                return witness === "merged optimistic record" ? { ...confirmed, status: "merged" } : confirmed;
            });
            session.patchFrontmatter({ title: "First" });
            const result = await session.flush();
            const witnessed = witness === "confirmed push" || witness === "applied optimistic record";
            expect(result.ok).toBe(witnessed);
            expect(session.getSnapshot()).toMatchObject({
                checkpoint: { needsReview: !witnessed }, frontmatter: { title: "Later" },
            });
            expect(f.stored().frontmatter.get("title")).toBe(witnessed ? "Later" : "First");
        },
    );

    it("asks about a field typed during a save that someone set to another type of the same value", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id, { checkpoint: { scope: crypto.randomUUID() } });
        const receipt = c.awaitReceipt.bind(c);
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const confirmed = await receipt(...args);
            a.session.patchFrontmatter({ rating: "9007199254740993" });
            f.replica.editElsewhere(f.record.id, { frontmatter: { rating: 9007199254740993n } });
            return confirmed;
        });
        a.session.setBody("My edit");
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(f.stored().frontmatter.get("rating")).toBe(9007199254740993n);
    });

    it("follows frontmatter from a peer even when the document exceeds the open text limit", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id);
        a.session.setBody("Mine");
        const get = c.get.bind(c);
        vi.spyOn(c, "get").mockImplementationOnce(async (...args) => {
            f.replica.editElsewhere(f.record.id, { frontmatter: { title: "x".repeat(8 * 1024 * 1024) } });
            return get(...args);
        });
        expect((await a.session.flush()).ok).toBe(true);
        expect(snap(a).state).toBe("saved");
        expect(f.stored().body).toBe("Mine");
    });
});

describe("a write that is refused", () => {
    it("stops at a second refusal, with the draft", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id);
        const send = c.update.bind(c);
        let attempts = 0;
        vi.spyOn(c, "update").mockImplementation(async (...args) => {
            f.replica.editElsewhere(f.record.id, { frontmatter: { status: `peer-${++attempts}` } });
            return send(...args);
        });
        a.session.setBody("My body");
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(attempts).toBe(2);
        expect(snap(a)).toMatchObject({ state: "conflict", body: "My body" });
    });

    it("asks when the log refuses a write after its flush answered", async () => {
        const f = await fixture({ confirmDelayMs: null });
        const c = await f.client();
        const a = await c.records.open(f.record.id, { checkpoint: { scope: crypto.randomUUID() } });
        const lookup = vi.spyOn(c, "awaitReceipt").mockImplementation((m) => c.receipt(m));
        const update = vi.spyOn(c, "update");
        a.session.setBody("Mine");
        expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        f.replica.reject(snap(a).recovery!.mutationId);
        f.replica.editElsewhere(f.record.id, { frontmatter: { status: "Peer" } });
        lookup.mockImplementation((m) => {
            f.replica.confirmAll();
            return c.receipt(m);
        });
        // The flush that wrote is over: the write is not made again unasked.
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(update).toHaveBeenCalledTimes(1);
        expect(snap(a)).toMatchObject({ body: "Mine", remote: { frontmatter: { status: "Peer" } } });
    });
});

describe("a stored draft and the record it is against", () => {
    it("keeps text typed during a save of fields when someone saves the same text and then another", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id, { checkpoint: { scope: crypto.randomUUID() } });
        const receipt = c.awaitReceipt.bind(c);
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const confirmed = await receipt(...args);
            a.session.setBody("My later typing");
            f.replica.editElsewhere(f.record.id, { body: "My later typing" });
            return confirmed;
        });
        const update = vi.spyOn(c, "update");
        a.session.patchFrontmatter({ title: "Mine" });
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        f.replica.editElsewhere(f.record.id, { body: "Replacement" });
        await vi.waitFor(() => expect(snap(a).remote?.body).toBe("Replacement"));
        expect(update).toHaveBeenCalledTimes(1);
        expect(snap(a)).toMatchObject({ body: "My later typing", checkpoint: { needsReview: true } });
    });

    it("keeps the body it was typed over when a change it followed is taken back", async () => {
        const f = await fixture({ confirmDelayMs: null });
        const c = await f.client(), peer = await f.client();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await c.records.open(f.record.id, { checkpoint });
        const baseBody = snap(a).body;
        a.session.setBody("Older local draft");
        const write = await peer.update(f.record.id, { patch: { status: "Unconfirmed" } });
        await vi.waitFor(() => expect(snap(a).record.frontmatter.status).toBe("Unconfirmed"));
        f.replica.reject(write.mutationId);
        f.replica.editElsewhere(f.record.id, { body: "Different remote body" });
        await vi.waitFor(() => expect(snap(a).remote?.body).toBe("Different remote body"));
        await a.session.keepDraft();
        a.release();
        c.close();
        const reopened = await (await f.client()).records.open(f.record.id, { checkpoint });
        expect(snap(reopened)).toMatchObject({ body: "Older local draft", checkpoint: { baseBody, needsReview: true } });
    });

    it("leaves a draft another window reviews alone while the room's text changes", async () => {
        const f = await fixture();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await f.open(await f.client(), { checkpoint });
        a.session.patchFrontmatter({ title: "My title" });
        await a.session.keepDraft();
        const b = await (await f.client()).records.open(f.record.id, { checkpoint });
        f.replica.editElsewhere(f.record.id, { body: "Peer text" });
        await vi.waitFor(() => expect(snap(a).body).toBe("Peer text"));
        await vi.waitFor(() => expect(snap(b).remote?.body).toBe("Peer text"));
        await a.session.keepDraft();
        await expect(b.session.reviewDraft("mine")).resolves.toBeUndefined();
    });

    it("keeps text a room handed back that reads as a body the record had on the way", async () => {
        const f = await fixture();
        const c = await f.client();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await f.open(c, { checkpoint });
        a.session.patchFrontmatter({ title: "My title" });
        f.replica.editElsewhere(f.record.id, { body: "B" });
        await shows(a, "B");
        await vi.waitFor(() => expect(snap(a).record.body).toBe("B"));
        f.replica.editElsewhere(f.record.id, { body: "C", frontmatter: { title: "Their title" } });
        await shows(a, "C");
        await vi.waitFor(() => expect(snap(a).state).toBe("conflict"));
        const editor = text(a);
        editor.delete(0, editor.length);
        editor.insert(0, "B");
        f.replica.editElsewhere(f.record.id, {}, { snapshot: true });
        await vi.waitFor(() => expect(snap(a)).toMatchObject({ room: null, body: "B" }));
        await a.session.keepDraft();
        a.release();
        c.close();
        const reopened = await (await f.client()).records.open(f.record.id, { checkpoint });
        expect(snap(reopened).body).toBe("B");
        await reopened.session.reviewDraft("mine");
        expect(await reopened.session.flush()).toMatchObject({ ok: true, record: { body: "B", frontmatter: { title: "My title" } } });
    });
});

describe("a conflict in a room", () => {
    it("shows the record as it is now when the field returns to what the draft was made against", async () => {
        const f = await fixture();
        const a = await f.open(await f.client());
        const title = snap(a).record.frontmatter.title as string;
        a.session.patchFrontmatter({ title: "Mine" });
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Theirs" } });
        await vi.waitFor(() => expect(snap(a).remote?.frontmatter.title).toBe("Theirs"));
        f.replica.editElsewhere(f.record.id, { frontmatter: { title, status: "later" } });
        await vi.waitFor(() => expect(snap(a).remote?.frontmatter.status).toBe("later"));
        expect(snap(a).remote?.revision).toBe(snap(a).record.revision);
    });
});

describe("a refused write and what is made again", () => {
    it("keeps a reversion typed during a refused body save for review against a different peer body", async () => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id);
        const update = c.update.bind(c);
        vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
            a.session.setBody(BODY);
            f.replica.editElsewhere(f.record.id, { body: "Peer" });
            return update(...args);
        });
        a.session.setBody("First");
        expect(await a.session.flush()).toMatchObject({ok: false, problem: {code: "conflict"}});
        expect(snap(a)).toMatchObject({state: "conflict", body: BODY, remote: {body: "Peer"}});
    });

    it("surfaces a checkpoint write failure when retiring a refused mutation before retry", async () => {
        const f = await fixture();
        const c = await f.client();
        let failure = false;
        const checkpoint = {scope: crypto.randomUUID(), store: {
            read: browserDraftStore.read, replace: vi.fn<typeof browserDraftStore.replace>(async (key, rev, next) => {
                if (!failure && next && !JSON.parse(next.value).capture) {
                    failure = true;
                    throw Error("device write failed");
                }
                return browserDraftStore.replace(key, rev, next);
            }),
        }};
        const a = await c.records.open(f.record.id, { checkpoint });
        const update = c.update.bind(c);
        const calls = vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
            f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Peer" } });
            return update(...args);
        });
        a.session.setBody("Mine");
        const result = await a.session.flush();
        expect(failure).toBe(true);
        expect(result.ok).toBe(false);
        expect(calls).toHaveBeenCalledTimes(1);
        expect(snap(a).checkpoint?.problem?.message).toBe("device write failed");
    });

    it.each(["conflict", "not_found", "outcome_unknown", "timeout"] as const)("classifies the second dispatch's %s", async code => {
        const f = await fixture();
        const c = await f.client();
        const a = await c.records.open(f.record.id);
        const update = c.update.bind(c);
        const calls = vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
            f.replica.editElsewhere(f.record.id, {frontmatter: {status: "first"}});
            return update(...args);
        }).mockImplementationOnce(async (...args) => {
            if (code === "timeout") {
                const signal = args[2]!.signal!;
                await new Promise<void>(r => signal.addEventListener("abort", () => r(), { once: true }));
                throw signal.reason;
            }
            f.replica.failNextWrite(mdbaseError(code, "second refusal").toProblem());
            return update(...args);
        });
        a.session.setBody("Mine");
        const expectedCode = code === "timeout" ? "cancelled" : code;
        expect(await a.session.flush({timeoutMs: 180})).toMatchObject({ok: false, problem: {code: expectedCode}});
        expect(calls).toHaveBeenCalledTimes(2);
        expect(snap(a)).toMatchObject({
            body: "Mine", problem: {code: expectedCode},
            state: code === "not_found" ? "deleted" : code === "conflict" ? "conflict" : "recovery",
            remote: code === "conflict" ? {frontmatter: {status: "first"}} : null,
            recovery: code === "not_found" || code === "conflict" ? null : {mutationId: calls.mock.calls[1]![2]!.mutationId},
        });
    });

    it("cancellation in refusal readback stops retry before dispatch", async () => {
        const f = await fixture(), c = await f.client();
        const a = await c.records.open(f.record.id);
        const cancel = new AbortController();
        const update = c.update.bind(c);
        const calls = vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
            f.replica.editElsewhere(f.record.id, {frontmatter: {title: "Peer"}});
            try { return await update(...args); }
            finally {
                const get = c.get.bind(c);
                vi.spyOn(c, "get").mockImplementationOnce(async (...getArgs) => {
                    const seen = await get(...getArgs);
                    cancel.abort();
                    return seen;
                });
            }
        });
        a.session.setBody("Mine");
        expect(await a.session.flush({signal: cancel.signal})).toMatchObject({ok: false, problem: {code: "cancelled"}});
        expect(calls).toHaveBeenCalledTimes(1);
        expect(snap(a)).toMatchObject({body: "Mine", recovery: null});
    });
});

describe("a room that ends or grows under a draft of fields", () => {
    function roomHarness() {
        let events!: RoomEvents;
        const room: RoomProvider = { feature: "room-v1", async join(_c, _id) {
            return {status: "live", saved: true, draft: null, text: {}, listen(ev) { events = ev; }, flush: async () => {}, close: () => null};
        }};
        return {room, end: () => events.ended(null)};
    }

    it("reviews text handed back after a whole-record save was captured", async () => {
        const f = await fixture(), c = await f.client();
        let join!: () => void;
        const joining = new Promise<void>(resolve => { join = resolve; });
        let events!: RoomEvents;
        const room: RoomProvider = { feature: "room-v1", async join() {
            await joining;
            return { status: "live", saved: true, draft: null, text: {}, listen(ev) { events = ev; }, flush: async () => {}, close: () => null };
        } };
        const { session } = await c.records.open(f.record.id, { room, checkpoint: { scope: crypto.randomUUID() } });
        const lookup = c.awaitReceipt.bind(c);
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const { records: _records, ...status } = await lookup(...args);
            join();
            await vi.waitFor(() => expect(session.getSnapshot().room?.status).toBe("live"));
            events.ended({ base: BODY, body: "Room text" });
            return status;
        });
        session.patchFrontmatter({ title: "First" });
        expect(await session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(session.getSnapshot()).toMatchObject({
            body: "Room text", remote: { body: BODY }, checkpoint: { needsReview: true },
        });
    });

    it("does not retry a room write if the room ends during the pre-dispatch checkpoint", async () => {
        const f = await fixture();
        const c = await f.client();
        const h = roomHarness();
        const checkpoint = {scope: crypto.randomUUID(), store: {
            read: browserDraftStore.read, replace: vi.fn<typeof browserDraftStore.replace>(async (key, rev, next) => {
                if (next && JSON.parse(next.value).capture?.loose) h.end();
                return browserDraftStore.replace(key, rev, next);
            }),
        }};
        const a = await c.records.open(f.record.id, {checkpoint, room: h.room});
        await vi.waitFor(() => expect(snap(a).room?.status).toBe("live"));
        const update = c.update.bind(c);
        const calls = vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
            expect(args[1].ifRevision).toBeUndefined();
            f.replica.editElsewhere(f.record.id, {body: "Peer"});
            f.replica.failNextWrite({code: "conflict", message: "refused", recovery: "refresh"});
            return update(...args);
        });
        a.session.patchFrontmatter({title: "Mine"});
        expect(await a.session.flush()).toMatchObject({ok: false, problem: {code: "conflict"}});
        expect(calls).toHaveBeenCalledTimes(1);
    });

    it("a room conflict follows a peer above the admission budget", async () => {
        const f = await fixture();
        const c = await f.client();
        const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
            if (bytes > 1024 * 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
        });
        s.resume({room: roomHarness().room});
        try {
            await vi.waitFor(() => expect(s.getSnapshot().room?.status).toBe("live"));
            s.patchFrontmatter({title: "Mine"});
            f.replica.editElsewhere(f.record.id, {frontmatter: {title: "Peer"}});
            await s.refresh();
            expect(s.getSnapshot().state).toBe("conflict");
            f.replica.editElsewhere(f.record.id, {body: "x".repeat(900_000), frontmatter: {title: "Shared"}});
            const refresh = await s.refresh().then(() => "resolved", () => "threw");
            const flush = await s.flush().then(() => "resolved", () => "threw");
            expect({refresh, flush}).toEqual({refresh: "resolved", flush: "resolved"});
        } finally { try { s.suspend(); } catch {} }
    });
});

describe("a draft that follows, stored and budgeted", () => {
    it("charges every occurrence of a repeated field inside one array", async () => {
        const f = await fixture(), c = await f.client();
        const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
            if (bytes > 16 * 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
        });
        s.resume({});
        s.setBody("Keep this");
        try {
            expect(() => s.patchFrontmatter({ labels: Array(32).fill("x".repeat(512)) }))
                .toThrowError(expect.objectContaining({reason: "record_session_budget"}));
            expect(s.getSnapshot().body).toBe("Keep this");
            expect(s.getSnapshot().frontmatter.labels).toBeUndefined();
        } finally { s.suspend(); }
    });

    it("publishes saved when a recovered confirmation replaces a large obsolete draft base", async () => {
        const f = await fixture(), c = await f.client();
        const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
            if (bytes > 54 * 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
        });
        const mutation = crypto.randomUUID();
        await s.openCheckpoint({scope: crypto.randomUUID(), importDraft: {
            baseBody: "x".repeat(22 * 1024), body: "mine",
            recovery: {mutationId: mutation, recordId: f.record.id, baseRevision: null},
        }});
        s.resume({});
        try {
            f.replica.editElsewhere(f.record.id, {body: "mine", frontmatter: {title: "y".repeat(8 * 1024)}});
            vi.spyOn(c, "awaitReceipt").mockResolvedValue({mutation, state: "confirmed"});
            expect((await s.flush()).ok).toBe(true);
            expect(s.getSnapshot()).toMatchObject({state: "saved", body: "mine", remote: null, recovery: null,
                checkpoint: {needsReview: false, stored: false}});
        } finally { s.suspend(); }
    });

    it("publishes saved when the submitted Write gains a large related record during settlement", async () => {
        const f = await fixture(), c = await f.client();
        const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
            if (bytes > 40 * 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
        });
        const extra = f.replica.seed({path: "related.md", body: "c".repeat(24 * 1024)});
        const row = await c.get(extra.id, {include});
        const awaitReceipt = c.awaitReceipt.bind(c);
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const receipt = await awaitReceipt(...args);
            const write = s.getSnapshot().recovery!.write!;
            write.update({...receipt, records: [...receipt.records ?? [], row]});
            expect(s.retainedBytes()).toBeGreaterThan(40 * 1024);
            return receipt;
        });
        s.resume({});
        try {
            s.setBody("mine");
            expect((await s.flush()).ok).toBe(true);
            expect(s.getSnapshot()).toMatchObject({state: "saved", body: "mine", recovery: null});
            expect(f.stored().body).toBe("mine");
        } finally { s.suspend(); }
    });

    it("takes the body, base and in-flight body from a closing room above the admission budget", async () => {
        const f = await fixture(), c = await f.client();
        const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
            if (bytes > 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
        });
        const body = "b".repeat(1024), base = "a".repeat(2048), submitted = "c".repeat(4096);
        const flight = {body: submitted, mutation: crypto.randomUUID(), outcome: new Promise<boolean>(() => {})};
        s.resume({room: {feature: "room-v1", async join() {
            return {status: "live", saved: false, draft: null, text: {}, listen() {}, flush: async () => {}, close: () => ({body, base, flight})};
        }}});
        await vi.waitFor(() => expect(s.getSnapshot().room?.status).toBe("live"));
        s.suspend();
        expect(s.getSnapshot()).toMatchObject({state: "unsaved", room: null, body});
        expect(s.retainedBytes()).toBeGreaterThanOrEqual((body.length + base.length + submitted.length) * 2);
    });

    it("publishes a peer above the admission budget for post-confirmation checkpoint review", async () => {
        const f = await fixture(), c = await f.client();
        const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
            if (bytes > 1024 * 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
        });
        await s.openCheckpoint({scope: crypto.randomUUID()});
        s.resume({});
        const receipt = c.awaitReceipt.bind(c);
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const original = await receipt(...args);
            s.setBody("Later");
            f.replica.editElsewhere(f.record.id, {body: "x".repeat(2_150_000)});
            return original;
        });
        s.setBody("Mine");
        try {
            await expect(s.flush()).resolves.toMatchObject({ok: false, problem: {reason: "record_draft_review"}});
            expect(s.getSnapshot()).toMatchObject({state: "conflict", body: "Later", checkpoint: {needsReview: true}});
            expect(s.getSnapshot().remote?.body?.length).toBe(2_150_000);
            await s.reviewDraft("theirs");
            expect(s.getSnapshot().state).toBe("saved");
        } finally { try { s.suspend(); } catch {} }
    });

    it("a second window cannot clear the generation that advanced with an ordinary follow", async () => {
        const f = await fixture();
        const checkpoint = { scope: crypto.randomUUID() };
        const a = await (await f.client()).records.open(f.record.id, { checkpoint });
        a.session.setBody("Mine");
        await a.session.keepDraft();
        const b = await (await f.client()).records.open(f.record.id, { checkpoint });
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Shared", status: "Peer" } });
        await vi.waitFor(() => expect(snap(a).checkpoint?.baseFrontmatter).toMatchObject({ status: "Peer" }));
        await a.session.keepDraft();
        await vi.waitFor(() => expect(snap(b).remote?.frontmatter.status).toBe("Peer"));
        await expect(b.session.reviewDraft("theirs")).rejects.toMatchObject({ code: "conflict" });
        const reopened = await (await f.client()).records.open(f.record.id, { checkpoint });
        expect(snap(reopened)).toMatchObject({ body: "Mine", checkpoint: { baseFrontmatter: { status: "Peer" }, needsReview: true } });
    });
});
