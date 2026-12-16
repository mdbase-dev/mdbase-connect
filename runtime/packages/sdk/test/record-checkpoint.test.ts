import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect } from "../src/thin-client.js";
import { mdbaseError } from "../src/errors.js";
import { MemoryReplica } from "../src/testing/index.js";
import { RecordSessionImpl } from "../src/records/session.js";
import { include } from "../src/records/witness.js";
import { browserDraftDatabase, browserDraftStore, DraftCheckpoint, RECORD_DRAFTS_DATABASE } from "../src/records/checkpoint.js";
import { clientFrame } from "../src/wire.js";
import type { Connector } from "../src/transport/port.js";
import { memoryWriteLedgerStore, type MdbaseClient, type RecordCheckpointStore, type RecordSession } from "../src/index.js";

const clients: MdbaseClient[] = [];
afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function fixture() {
    const replica = new MemoryReplica();
    const record = replica.seed({ path: "draft.md", body: "Original", frontmatter: { title: "Title" } });
    const checkpoint = { scope: crypto.randomUUID() };
    const ledger = memoryWriteLedgerStore();
    const open = async (connector = replica.connector()) => {
        const client = await connect({ connector, app: { name: "reader", version: "test" }, reconnect: false, ledger });
        clients.push(client);
        return client;
    };
    return { replica, record, open, checkpoint, ledger };
}

describe("device-local record draft", () => {
    it("keeps drafts in the client's own store, which another store never offers and erasure empties", async () => {
        const f = fixture();
        const own = `drafts-${crypto.randomUUID()}`, other = `drafts-${crypto.randomUUID()}`;
        const open = async (name: string) => {
            const client = await connect({ connector: f.replica.connector(), app: { name: "reader", version: "test" }, reconnect: false,
                ledger: f.ledger, drafts: browserDraftDatabase(name) });
            clients.push(client);
            return client;
        };
        const first = await open(own);
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Unsaved");
        await a.session.keepDraft();
        a.release();
        first.close();

        const elsewhere = await open(other);
        const b = await elsewhere.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: { needsReview: false } });
        b.release();
        const shared = await f.open();
        const c = await shared.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(c.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: { needsReview: false } });
        c.release();

        const again = await open(own);
        const d = await again.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(d.session.getSnapshot()).toMatchObject({ body: "Unsaved", checkpoint: { needsReview: true } });
        d.release();
        again.close();

        // The open connection gives way to the delete.
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(own);
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
        const erased = await open(own);
        const e = await erased.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(e.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: { needsReview: false } });
    });

    const remove = (name: string) => new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
    const exists = async (name: string) => (await indexedDB.databases()).some(d => d.name === name);

    it("leaves an erased store erased when the client closes with typing still to store", async () => {
        const f = fixture();
        const name = `drafts-${crypto.randomUUID()}`;
        const client = await connect({ connector: f.replica.connector(), app: { name: "reader", version: "test" }, reconnect: false,
            ledger: f.ledger, drafts: browserDraftDatabase(name) });
        clients.push(client);
        const a = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Stored");
        await a.session.keepDraft();
        a.session.setBody("Stored, and typed on");
        await remove(name);
        client.close();
        await expect(a.session.keepDraft()).rejects.toMatchObject({ code: "unavailable" });
        expect(await exists(name)).toBe(false);
    });

    it("ends a store erased while the page had lost its connection", async () => {
        const name = `drafts-${crypto.randomUUID()}`;
        const open = vi.spyOn(indexedDB, "open");
        const store = browserDraftDatabase(name);
        await store.replace("a key", null, { revision: "first", value: "typed" });
        const db = (open.mock.results[0]!.value as IDBOpenDBRequest).result;
        db.close();
        db.onclose!(new Event("close"));
        // The browser may close a connection with the data intact.
        expect(await store.read("a key")).toEqual({ revision: "first", value: "typed" });
        const again = (open.mock.results[1]!.value as IDBOpenDBRequest).result;
        again.close();
        again.onclose!(new Event("close"));
        await remove(name);
        await expect(store.replace("a key", "first", { revision: "second", value: "typed late" })).rejects.toMatchObject({ code: "unavailable" });
        expect(await exists(name)).toBe(false);
        expect(await browserDraftDatabase(name).read("a key")).toBeNull();
    });

    it("keeps storing drafts of a client without an installation after the shared store was erased", async () => {
        await browserDraftStore.read("a key");
        await remove(RECORD_DRAFTS_DATABASE);
        const key = crypto.randomUUID();
        await browserDraftStore.replace(key, null, { revision: "first", value: "typed" });
        expect(await browserDraftStore.read(key)).toEqual({ revision: "first", value: "typed" });
    });

    it("schedules nothing more once disposed, whatever settles later", async () => {
        vi.useFakeTimers();
        try {
            let finish!: () => void;
            const keepDraft = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
            const checkpoint = new DraftCheckpoint(browserDraftStore, "a key", null, keepDraft, () => {});
            checkpoint.edited();
            await vi.advanceTimersByTimeAsync(250);
            expect(keepDraft).toHaveBeenCalledTimes(1);
            checkpoint.edited();
            const settle = finish;
            checkpoint.dispose();
            // What was typed during the write under way is stored once, now.
            expect(keepDraft).toHaveBeenCalledTimes(2);
            settle();
            checkpoint.edited();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(keepDraft).toHaveBeenCalledTimes(2);
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.useRealTimers(); }
    });

    it("stores the last typing when the client closes while an earlier write is under way", async () => {
        const f = fixture();
        const client = await f.open();
        const replace = vi.fn(browserDraftStore.replace);
        const checkpoint = { ...f.checkpoint, store: { read: browserDraftStore.read, replace } };
        const a = await client.records.open(f.record.id, { checkpoint });
        a.session.setBody("First");
        const first = a.session.keepDraft();
        a.session.setBody("Last");
        client.close();
        await first;
        await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(2));
        const b = await (await f.open()).records.open(f.record.id, { checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Last", checkpoint: { needsReview: true } });
    });

    it.each([false, true])("pauses on reload and retains the first edit's base (peer changed: %s)", async changed => {
        const f = fixture();
        const first = await f.open();
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        const originalRevision = a.session.getSnapshot().record.revision;
        a.session.setBody("Earlier typing");
        a.session.patchFrontmatter({ title: undefined, tags: ["recovered"] });
        if (changed) f.replica.editElsewhere(f.record.id, { body: "Peer edit" });
        a.session.setBody("Latest typing");
        await a.session.keepDraft();
        a.release();
        first.close();

        const second = await f.open();
        const update = vi.spyOn(second, "update");
        const b = await second.records.open(f.record.id, { checkpoint: f.checkpoint, autosave: { idleMs: 1 } });
        expect(b.session.getSnapshot()).toMatchObject({
            checkpoint: { needsReview: true, baseBody: "Original", baseRevision: originalRevision },
            body: "Latest typing", frontmatter: { tags: ["recovered"] },
            remote: { body: changed ? "Peer edit" : "Original" },
        });
        expect(b.session.getSnapshot().frontmatter).not.toHaveProperty("title");
        expect(() => b.session.setBody("Overwrite")).toThrow();
        expect(() => b.session.patchFrontmatter({ title: "Overwrite" })).toThrow();
        expect(await b.session.flush()).toMatchObject({ ok: false });
        expect(update).not.toHaveBeenCalled();
        await b.session.reviewDraft("mine");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(1);
        const c = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(c.session.getSnapshot()).toMatchObject({ body: "Latest typing", checkpoint: { needsReview: false } });
    });

    it("asks about a stored draft when the record has its letters only among other words", async () => {
        const f = fixture();
        const first = await f.open();
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Original ok");
        await a.session.keepDraft();
        a.release();
        first.close();
        f.replica.editElsewhere(f.record.id, { body: "Original look at this" });
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original ok", checkpoint: { needsReview: true } });
    });

    it("drops a stored draft of text typed in two places once the record has both, typed on", async () => {
        const f = fixture();
        const first = await f.open();
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Mine. Original and the");
        await a.session.keepDraft();
        a.release();
        first.close();
        f.replica.editElsewhere(f.record.id, { body: "Mine. Original and their words" });
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Mine. Original and their words", state: "saved", checkpoint: { needsReview: false } });
    });

    it("drops a stored draft whose text the record already has", async () => {
        const f = fixture();
        const first = await f.open();
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Original and more");
        await a.session.keepDraft();
        a.release();
        first.close();
        // Someone else saved those words and typed on.
        f.replica.editElsewhere(f.record.id, { body: "Original and more, typed on" });
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original and more, typed on", state: "saved", checkpoint: { needsReview: false } });
        b.release();
        // It is gone from the store, not passed over: a record that no longer has the words is not asked about.
        f.replica.editElsewhere(f.record.id, { body: "Rewritten" });
        const c = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(c.session.getSnapshot()).toMatchObject({ body: "Rewritten", state: "saved", checkpoint: { needsReview: false } });
    });

    it("asks about a stored draft that took text out, or whose text the record lacks", async () => {
        for (const [draft, record] of [["Orig", "Original and more"], ["Original, mine", "Original, theirs"]] as const) {
            const f = fixture();
            const first = await f.open();
            const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
            a.session.setBody(draft);
            await a.session.keepDraft();
            a.release();
            first.close();
            f.replica.editElsewhere(f.record.id, { body: record });
            const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
            expect(b.session.getSnapshot()).toMatchObject({ body: draft, state: "conflict", checkpoint: { needsReview: true } });
        }
    });

    it("keeps the record when asked to restore a draft the record has come to hold", async () => {
        const f = fixture();
        const first = await f.open();
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Original and more");
        await a.session.keepDraft();
        a.release();
        first.close();
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original and more", checkpoint: { needsReview: true } });
        f.replica.editElsewhere(f.record.id, { body: "Original and more, typed on" });
        await vi.waitFor(() => expect(b.session.getSnapshot().remote?.body).toBe("Original and more, typed on"));
        await b.session.reviewDraft("mine");
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original and more, typed on", state: "saved", checkpoint: { needsReview: false } });
        expect(f.replica.allRecords.find(r => r.id === f.record.id)!.body).toBe("Original and more, typed on");
    });

    it("preserves the newer window's checkpoint when an older review discards its copy", async () => {
        const f = fixture();
        const a = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("First");
        await a.session.keepDraft();
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Second");
        await a.session.keepDraft();
        await expect(b.session.reviewDraft("theirs")).rejects.toThrow();
        expect(b.session.getSnapshot().checkpoint?.needsReview).toBe(true);
        const c = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(c.session.getSnapshot().body).toBe("Second");
        await c.session.reviewDraft("theirs");
        expect(c.session.getSnapshot().body).toBe("Original");
    });

    it.each(["mine", "theirs"] as const)("reviews an older window's write after another window discarded the draft (%s)", async choice => {
        const f = fixture();
        const client = await f.open();
        const update = vi.spyOn(client, "update");
        const a = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Earlier draft");
        await a.session.keepDraft();
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        await b.session.reviewDraft("theirs");
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Peer title" } });
        a.session.setBody("Later typing in the older window");
        await expect(a.session.keepDraft()).rejects.toThrow();
        expect(a.session.getSnapshot()).toMatchObject({ state: "conflict", body: "Later typing in the older window",
            remote: { frontmatter: { title: "Peer title" } }, checkpoint: { stored: false, needsReview: true } });
        expect(() => a.session.setBody("Overwrite")).toThrow();
        expect(await a.session.flush()).toMatchObject({ ok: false });
        const openAgain = async () => (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        const c = await openAgain();
        expect(c.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: { stored: false, needsReview: false } });
        expect(update).not.toHaveBeenCalled();
        await a.session.reviewDraft(choice);
        const mine = choice === "mine";
        const body = mine ? "Later typing in the older window" : "Original";
        expect((await openAgain()).session.getSnapshot()).toMatchObject({ body, checkpoint: { stored: mine, needsReview: mine } });
        expect(await a.session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(mine ? 1 : 0);
        expect(await client.get(f.record.id, { include: { body: true } })).toMatchObject({ body, frontmatter: { title: "Peer title" } });
    });

    it.each(["mine", "theirs"] as const)("leaves another window's stored draft alone, whichever is chosen (%s)", async choice => {
        const f = fixture();
        const client = await f.open();
        const update = vi.spyOn(client, "update");
        const a = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("First");
        await a.session.keepDraft();
        const other = await f.open();
        const b = await other.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "First", checkpoint: { needsReview: true } });
        await b.session.reviewDraft("mine");
        b.session.setBody("Second window's work");
        await b.session.keepDraft();
        a.session.setBody("First window's work");
        expect(await a.session.flush()).toMatchObject({ ok: false });
        expect(a.session.getSnapshot()).toMatchObject({ remote: { body: "Original" }, recovery: null,
            checkpoint: { needsReview: true, stored: false } });
        const openAgain = async () => (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect((await openAgain()).session.getSnapshot().body).toBe("Second window's work");
        expect(update).not.toHaveBeenCalled();
        b.session.setBody("Still typing");
        await b.session.keepDraft();
        await a.session.reviewDraft(choice);
        const mine = choice === "mine";
        const body = mine ? "First window's work" : "Original";
        // Kept, this window's edits have no stored copy: the other window's draft has the place.
        expect(a.session.getSnapshot()).toMatchObject({ body, checkpoint: { needsReview: false, stored: false,
            problem: mine ? { message: "The stored draft changed in another editor." } : null } });
        expect((await openAgain()).session.getSnapshot().body).toBe("Still typing");
        expect(b.session.getSnapshot().body).toBe("Still typing");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(mine ? 1 : 0);
        expect((await client.get(f.record.id, { include: { body: true } })).body).toBe(body);
        expect((await openAgain()).session.getSnapshot().body).toBe("Still typing");
        if (mine) {
            // The two windows now meet in the record, as two devices would.
            expect(await b.session.flush()).toMatchObject({ ok: false });
            expect(b.session.getSnapshot()).toMatchObject({ state: "conflict", body: "Still typing", remote: { body } });
        }
    });

    it("asks again when a draft is stored after the one this window lost was discarded", async () => {
        const f = fixture();
        const a = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Earlier draft");
        await a.session.keepDraft();
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        await b.session.reviewDraft("theirs");
        a.session.setBody("Later typing in the older window");
        await expect(a.session.keepDraft()).rejects.toThrow();
        b.session.setBody("Typed in the other window");
        await b.session.keepDraft();
        await expect(a.session.reviewDraft("mine")).rejects.toThrow();
        expect(a.session.getSnapshot()).toMatchObject({ body: "Later typing in the older window", checkpoint: { needsReview: true } });
        await a.session.reviewDraft("mine");
        expect(a.session.getSnapshot()).toMatchObject({ body: "Later typing in the older window", state: "unsaved",
            checkpoint: { needsReview: false, stored: false } });
        const c = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(c.session.getSnapshot().body).toBe("Typed in the other window");
    });

    // The second draft changes nothing, and is still asked about: the record has none of its text.
    it.each(["First", "Gone"])("does not replace a draft another window stored while a choice to keep was queued (%s)", async body => {
        const f = fixture();
        let hold: (() => void) | undefined, held: (() => void) | undefined;
        const holding = new Promise<void>(resolve => { held = resolve; });
        const release = new Promise<void>(resolve => { hold = resolve; });
        let delay = false;
        const store: RecordCheckpointStore = {
            read: key => browserDraftStore.read(key),
            async replace(key, generation, next) {
                if (delay) { delay = false; held!(); await release; }
                return browserDraftStore.replace(key, generation, next);
            },
        };
        const client = await f.open();
        const page = new EventTarget();
        vi.stubGlobal("window", page);
        vi.stubGlobal("document", new EventTarget());
        const a = await client.records.open(f.record.id, { checkpoint: { ...f.checkpoint, store, importDraft: { body, baseBody: body === "Gone" ? body : "Original" } } });
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        await b.session.reviewDraft("mine");
        b.session.setBody("Unseen text from the other window");
        await b.session.keepDraft();
        // This window's page-hide write is waiting on storage when the choice is made.
        delay = true;
        page.dispatchEvent(new Event("pagehide"));
        await holding;
        const get = client.get.bind(client);
        let read!: () => void;
        const reading = new Promise<void>(resolve => { read = resolve; });
        vi.spyOn(client, "get").mockImplementationOnce(async (...args) => { const result = await get(...args); read(); return result; });
        const choice = a.session.reviewDraft("mine").then(() => "kept", () => "asked again");
        await reading;
        await new Promise(resolve => setTimeout(resolve, 0));
        hold!();
        expect(await choice).toBe("asked again");
        const stored = async () => (await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint })).session.getSnapshot().body;
        expect(await stored()).toBe("Unseen text from the other window");
        // Asked again, the choice knows of the other draft and leaves it.
        await a.session.reviewDraft("mine");
        expect(a.session.getSnapshot()).toMatchObject({ checkpoint: { needsReview: false, stored: false } });
        expect(await stored()).toBe("Unseen text from the other window");
    });

    it("keeps review actionable when an unchanged flush is reading during a generation conflict", async () => {
        const f = fixture();
        const client = await f.open();
        const a = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Earlier draft");
        await a.session.keepDraft();
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        await b.session.reviewDraft("theirs");
        a.session.setBody("Original");
        const get = client.get.bind(client);
        let resume!: () => void;
        const reading = new Promise<void>(resolve => { resume = resolve; });
        vi.spyOn(client, "get").mockImplementationOnce(async (...args) => {
            await reading;
            return get(...args);
        });
        const flushing = a.session.flush();
        await expect(a.session.keepDraft()).rejects.toThrow();
        resume();
        expect(await flushing).toMatchObject({ ok: false });
        expect(a.session.getSnapshot()).toMatchObject({ state: "conflict", remote: { body: "Original" }, checkpoint: { needsReview: true } });
        await a.session.reviewDraft("theirs");
    });

    it.each(["inline", "lookup"])("does not report a draft stored when the write that moves its base fails (%s receipt)", async mode => {
        const f = fixture();
        const client = await f.open();
        let key = "";
        const store: RecordCheckpointStore = {
            read: browserDraftStore.read,
            replace: (k, expected, next) => {
                key = k;
                if (next && JSON.parse(next.value).base.body === "First") throw new Error("storage full");
                return browserDraftStore.replace(k, expected, next);
            },
        };
        const a = await client.records.open(f.record.id, { checkpoint: { ...f.checkpoint, store } });
        const receipt = client.awaitReceipt.bind(client);
        vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const { records, ...status } = await receipt(...args);
            a.session.setBody("Later");
            await a.session.keepDraft();
            return mode === "inline" ? { ...status, records } : status;
        });
        a.session.setBody("First");
        await a.session.flush();
        // The text is stored, over the base it had before the save and with the save outstanding.
        expect(JSON.parse((await browserDraftStore.read(key))!.value)).toMatchObject({ body: "Later", base: { body: "Original" } });
        expect(a.session.getSnapshot()).toMatchObject({ body: "Later", recovery: null,
            checkpoint: { baseBody: "First", stored: false, problem: { message: "storage full" } } });
    });

    it("keeps the previous checkpoint when its replacement cannot be queued", async () => {
        const key = crypto.randomUUID();
        const first = { revision: crypto.randomUUID(), value: "First draft" };
        await browserDraftStore.replace(key, null, first);
        vi.spyOn(IDBObjectStore.prototype, "add").mockImplementationOnce(() => {
            throw new DOMException("Storage unavailable", "QuotaExceededError");
        });
        await expect(browserDraftStore.replace(key, first.revision, {
            revision: crypto.randomUUID(), value: "New draft",
        })).rejects.toThrow("Storage unavailable");
        expect(await browserDraftStore.read(key)).toEqual(first);
    });

    it.each(["mine", "theirs"] as const)("reviews the stored edit when the Worker died before capturing submit (%s)", async choice => {
        const f = fixture();
        const inner = f.replica.connector();
        let submits = 0;
        const dying: Connector = { description: inner.description, open: async (...args) => {
            const opened = await inner.open(...args);
            const send = opened.port.send.bind(opened.port);
            opened.port.send = frame => {
                const decoded = clientFrame.dec(frame);
                if (decoded.kind === "request" && decoded.method === "submit") {
                    submits++;
                    opened.port.close();
                    throw mdbaseError("unavailable", "connection closed");
                }
                send(frame);
            };
            return opened;
        }};
        const first = await f.open(dying);
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Never captured");
        expect(await a.session.flush()).toMatchObject({ ok: false });
        expect(submits).toBe(1);
        const mutation = a.session.getSnapshot().recovery!.mutationId;
        const intents = await f.ledger.list();
        expect(intents.map(entry => entry.mutationId)).toContain(mutation);
        expect(JSON.stringify(intents)).not.toContain("Never captured");
        first.close();

        const second = await f.open();
        const update = vi.spyOn(second, "update");
        const b = await second.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Never captured", recovery: { mutationId: mutation },
            checkpoint: { needsReview: true, baseBody: "Original" } });
        await vi.waitFor(() => expect(b.session.getSnapshot()).toMatchObject({
            state: "conflict", recovery: null, remote: { body: "Original" }, checkpoint: { needsReview: true },
        }));
        expect(await second.pendingWrites()).toHaveLength(0);
        expect((await second.get(f.record.id, { include: { body: true } })).body).toBe("Original");
        expect(update).not.toHaveBeenCalled();
        await b.session.reviewDraft(choice);
        expect(await b.session.flush()).toMatchObject({ ok: true });
        const restored = choice === "mine";
        expect(update).toHaveBeenCalledTimes(restored ? 1 : 0);
        if (restored) {
            const next = update.mock.calls[0]![2]!.mutationId;
            expect(next).not.toBe(mutation);
            expect(await second.receipt(next!)).toMatchObject({ mutation: next, state: "confirmed" });
        }
        expect((await second.get(f.record.id, { include: { body: true } })).body).toBe(restored ? "Never captured" : "Original");
        expect(b.session.getSnapshot()).toMatchObject({ state: "saved", checkpoint: { needsReview: false, stored: false } });
        const fresh = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(fresh.session.getSnapshot().checkpoint?.needsReview).toBe(false);
    });

    it.each(["mine", "theirs"] as const)("reviews an imported capture with no receipt (%s)", async choice => {
        const f = fixture(), client = await f.open();
        const record = await client.get(f.record.id);
        const recovery = { recordId: record.id, baseRevision: record.revision, mutationId: crypto.randomUUID() };
        const update = vi.spyOn(client, "update");
        const { session } = await client.records.open(record.id, { checkpoint: { ...f.checkpoint,
            importDraft: { baseBody: "Original", baseRevision: record.revision, body: "Imported", recovery },
        } });
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({
            state: "conflict", recovery: null, body: "Imported", remote: { body: "Original" }, checkpoint: { needsReview: true },
        }));
        expect(update).not.toHaveBeenCalled();
        await session.reviewDraft(choice);
        expect(await session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(choice === "mine" ? 1 : 0);
        if (choice === "mine") expect(update.mock.calls[0]![2]!.mutationId).not.toBe(recovery.mutationId);
        const fresh = await (await f.open()).records.open(record.id, { checkpoint: f.checkpoint });
        expect(fresh.session.getSnapshot()).toMatchObject({ body: choice === "mine" ? "Imported" : "Original",
            state: "saved", checkpoint: { needsReview: false, stored: false } });
    });

    it.each([false, true])("saves the living draft after a missing receipt (checkpoint: %s)", async stored => {
        const f = fixture(), client = await f.open();
        const { session } = await client.records.open(f.record.id, { checkpoint: stored ? f.checkpoint : undefined });
        const update = vi.spyOn(client, "update").mockRejectedValueOnce(mdbaseError("unavailable", "dispatch lost"));
        session.setBody("First");
        expect(await session.flush()).toMatchObject({ ok: false });
        const original = session.getSnapshot().recovery!.mutationId;
        session.setBody("Later typing");
        expect(await session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(3);
        expect(update.mock.calls[1]![2]!.mutationId).toBe(original);
        expect(update.mock.calls[1]![1].body).toBe("First");
        expect(await client.receipt(original)).toMatchObject({ state: "confirmed" });
        const next = update.mock.calls[2]![2]!.mutationId!;
        expect(next).not.toBe(original);
        expect(await client.receipt(next)).toMatchObject({ mutation: next, state: "confirmed" });
        expect(session.getSnapshot()).toMatchObject({ state: "saved", recovery: null, body: "Later typing" });
        expect((await client.get(f.record.id, { include: { body: true } })).body).toBe("Later typing");
    });

    it("keeps an undo typed during the lost dispatch, then clears its acknowledged draft base", async () => {
        const f = fixture(), client = await f.open();
        const { session } = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        const update = vi.spyOn(client, "update").mockRejectedValueOnce(mdbaseError("unavailable", "dispatch lost"));
        session.setBody("Unsent");
        expect(await session.flush()).toMatchObject({ ok: false });
        session.setBody("Original");
        expect(await session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(3);
        expect(update.mock.calls.map(([, changes]) => changes.body)).toEqual(["Unsent", "Unsent", "Original"]);
        f.replica.editElsewhere(f.record.id, { body: "Peer" });
        await vi.waitFor(() => expect(session.getSnapshot().body).toBe("Peer"));
        session.setBody("Original");
        await session.keepDraft();
        expect(session.getSnapshot().checkpoint?.baseBody).toBe("Peer");
        client.close();
        const reopened = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        await reopened.session.reviewDraft("mine");
        expect(await reopened.session.flush()).toMatchObject({ ok: true, record: { body: "Original" } });
    });

    it("counts the operation retained after dispatch against the record session budget", async () => {
        const f = fixture(), client = await f.open();
        const session = new RecordSessionImpl(client, await client.get(f.record.id, { include }), () => {});
        session.resume({});
        const text = "x".repeat(4096);
        session.patchFrontmatter({ labels: [text, text, text] });
        let beforeDispatch = 0;
        session.subscribe(() => {
            if (!beforeDispatch && session.getSnapshot().state === "saving") beforeDispatch = session.retainedBytes();
        });
        vi.spyOn(client, "update").mockRejectedValueOnce(mdbaseError("unavailable", "dispatch lost"));
        try {
            expect(await session.flush()).toMatchObject({ ok: false });
            expect(beforeDispatch).toBeGreaterThan(0);
            // Repeated entries within the separate update input count even when their text is shared.
            expect(session.retainedBytes() - beforeDispatch).toBeGreaterThanOrEqual(2 * text.length * 2);
        } finally { session.suspend(); }
    });

    it("can read a captured receipt on the same connection while the submit reply waits for confirmation", async () => {
        const f = fixture(), client = await f.open();
        f.replica.setOnline(false);
        const mutationId = crypto.randomUUID();
        let answered = false;
        const saving = client.update(f.record.id, { body: "Writing" }, { mutationId, wait: "confirmed" })
            .then(write => { answered = true; return write; });
        await vi.waitFor(async () => expect(await client.receipt(mutationId)).toMatchObject({ state: "pending" }));
        expect(answered).toBe(false);
        f.replica.confirmAll();
        expect((await saving).receipt).toMatchObject({ mutation: mutationId, state: "confirmed" });
    });

    it("keeps the capture when the replica returns an unknown receipt", async () => {
        const f = fixture(), client = await f.open();
        const { session } = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        const update = vi.spyOn(client, "update").mockRejectedValueOnce(mdbaseError("unavailable", "lost reply"));
        session.setBody("Writing");
        expect(await session.flush()).toMatchObject({ ok: false });
        const mutation = session.getSnapshot().recovery!.mutationId;
        vi.spyOn(client, "awaitReceipt").mockResolvedValue({ mutation, state: "unknown" });
        expect(await session.flush()).toMatchObject({ ok: false, problem: { reason: "record_receipt_pending" } });
        expect(session.getSnapshot()).toMatchObject({ state: "recovery", recovery: { mutationId: mutation, receipt: { state: "unknown" } } });
        expect(update).toHaveBeenCalledTimes(1);
    });

    it("keeps a recovery reference supplied without any captured edits", async () => {
        const f = fixture(), client = await f.open();
        const recovery = { recordId: f.record.id, baseRevision: null, mutationId: crypto.randomUUID() };
        const update = vi.spyOn(client, "update");
        const { session } = await client.records.open(f.record.id, { recovery });
        expect(await session.flush()).toMatchObject({ ok: false, problem: { code: "not_found" } });
        expect(session.getSnapshot()).toMatchObject({ state: "recovery", recovery });
        expect(update).not.toHaveBeenCalled();
    });

    it("keeps a concurrent discard when the other window finishes its missing receipt lookup", async () => {
        const f = fixture(), slow = await f.open(), other = await f.open();
        const record = await slow.get(f.record.id);
        const recovery = { recordId: record.id, baseRevision: record.revision, mutationId: crypto.randomUUID() };
        let resume!: () => void;
        const held = new Promise<void>(resolve => { resume = resolve; });
        const lookup = slow.awaitReceipt.bind(slow);
        const waiting = vi.spyOn(slow, "awaitReceipt").mockImplementation(async (...args) => { await held; return lookup(...args); });
        const stale = await slow.records.open(record.id, { checkpoint: { ...f.checkpoint,
            importDraft: { baseBody: "Original", body: "Discarded", recovery },
        } });
        await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
        const current = await other.records.open(record.id, { checkpoint: f.checkpoint });
        await vi.waitFor(() => expect(current.session.getSnapshot().recovery).toBeNull());
        await current.session.reviewDraft("theirs");
        resume();
        await vi.waitFor(() => expect(stale.session.getSnapshot().recovery).toBeNull());
        await expect(stale.session.reviewDraft("mine")).rejects.toMatchObject({ code: "conflict" });
        expect(stale.session.getSnapshot()).toMatchObject({
            recovery: null, checkpoint: { needsReview: true, stored: false, problem: { code: "conflict" } },
        });
        const fresh = await (await f.open()).records.open(record.id, { checkpoint: f.checkpoint });
        expect(fresh.session.getSnapshot()).toMatchObject({ state: "saved", body: "Original", checkpoint: { needsReview: false } });
        await expect(other.receipt(recovery.mutationId)).rejects.toMatchObject({ code: "not_found" });
    });

    it.each(["unchanged", "peer body", "peer field"] as const)(
        "settles a confirmed body and field patch without inline records (%s)",
        async (afterSave) => {
            const f = fixture();
            const client = await f.open();
            const lease = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
            const lookup = client.awaitReceipt.bind(client);
            vi.spyOn(client, "awaitReceipt").mockImplementation(async (...args) => {
                const receipt = await lookup(...args);
                expect(receipt.state).toBe("confirmed");
                if (afterSave === "peer body") f.replica.editElsewhere(f.record.id, { body: "Peer comment" });
                if (afterSave === "peer field") f.replica.editElsewhere(f.record.id, { frontmatter: { modified_at: "later" } });
                // Native receipt lookups return status without an inline record revision.
                const { records: _records, ...status } = receipt;
                return status;
            });
            const update = vi.spyOn(client, "update");
            lease.session.setBody("Revised comment");
            lease.session.patchFrontmatter({ modified_at: "2026-12-02T09:52:47.383Z" });
            const result = await lease.session.flush();
            const current = await client.get(f.record.id, { include: { body: true } });
            expect(update).toHaveBeenCalledOnce();
            if (afterSave === "unchanged") {
                expect(result.ok).toBe(true);
                expect(current.body).toBe("Revised comment");
                expect(lease.session.getSnapshot()).toMatchObject({
                    state: "saved", dirty: false, remote: null, checkpoint: { needsReview: false },
                });
            } else {
                expect(result.ok).toBe(false);
                expect(lease.session.getSnapshot()).toMatchObject({
                    state: "conflict", body: "Revised comment", remote: { revision: current.revision },
                    checkpoint: { needsReview: true },
                });
            }
            lease.release();
        },
    );

    it.each(["unchanged", "with a field", "peer field", "peer body"] as const)(
        "carries on with text typed while its save was confirmed without inline records (%s)",
        async (variant) => {
            const f = fixture();
            const client = await f.open();
            const lease = await client.records.open(f.record.id, { checkpoint: f.checkpoint, autosave: false });
            const lookup = client.awaitReceipt.bind(client);
            vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
                const { records: _records, ...status } = await lookup(...args);
                expect(status.state).toBe("confirmed");
                if (variant === "peer field") f.replica.editElsewhere(f.record.id, { frontmatter: { status: "theirs" } });
                if (variant === "peer body") f.replica.editElsewhere(f.record.id, { body: "Peer text" });
                lease.session.setBody("Later typing");
                return status;
            });
            lease.session.setBody("First edit");
            if (variant === "with a field") lease.session.patchFrontmatter({ title: "Mine" });
            const first = await lease.session.flush();
            if (variant === "peer body") {
                expect(first.ok).toBe(false);
                expect(lease.session.getSnapshot()).toMatchObject({
                    state: "conflict", body: "Later typing", remote: { body: "Peer text" }, checkpoint: { needsReview: true },
                });
            } else {
                expect(first.ok).toBe(true);
                expect(lease.session.getSnapshot()).toMatchObject({
                    state: "saved", dirty: false, body: "Later typing", remote: null, checkpoint: { needsReview: false, stored: false },
                });
                expect(await client.get(f.record.id, { include: { body: true } })).toMatchObject({
                    body: "Later typing",
                    frontmatter: { title: variant === "with a field" ? "Mine" : "Title", ...(variant === "peer field" ? { status: "theirs" } : {}) },
                });
            }
            lease.release();
        },
    );

    it("keeps the original base while pending and the later typing across acknowledgement", async () => {
        const f = fixture();
        const client = await f.open();
        const a = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        const original = a.session.getSnapshot().record.revision;
        const receipt = vi.spyOn(client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        a.session.setBody("First edit");
        expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        a.session.setBody("Typed later");
        await a.session.keepDraft();
        const held = a.session.getSnapshot();
        expect(held).toMatchObject({ body: "Typed later", checkpoint: { baseRevision: original, baseBody: "Original" } });
        const mutation = held.recovery!.mutationId;
        a.release();
        client.close();
        receipt.mockRestore();
        const other = await f.open();
        const update = vi.spyOn(other, "update");
        const b = await other.records.open(f.record.id, { checkpoint: f.checkpoint });
        await vi.waitFor(() => expect(b.session.getSnapshot()).toMatchObject({ recovery: null, checkpoint: { needsReview: true } }));
        expect(b.session.getSnapshot().body).toBe("Typed later");
        expect(b.session.getSnapshot().lastReceipt?.mutation).toBe(mutation);
        expect(update).not.toHaveBeenCalled();
    });

    it.each(["matches", "matches later edits", "changed body", "changed field", "wrong record"] as const)(
        "recovers a stored capture from its confirmed receipt (%s)", async variant => {
            const f = fixture();
            f.replica.setOnline(false);
            const first = await f.open();
            vi.spyOn(first, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
            const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
            a.session.setBody("Offline note");
            a.session.patchFrontmatter({ title: undefined, tags: ["saved"] });
            expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
            const mutation = a.session.getSnapshot().recovery!.mutationId;
            const draftBody = variant === "matches later edits" ? "Typed later" : "Offline note";
            if (variant === "matches later edits") {
                a.session.setBody(draftBody);
                await a.session.keepDraft();
            }
            a.release();
            first.close();

            const second = await f.open();
            const update = vi.spyOn(second, "update");
            const lookup = second.awaitReceipt.bind(second);
            const other = f.replica.seed({ path: "other.md", body: "Other" });
            vi.spyOn(second, "awaitReceipt").mockImplementation(async (...args) => {
                const { records, ...receipt } = await lookup(...args);
                return variant === "wrong record" ? { ...receipt, records: [{ ...records![0]!, id: other.id }] } : receipt;
            });
            const b = await second.records.open(f.record.id, { checkpoint: f.checkpoint });
            f.replica.confirmAll();
            if (variant === "matches later edits")
                f.replica.editElsewhere(f.record.id, { body: draftBody, frontmatter: { tags: ["saved"] } });
            if (variant === "changed body") f.replica.editElsewhere(f.record.id, { body: "Peer text" });
            if (variant === "changed field") f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Peer title", tags: ["saved"] } });
            const result = await b.session.flush();
            if (variant === "wrong record") {
                expect(result).toMatchObject({ ok: false, problem: { reason: "receipt_record_witness_required" } });
                expect(b.session.getSnapshot().recovery?.mutationId).toBe(mutation);
            } else {
                expect(b.session.getSnapshot()).toMatchObject({ recovery: null, lastReceipt: { mutation, state: "confirmed" } });
                const current = await second.get(f.record.id, { include: { body: true } });
                expect(current.body).toBe(variant === "changed body" ? "Peer text" : draftBody);
                const clean = variant === "matches" || variant === "matches later edits";
                expect(result.ok).toBe(clean);
                const expected = { state: clean ? "saved" : "conflict", body: draftBody,
                    remote: clean ? null : { revision: current.revision }, checkpoint: { needsReview: !clean, stored: !clean } };
                expect(b.session.getSnapshot()).toMatchObject(expected);
                b.release();
                second.close();
                const c = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
                expect(c.session.getSnapshot()).toMatchObject({ ...expected, recovery: null });
                if (!clean) await c.session.reviewDraft("theirs");
            }
            expect(update).not.toHaveBeenCalled();
        },
    );

    /** A save kept on the device, the note closed with it outstanding. */
    async function closedWithPendingSave(f: ReturnType<typeof fixture>, later?: (session: RecordSession) => void) {
        f.replica.setOnline(false);
        const client = await f.open();
        vi.spyOn(client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        const a = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("First");
        expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        later?.(a.session);
        await a.session.keepDraft();
        a.release();
        client.close();
        f.replica.confirmAll();
        f.replica.setOnline(true);
    }

    it("keeps a field staged after the save for review, though the record shows the same plain value", async () => {
        const f = fixture();
        const value = "9007199254740993";
        await closedWithPendingSave(f, session => session.patchFrontmatter({ rating: value }));
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Title", rating: BigInt(value) } });
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        await b.session.flush();
        expect(f.replica.allRecords.find(record => record.id === f.record.id)!.frontmatter.get("rating")).toBe(BigInt(value));
        expect(b.session.getSnapshot()).toMatchObject({ recovery: null, checkpoint: { stored: true, needsReview: true } });
    });

    it("keeps an undo made after a save when the read after its confirmation fails", async () => {
        const f = fixture();
        await closedWithPendingSave(f, session => session.setBody("Original"));
        const client = await f.open();
        const lookup = client.awaitReceipt.bind(client);
        vi.spyOn(client, "awaitReceipt").mockImplementation(async (...args) => {
            const receipt = await lookup(...args);
            vi.spyOn(client, "get").mockRejectedValueOnce(new Error("readback interrupted"));
            return receipt;
        });
        const b = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        await b.session.flush();
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original", recovery: null, checkpoint: { needsReview: true, baseBody: "First" } });
        await b.session.keepDraft();
        b.release();
        client.close();
        const again = await f.open();
        const c = await again.records.open(f.record.id, { checkpoint: f.checkpoint });
        await c.session.reviewDraft("mine");
        expect(await c.session.flush()).toMatchObject({ ok: true });
        expect((await again.get(f.record.id, { include: { body: true } })).body).toBe("Original");
    });

    it.each([undefined, "", "not a mutation"])("rejects a stored capture that names no usable mutation (%j), and keeps the entry", async mutationId => {
        const f = fixture();
        const client = await f.open();
        const key = JSON.stringify([f.checkpoint.scope, client.hello.grant.account ?? null, client.collection, f.record.id]);
        const capture = { body: "Edit", patch: [], ref: { recordId: f.record.id, baseRevision: null, mutationId } };
        const value = JSON.stringify({ version: 1, base: { body: "Original", frontmatter: {}, revision: null }, body: "Edit", patch: [], capture });
        await browserDraftStore.replace(key, null, { revision: "kept", value });
        await expect(client.records.open(f.record.id, { checkpoint: f.checkpoint })).rejects.toThrow("The stored record draft cannot be read");
        expect(await browserDraftStore.read(key)).toEqual({ revision: "kept", value });
    });

    it("keeps an undo made after a save that settles into a review while the note is open", async () => {
        const f = fixture();
        f.replica.setOnline(false);
        const first = await f.open();
        const pending = vi.spyOn(first, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("First");
        expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        a.session.setBody("Original");
        await a.session.keepDraft();
        pending.mockRestore();
        f.replica.confirmAll();
        f.replica.setOnline(true);
        f.replica.editElsewhere(f.record.id, { body: "Peer text" });
        await a.session.flush();
        expect(a.session.getSnapshot()).toMatchObject({ body: "Original", recovery: null,
            remote: { body: "Peer text" }, checkpoint: { needsReview: true, baseBody: "First" } });
        await a.session.keepDraft();
        a.release();
        first.close();

        const second = await f.open();
        const b = await second.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original", remote: { body: "Peer text" } });
        await b.session.reviewDraft("mine");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect((await second.get(f.record.id, { include: { body: true } })).body).toBe("Original");
    });

    it("removes a settled draft on the next flush when its removal failed", async () => {
        const f = fixture();
        await closedWithPendingSave(f);
        let fail = true;
        const store: RecordCheckpointStore = {
            read: browserDraftStore.read,
            async replace(key, generation, next) {
                if (next === null && fail) throw new Error("storage unavailable");
                return browserDraftStore.replace(key, generation, next);
            },
        };
        const client = await f.open();
        const key = JSON.stringify([f.checkpoint.scope, client.hello.grant.account ?? null, client.collection, f.record.id]);
        const b = await client.records.open(f.record.id, { checkpoint: { ...f.checkpoint, store } });
        expect(await b.session.flush()).toMatchObject({ ok: false });
        expect(b.session.getSnapshot()).toMatchObject({ recovery: null, checkpoint: { needsReview: false, stored: false, problem: { message: "storage unavailable" } } });
        expect(await browserDraftStore.read(key)).not.toBeNull();
        fail = false;
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect(b.session.getSnapshot().checkpoint).toMatchObject({ stored: false, problem: null });
        expect(await browserDraftStore.read(key)).toBeNull();
    });

    it("takes a choice made as soon as the snapshot shows a settled save for review", async () => {
        const f = fixture();
        await closedWithPendingSave(f, session => session.setBody("Typed later"));
        const client = await f.open();
        const b = await client.records.open(f.record.id, { checkpoint: f.checkpoint });
        let choice: Promise<void> | undefined;
        b.session.subscribe(() => {
            const { recovery, remote, checkpoint } = b.session.getSnapshot();
            if (!choice && !recovery && remote && checkpoint?.needsReview) choice = b.session.reviewDraft("mine");
        });
        await b.session.flush();
        await choice!;
        expect(b.session.getSnapshot()).toMatchObject({ body: "Typed later", state: "unsaved", checkpoint: { needsReview: false } });
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect((await client.get(f.record.id, { include: { body: true } })).body).toBe("Typed later");
    });

    it("keeps an undo made after a save that was confirmed once the note was closed", async () => {
        const f = fixture();
        f.replica.setOnline(false);
        const first = await f.open();
        vi.spyOn(first, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("First");
        expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        a.session.setBody("Original");
        await a.session.keepDraft();
        a.release();
        first.close();
        f.replica.confirmAll();
        f.replica.setOnline(true);

        const second = await f.open();
        const b = await second.records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(await b.session.flush()).toMatchObject({ ok: false });
        expect(b.session.getSnapshot()).toMatchObject({ recovery: null, body: "Original",
            remote: { body: "First" }, checkpoint: { needsReview: true, baseBody: "First" } });
        await b.session.reviewDraft("mine");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect(b.session.getSnapshot().body).toBe("Original");
        expect((await second.get(f.record.id, { include: { body: true } })).body).toBe("Original");
    });

    it("reads the peer copy when a recovered pending save is rejected during refresh", async () => {
        const f = fixture();
        f.replica.setOnline(false);
        const first = await f.open();
        vi.spyOn(first, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        const a = await first.records.open(f.record.id, { checkpoint: f.checkpoint });
        a.session.setBody("Offline note");
        expect(await a.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        const mutation = a.session.getSnapshot().recovery!.mutationId;
        a.release();
        first.close();

        const second = await f.open();
        let settle!: () => void;
        const settling = new Promise<void>(resolve => { settle = resolve; });
        const lookup = second.awaitReceipt.bind(second);
        const receipt = vi.spyOn(second, "awaitReceipt").mockImplementation(async (...args) => {
            await settling;
            return lookup(...args);
        });
        const b = await second.records.open(f.record.id, { checkpoint: f.checkpoint });
        await vi.waitFor(() => expect(receipt).toHaveBeenCalled());
        f.replica.reject(mutation, { code: "conflict", reason: "revision", recovery: "refresh", message: "Newer note" });
        f.replica.editElsewhere(f.record.id, { body: "Peer note" });
        await new Promise(resolve => setTimeout(resolve, 10));
        settle();
        await vi.waitFor(() => expect(b.session.getSnapshot()).toMatchObject({
            recovery: null, body: "Offline note", remote: { body: "Peer note" },
            checkpoint: { needsReview: true, baseBody: "Original" },
        }));
        await b.session.reviewDraft("theirs");
        expect(b.session.getSnapshot().body).toBe("Peer note");
    });

    it("flushes field edits on page hide before the idle timer and removes the listener on release", async () => {
        const win = new EventTarget();
        vi.stubGlobal("window", win);
        vi.stubGlobal("document", new EventTarget());
        try {
            const f = fixture();
            const a = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
            a.session.patchFrontmatter({ title: "Leaving" });
            win.dispatchEvent(new Event("pagehide"));
            await vi.waitFor(() => expect(a.session.getSnapshot().checkpoint?.stored).toBe(true));
            a.release();
            const b = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
            expect(b.session.getSnapshot()).toMatchObject({ checkpoint: { needsReview: true }, frontmatter: { title: "Leaving" } });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("does not queue an older draft when the page hides during an explicit discard", async () => {
        const win = new EventTarget();
        vi.stubGlobal("window", win);
        vi.stubGlobal("document", new EventTarget());
        try {
            const f = fixture();
            const store: RecordCheckpointStore = {
                read: key => browserDraftStore.read(key),
                replace(key, expected, next) {
                    // The transaction has started, but the session still projects the reviewed draft.
                    if (!next) win.dispatchEvent(new Event("pagehide"));
                    return browserDraftStore.replace(key, expected, next);
                },
            };
            const checkpoint = { ...f.checkpoint, store };
            const a = await (await f.open()).records.open(f.record.id, {
                checkpoint: { ...checkpoint, importDraft: { body: "Discard this", baseBody: "Original" } },
            });
            const replace = vi.spyOn(store, "replace");
            await a.session.reviewDraft("theirs");
            // Wait for earlier page-hide work, including any stale write behind the discard.
            await a.session.keepDraft();
            expect(replace.mock.calls.map(([, , entry]) => entry)).toEqual([null]);
            const b = await (await f.open()).records.open(f.record.id, { checkpoint });
            expect(b.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: { needsReview: false } });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("scopes draft storage and imports old text behind the same review", async () => {
        const f = fixture();
        const a = await (await f.open()).records.open(f.record.id, { checkpoint: { ...f.checkpoint,
            importDraft: { body: "Older reader draft", baseBody: null } } });
        expect(a.session.getSnapshot()).toMatchObject({ checkpoint: { needsReview: true, baseBody: null, baseRevision: null } });
        const b = await (await f.open()).records.open(f.record.id, { checkpoint: { scope: "other app" } });
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: { needsReview: false } });
        a.release();
        const c = await (await f.open()).records.open(f.record.id, { checkpoint: f.checkpoint });
        expect(c.session.getSnapshot().body).toBe("Older reader draft");
    });

    it("imports a draft that removes a field, and one that sets it to null", async () => {
        for (const [value, saved] of [[undefined, { extra: 1 }], [null, { title: null, extra: 1 }]] as const) {
            const f = fixture();
            f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Title", extra: 1 } });
            const client = await f.open();
            const a = await client.records.open(f.record.id, { checkpoint: { ...f.checkpoint,
                importDraft: { body: "Original", baseBody: "Original", fields: { title: value } } } });
            expect(a.session.getSnapshot()).toMatchObject({ checkpoint: { needsReview: true } });
            await a.session.reviewDraft("mine");
            expect(await a.session.flush()).toMatchObject({ ok: true });
            expect((await client.get(f.record.id)).frontmatter).toEqual(saved);
            a.release();
        }
    });

    it("opens every lease without draft storage when the initial read fails", async () => {
        const f = fixture();
        const client = await f.open();
        const store = {
            read: vi.fn(browserDraftStore.read).mockRejectedValueOnce(new DOMException("Storage blocked", "SecurityError")),
            replace: vi.fn(browserDraftStore.replace),
        };
        const checkpoint = { ...f.checkpoint, store, importDraft: { body: "Old app draft", baseBody: null } };
        const options = { checkpoint, autosave: { idleMs: 5 } };
        const a = await client.records.open(f.record.id, options);
        const b = await client.records.open(f.record.id, options);
        const unavailable = { stored: false, needsReview: false, problem: { message: "Storage blocked" } };
        expect(b.session.getSnapshot()).toMatchObject({ body: "Original", checkpoint: unavailable });
        a.session.setBody("New edit");
        await b.session.keepDraft();
        expect(b.session.getSnapshot()).toMatchObject({ body: "New edit", checkpoint: unavailable });
        await vi.waitFor(() => expect(a.session.getSnapshot().state).toBe("saved"));
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect((await client.get(f.record.id, { include: { body: true } })).body).toBe("New edit");
        expect(a.session.getSnapshot().checkpoint).toMatchObject(unavailable);
        a.release();
        b.release();
        expect(store.read).toHaveBeenCalledOnce();
        expect(store.replace).not.toHaveBeenCalled();
        const c = await client.records.open(f.record.id, { checkpoint });
        expect(c.session.getSnapshot()).toMatchObject({ body: "Old app draft", checkpoint: { stored: true, needsReview: true, problem: null } });
    });

    it("opens the draft database again after an open that threw", async () => {
        // A module of its own: the database is opened once and kept.
        vi.resetModules();
        const { browserDraftStore: store } = await import("../src/records/checkpoint.js");
        const open = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => { throw new DOMException("Storage blocked", "SecurityError"); });
        await expect(store.read("a key")).rejects.toThrow("Storage blocked");
        expect(await store.read("a key")).toBeNull();
        expect(open).toHaveBeenCalledTimes(2);
    });

    it("rejects open and preserves an unreadable stored draft", async () => {
        const f = fixture();
        const store = { read: async () => ({ revision: "bad", value: "{}" }), replace: vi.fn() };
        const client = await f.open();
        await expect(client.records.open(f.record.id, { checkpoint: { ...f.checkpoint, store } }))
            .rejects.toThrow("The stored record draft cannot be read");
        expect(store.replace).not.toHaveBeenCalled();
    });

    it("keeps text editable in memory and refuses dispatch when local storage fails", async () => {
        const f = fixture();
        const client = await f.open();
        const update = vi.spyOn(client, "update");
        const store: RecordCheckpointStore = {
            read: async () => null, replace: async () => { throw Error("storage full"); },
        };
        const a = await client.records.open(f.record.id, { checkpoint: { ...f.checkpoint, store } });
        a.session.setBody("Keep me");
        expect(await a.session.flush()).toMatchObject({ ok: false });
        expect(a.session.getSnapshot()).toMatchObject({ body: "Keep me", dirty: true, recovery: null,
            checkpoint: { problem: { message: "storage full" } } });
        expect(update).not.toHaveBeenCalled();
    });
});
