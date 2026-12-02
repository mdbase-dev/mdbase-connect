// Real SDK over MemoryReplica: protocol/lease grammar, not native/LAB qualification.
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MdbaseError, mdbaseError, type MdbaseClient, type RecordLease } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
const clients: MdbaseClient[] = [];
afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    vi.restoreAllMocks();
});
async function fixture(pending = false, role: "owner" | "viewer" = "owner") {
    const replica = new MemoryReplica({ confirmDelayMs: pending ? null : 0, role });
    const record = replica.seed({
        path: "notes/writing.md",
        body: "Original body\n",
        frontmatter: { title: "Original" },
    });
    const client = await connect({
        connector: replica.connector(),
        app: { name: "writer-test", version: "test" },
        reconnect: false,
    });
    clients.push(client);
    return { client, replica, record };
}
async function untilCaptured(lease: RecordLease): Promise<string> {
    await vi.waitFor(() =>
        expect(lease.session.getSnapshot().recovery).not.toBeNull(),
    );
    return lease.session.getSnapshot().recovery!.mutationId;
}
describe("shared native record leases", () => {
    it("carries requireLive into the captured save and rejects a conflicting lease policy", async () => {
        const { client, record } = await fixture();
        const update = vi.spyOn(client, "update");
        const lease = await client.records.open(record.id, { requireLive: true });
        await expect(client.records.open(record.id)).rejects.toMatchObject({reason: "record_lease_policy"});
        lease.session.setBody("Keep my edit");
        expect(await lease.session.flush()).toMatchObject({ok: true});
        expect(update.mock.calls[0]?.[1]).toMatchObject({requireLive: true, body: "Keep my edit"});
        lease.release();
    });
    it("opens a full native document and saves body/fields using original UUID/revision and real confirmation", async () => {
        const f = await fixture(),
            update = vi.spyOn(f.client, "update");
        const lease = await f.client.records.open(f.record.id, {
            autosave: false,
        });
        const base = lease.session.getSnapshot();
        expect(base.state).toBe("saved");
        expect(base.record.document).toContain("Original body");
        lease.session.setBody("Edited\n");
        lease.session.patchFrontmatter({ title: "Changed" });
        expect(await lease.session.flush()).toMatchObject({
            ok: true,
            record: { id: f.record.id, state: { state: "confirmed" } },
        });
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith(
            expect.objectContaining({
                id: f.record.id,
                revision: base.record.revision,
                document: base.record.document,
            }),
            expect.objectContaining({
                ifRevision: base.record.revision,
                body: "Edited\n",
                patch: new Map([["title", "Changed"]]),
            }),
            expect.objectContaining({
                mutationId: expect.any(String),
                conflictMode: "reject",
                signal: expect.any(AbortSignal),
            }),
        );
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved",
            body: "Edited\n",
            dirty: false,
            recovery: null,
            lastReceipt: {
                state: "confirmed",
                mutation: update.mock.calls[0]![2]!.mutationId,
            },
        });
        lease.release();
    });
    it("shares one session across UUID/path leases, release is local and idempotent", async () => {
        const f = await fixture(),
            a = await f.client.records.open({ path: f.record.path }),
            b = await f.client.records.open(f.record.id);
        a.session.setBody("shared draft");
        expect(b.session.getSnapshot().body).toBe("shared draft");
        a.release();
        a.release();
        expect(() => a.session.setBody("bad")).toThrow();
        expect(await b.session.flush()).toMatchObject({ ok: true });
        b.release();
        expect(f.client.link).not.toBe("closed");
    });
    it("keeps a still-pending write on the device, settles it from the ledger and never resubmits", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id),
            update = vi.spyOn(f.client, "update");
        const receipt = vi
            .spyOn(f.client, "awaitReceipt")
            .mockImplementation(async (mutation) => ({
                mutation,
                state: "pending",
            }));
        lease.session.setBody("Pending\n");
        expect(await lease.session.flush()).toMatchObject({
            ok: true,
            saved: "on_device",
        });
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved_on_device",
            recovery: null,
            dirty: false,
        });
        const mutation = update.mock.calls[0]![2]!.mutationId!;
        expect(f.client.ledger.getSnapshot().pending).toEqual([
            expect.objectContaining({ mutationId: mutation, records: [f.record.id] }),
        ]);
        expect(f.client.ledger.stateOf(f.record.id)).not.toBe("saved");
        receipt.mockRestore();
        f.replica.confirmAll();
        await vi.waitFor(() =>
            expect(lease.session.getSnapshot().state).toBe("saved"),
        );
        await vi.waitFor(() =>
            expect(f.client.ledger.getSnapshot()).toMatchObject({ pending: [], saveState: "saved" }),
        );
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it.each([false, true])("keeps both bodies after a late rejection (reopen %s)", async (reopen) => {
        const f = await fixture(true);
        let lease = await f.client.records.open(f.record.id);
        vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        lease.session.setBody("Offline body");
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        const { receipt } = (await f.client.pendingWrites())[0]!;
        if (reopen) {
            lease.release();
            const client = await f.replica.client();
            clients.push(client);
            lease = await client.records.open(f.record.id);
            expect(lease.session.getSnapshot().body).toBe("Offline body");
        }
        f.replica.reject(receipt.mutation);
        f.replica.editElsewhere(f.record.id, { body: "Other device" });
        await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
            state: "conflict", body: "Offline body", remote: { body: "Other device" },
        }));
        expect(await lease.session.flush()).toMatchObject({ ok: false });
        expect(lease.session.getSnapshot().body).toBe("Offline body");
        lease.session.resolve({ keep: "mine" });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "unsaved", body: "Offline body" });
        lease.release();
    });
    it("keeps the original mutation while its pending receipt and body readback disagree", async () => {
        const f = await fixture(true);
        const lease = await f.client.records.open(f.record.id);
        const update = vi.spyOn(f.client, "update");
        const receipt = vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
            f.replica.reject(mutation);
            f.replica.editElsewhere(f.record.id, { body: "Other device" });
            return { mutation, state: "pending" };
        });
        lease.session.setBody("Offline body");
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { reason: "unqualified_readback" } });
        expect(lease.session.getSnapshot()).toMatchObject({ body: "Offline body", recovery: { mutationId: expect.any(String) } });
        receipt.mockRestore();
        expect(await lease.session.flush()).toMatchObject({ ok: false });
        expect(lease.session.getSnapshot()).toMatchObject({ body: "Offline body", recovery: null });
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("keeps writing a draft of the body when someone changes a field", async () => {
        const f = await fixture();
        const lease = await f.client.records.open(f.record.id, { autosave: false });
        const session = lease.session;
        session.setBody("Mine\n");
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Original", status: "theirs" } });
        await vi.waitFor(() => expect(session.getSnapshot().record.frontmatter).toMatchObject({ status: "theirs" }));
        expect(session.getSnapshot()).toMatchObject({ state: "unsaved", body: "Mine\n", remote: null });
        expect(await session.flush()).toMatchObject({ ok: true });
        const saved = await f.client.get(f.record.id, { include: { body: true } });
        expect(saved.body).toBe("Mine\n");
        expect(saved.frontmatter).toEqual({ title: "Original", status: "theirs" });
        lease.release();
    });
    it("asks when someone changes the part of the record a draft changes", async () => {
        const f = await fixture();
        const lease = await f.client.records.open(f.record.id, { autosave: false });
        const session = lease.session;
        session.patchFrontmatter({ title: "Mine" });
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Theirs" } });
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ state: "conflict", remote: { frontmatter: { title: "Theirs" } } }));
        session.resolve({ keep: "theirs" });
        // A draft of a field is made against the record as it was: it asks
        // about another field, and about the body.
        session.patchFrontmatter({ title: "Mine" });
        f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Theirs", status: "theirs" } });
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ state: "conflict", remote: { frontmatter: { status: "theirs" } } }));
        session.resolve({ keep: "theirs" });
        session.patchFrontmatter({ title: "Mine" });
        f.replica.editElsewhere(f.record.id, { body: "Their text\n" });
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ state: "conflict", remote: { body: "Their text\n" }, frontmatter: { title: "Mine" } }));
        session.resolve({ keep: "theirs" });
        session.setBody("Mine\n");
        f.replica.editElsewhere(f.record.id, { body: "Theirs\n" });
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ state: "conflict", body: "Mine\n", remote: { body: "Theirs\n" } }));
        lease.release();
    });
    it.each(["response", "receipt"])("writes again, once, when another part of the record changes as the write is made (%s)", async at => {
        const f = await fixture(at === "receipt");
        const lease = await f.client.records.open(f.record.id, { autosave: false });
        const update = vi.spyOn(f.client, "update");
        const elsewhere = () => f.replica.editElsewhere(f.record.id, { frontmatter: { title: "Original", status: "theirs" } });
        if (at === "response") {
            // The record moves between the session's read and its write.
            const read = vi.spyOn(f.client, "get");
            read.mockImplementationOnce(async (...args) => {
                const current = await f.client.get(...args);
                elsewhere();
                return current;
            });
        } else {
            vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
                f.replica.reject(mutation);
                elsewhere();
                return f.client.receipt(mutation);
            });
            vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
                f.replica.confirmAll();
                return f.client.receipt(mutation);
            });
        }
        lease.session.setBody("Mine\n");
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(2);
        const saved = await f.client.get(f.record.id, { include: { body: true } });
        expect(saved.body).toBe("Mine\n");
        expect(saved.frontmatter).toEqual({ title: "Original", status: "theirs" });
        // A change to the body itself is still asked about.
        lease.session.setBody("Mine again\n");
        if (at === "response") {
            vi.spyOn(f.client, "get").mockImplementationOnce(async (...args) => {
                const current = await f.client.get(...args);
                f.replica.editElsewhere(f.record.id, { body: "Theirs\n" });
                return current;
            });
        } else {
            vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
                f.replica.reject(mutation);
                f.replica.editElsewhere(f.record.id, { body: "Theirs\n" });
                return f.client.receipt(mutation);
            });
        }
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "conflict", body: "Mine again\n", remote: { body: "Theirs\n" } });
        expect(update).toHaveBeenCalledTimes(3);
        lease.release();
    });
    it.each([false, true])("restores refused fields and unsets without reverting peer edits (reopen %s)", async reopen => {
        const f = await fixture(true);
        let client = f.client;
        let lease = await client.records.open(f.record.id);
        vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        lease.session.patchFrontmatter({ category: "local", title: undefined });
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        const { mutationId } = f.client.ledger.getSnapshot().pending[0]!;
        if (reopen) {
            lease.release();
            client = await f.replica.client();
            clients.push(client);
            lease = await client.records.open(f.record.id);
        }
        // An edit made after local acceptance must survive rejection too.
        lease.session.patchFrontmatter({ category: "later typing" });
        f.replica.reject(mutationId);
        await vi.waitFor(() => expect(lease.session.getSnapshot().state).toBe("conflict"));
        f.replica.editElsewhere(f.record.id, { body: "peer body", frontmatter: { extra: "peer field" } });
        await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
            state: "conflict", remote: { body: "peer body", frontmatter: { title: "Original", extra: "peer field" } },
        }));
        lease.session.resolve({ keep: "mine" });
        expect(lease.session.getSnapshot().body).toBe("peer body");
        expect(lease.session.getSnapshot().frontmatter).toEqual({ category: "later typing", extra: "peer field" });
        vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async mutation => {
            f.replica.confirmAll();
            return client.receipt(mutation);
        });
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        const saved = await client.get(f.record.id, { include: { body: true } });
        expect(saved.body).toBe("peer body");
        expect(saved.frontmatter).toEqual({ category: "later typing", extra: "peer field" });
        lease.release();
    });
    it.each(["set", "unset"])("retains a divergent pending field %s and subsequent typing", async mode => {
        const f = await fixture(true), lease = await f.client.records.open(f.record.id);
        const update = vi.spyOn(f.client, "update");
        vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
            lease.session.patchFrontmatter({ later: "typed during save" });
            f.replica.reject(mutation);
            return { mutation, state: "pending" };
        });
        lease.session.patchFrontmatter({ title: mode === "set" ? "local" : undefined });
        const expected = mode === "set" ? { title: "local", later: "typed during save" } : { later: "typed during save" };
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { reason: "unqualified_readback" } });
        expect(lease.session.getSnapshot().frontmatter).toEqual(expected);
        const mutation = update.mock.calls[0]![2]!.mutationId;
        expect(lease.session.getSnapshot().recovery?.mutationId).toBe(mutation);
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(lease.session.getSnapshot().lastReceipt).toMatchObject({ mutation, state: "rejected" });
        expect(lease.session.getSnapshot().frontmatter).toEqual(expected);
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("accepts another offline edit and adopts a peer edit following genuine confirmation", async () => {
        const f = await fixture(true), lease = await f.client.records.open(f.record.id);
        const update = vi.spyOn(f.client, "update");
        vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        lease.session.patchFrontmatter({ title: "Offline title" });
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        lease.session.setBody("Offline body");
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        f.replica.confirmAll();
        f.replica.editElsewhere(f.record.id, { body: "Later peer body", frontmatter: { title: "Later peer title" } });
        await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved", body: "Later peer body", frontmatter: { title: "Later peer title" }, remote: null,
        }));
        expect(update).toHaveBeenCalledTimes(2);
        lease.release();
    });
    it("adopts a confirmed record that already contains the newer draft after rollback", async () => {
        const f = await fixture(true), lease = await f.client.records.open(f.record.id);
        const update = vi.spyOn(f.client, "update");
        vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        lease.session.setBody("First");
        lease.session.patchFrontmatter({ title: undefined });
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        const { mutationId } = f.client.ledger.getSnapshot().pending[0]!;
        lease.session.setBody("Second");
        lease.session.patchFrontmatter({ title: "Second" });
        f.replica.reject(mutationId);
        f.replica.editElsewhere(f.record.id, { body: "Second", frontmatter: { title: "Second" } });
        await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved", dirty: false, body: "Second", frontmatter: { title: "Second" }, remote: null,
            lastReceipt: { mutation: mutationId, state: "rejected" },
        }));
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("holds later typing for review when a peer edits the body between confirmation and readback", async () => {
        const f = await fixture(true), lease = await f.client.records.open(f.record.id);
        const update = vi.spyOn(f.client, "update");
        vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
            lease.session.setBody("Later typing");
            f.replica.confirmAll();
            f.replica.editElsewhere(f.record.id, { body: "Peer after confirmation" });
            return f.client.receipt(mutation);
        });
        lease.session.setBody("First draft");
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "conflict", body: "Later typing", remote: { body: "Peer after confirmation" },
            recovery: null, lastReceipt: { state: "confirmed" },
        });
        expect(await lease.session.flush()).toMatchObject({ ok: false });
        expect(update).toHaveBeenCalledTimes(1);
        expect((await f.client.get(f.record.id, { include: { body: true } })).body).toBe("Peer after confirmation");
        lease.session.resolve({ keep: "mine" });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "unsaved", body: "Later typing" });
        lease.release();
    });
    it("keeps matching readbacks editable on device until the exact receipt confirms", async () => {
        const f = await fixture(true), lease = await f.client.records.open(f.record.id);
        const get = f.client.get.bind(f.client);
        vi.spyOn(f.client, "get").mockImplementation(async (...args) => {
            const row = await get(...args);
            return { ...row, state: { ...row.state, state: "confirmed" } };
        });
        vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        lease.session.setBody("Local");
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        lease.session.patchFrontmatter({ title: undefined });
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        expect(lease.session.getSnapshot().lastReceipt?.state).toBe("pending");
        expect(lease.session.getSnapshot().frontmatter).toEqual({});
        f.replica.confirmAll();
        await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved", lastReceipt: { state: "confirmed" },
        }));
        lease.release();
    });
    it.each([false, true])("discards a refresh spanning an offline write (stale failure %s)", async fail => {
        const f = await fixture(true);
        const original = f.client.get.bind(f.client);
        let finish!: () => void;
        const blocked = new Promise<void>(resolve => { finish = resolve; });
        let replayed!: () => void;
        const replay = new Promise<void>(resolve => { replayed = resolve; });
        const get = vi.spyOn(f.client, "get").mockImplementationOnce(original)
            .mockImplementationOnce(async (...args) => {
                const earlier = await original(...args);
                await blocked;
                if (fail) throw mdbaseError("not_found", "stale refresh");
                return earlier;
            });
        const lease = await f.client.records.open(f.record.id);
        const states: string[] = [];
        lease.session.subscribe(() => states.push(lease.session.getSnapshot().state));
        vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        lease.session.setBody("Offline body");
        expect(await lease.session.flush()).toMatchObject({ ok: true, saved: "on_device" });
        get.mockImplementationOnce(async (...args) => {
            replayed();
            return original(...args);
        });
        finish();
        await replay;
        expect(states).not.toContain("conflict");
        expect(states).not.toContain("deleted");
        expect(lease.session.getSnapshot()).toMatchObject({ state: "saved_on_device", body: "Offline body" });
        lease.release();
    });
    it("an offline autosave whose receipt wait runs out is saved on device, then saved once online", async () => {
        const f = await fixture(false),
            update = vi.spyOn(f.client, "update");
        const lease = await f.client.records.open(f.record.id, {
            autosave: { idleMs: 50 },
        });
        f.replica.setOnline(false);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
            lease.session.setBody("Offline edit\n");
            await vi.advanceTimersByTimeAsync(32_000);
            expect(lease.session.getSnapshot()).toMatchObject({
                state: "saved_on_device",
                problem: null,
                recovery: null,
                dirty: false,
            });
            f.replica.setOnline(true);
            await vi.advanceTimersByTimeAsync(100);
        } finally {
            vi.useRealTimers();
        }
        await vi.waitFor(() =>
            expect(lease.session.getSnapshot()).toMatchObject({
                state: "saved",
                body: "Offline edit\n",
                recovery: null,
            }),
        );
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("retains the exact MID after post-capture internal failure and does not resubmit", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id),
            original = f.client.update.bind(f.client);
        let mid = "";
        const update = vi
            .spyOn(f.client, "update")
            .mockImplementation(async (target, input, options) => {
                const write = await original(target, input, options);
                mid = write.mutationId;
                throw new MdbaseError({
                    code: "internal",
                    recovery: "contact_support",
                    message: "postcapture reply error",
                });
            });
        lease.session.setBody("Captured\n");
        expect(await lease.session.flush()).toMatchObject({
            ok: false,
            problem: { code: "internal" },
        });
        expect(lease.session.getSnapshot().recovery?.mutationId).toBe(mid);
        expect((await f.client.pendingWrites())[0]!.receipt.mutation).toBe(mid);
        f.replica.confirmAll();
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it.each(["receipt", "response"])("resolves a concurrent CAS conflict after capture (%s), including release/reopen", async (answer) => {
        const f = await fixture();
        let lease = await f.client.records.open(f.record.id);
        const original = f.client.update.bind(f.client);
        const update = vi.spyOn(f.client, "update").mockImplementationOnce(async (...args) => {
            expect(lease.session.getSnapshot().recovery).not.toBeNull();
            f.replica.editElsewhere(f.record.id, { body: "Theirs\n" });
            // MemoryReplica's CAS planner returns a rejected receipt, as does
            // the native planner. Also exercise a submit-level refusal.
            if (answer === "response")
                f.replica.failNextWrite(mdbaseError("conflict", "revision changed", "revision").toProblem());
            return original(...args);
        });
        lease.session.setBody("Mine\n");
        lease.session.patchFrontmatter({ title: "Mine" });
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "conflict", body: "Mine\n", frontmatter: { title: "Mine" },
            dirty: true, recovery: null, remote: { body: "Theirs\n" },
        });
        lease.release();
        lease = await f.client.records.open(f.record.id);
        expect(lease.session.getSnapshot()).toMatchObject({ state: "conflict", recovery: null, dirty: true });
        lease.session.resolve({ keep: "mine" });
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "saved", body: "Mine\n", frontmatter: { title: "Mine" }, dirty: false });
        expect(update).toHaveBeenCalledTimes(2);
        lease.release();
    });
    it.each(["invalid_record", "forbidden"] as const)("keeps a refused %s draft editable across release/reopen and permits a deliberate save", async (code) => {
        const f = await fixture();
        let lease = await f.client.records.open(f.record.id);
        const update = vi.spyOn(f.client, "update"),
            receipt = vi.spyOn(f.client, "awaitReceipt");
        lease.session.setBody("Unsent\n");
        lease.session.patchFrontmatter({ title: "Invalid" });
        // The kit has no schema-validation planner; inject the native refusal
        // at the submit boundary, without fabricating a session/client error.
        f.replica.failNextWrite(mdbaseError(code, "write refused").toProblem());
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code } });
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "error", body: "Unsent\n", frontmatter: { title: "Invalid" }, dirty: true, recovery: null,
        });
        expect(receipt).not.toHaveBeenCalled();
        expect((await f.client.get(f.record.id, { include: { body: true } })).body).toBe("Original body\n");
        lease.release();
        lease = await f.client.records.open(f.record.id);
        expect(lease.session.getSnapshot()).toMatchObject({ body: "Unsent\n", frontmatter: { title: "Invalid" }, dirty: true, recovery: null });
        lease.session.patchFrontmatter({ title: "Fixed" });
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "saved", body: "Unsent\n", frontmatter: { title: "Fixed" }, dirty: false, recovery: null });
        expect(update).toHaveBeenCalledTimes(2);
        expect(update.mock.calls[1]![2]!.mutationId).not.toBe(update.mock.calls[0]![2]!.mutationId);
        lease.release();
    });
    it("classifies a submit-level not_found as deleted without losing the draft", async () => {
        const f = await fixture(), lease = await f.client.records.open(f.record.id);
        lease.session.setBody("Unsent\n");
        f.replica.failNextWrite(mdbaseError("not_found", "record deleted").toProblem());
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "not_found" } });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "deleted", dirty: true, body: "Unsent\n", recovery: null });
        lease.release();
    });
    it("clears capture on the client's local view-only refusal", async () => {
        const f = await fixture(false, "viewer"), lease = await f.client.records.open(f.record.id);
        lease.session.setBody("Unsent\n");
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "forbidden", reason: "read_only" } });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "error", dirty: true, body: "Unsent\n", recovery: null });
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "forbidden", reason: "read_only" } });
        lease.release();
    });
    it.each(["outcome_unknown", "unavailable", "cancelled", "internal"] as const)("retains a captured mutation after an ambiguous %s response and settles it after reopen", async (code) => {
        const f = await fixture(true);
        let lease = await f.client.records.open(f.record.id);
        const original = f.client.update.bind(f.client);
        const update = vi.spyOn(f.client, "update").mockImplementationOnce(async (...args) => {
            const write = await original(...args);
            // A later submit of the same MID gets an uncertain response even
            // though the first request really captured it.
            f.replica.failNextWrite(mdbaseError(code, "capture uncertain").toProblem());
            await original(...args);
            return write;
        });
        lease.session.setBody("Captured\n");
        expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code } });
        const mid = lease.session.getSnapshot().recovery!.mutationId;
        expect(lease.session.getSnapshot()).toMatchObject({ state: "recovery", dirty: true });
        lease.release();
        lease = await f.client.records.open(f.record.id);
        expect(lease.session.getSnapshot().recovery!.mutationId).toBe(mid);
        f.replica.confirmAll();
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        expect(lease.session.getSnapshot()).toMatchObject({ state: "saved", body: "Captured\n", recovery: null, dirty: false });
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("re-settles a write left in recovery once its confirmation arrives, without another flush", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id, { autosave: false }),
            original = f.client.update.bind(f.client);
        const update = vi
            .spyOn(f.client, "update")
            .mockImplementation(async (target, input, options) => {
                await original(target, input, options);
                throw new MdbaseError({
                    code: "unavailable",
                    recovery: "retry",
                    message: "reply lost",
                });
            });
        lease.session.setBody("Captured\n");
        expect(await lease.session.flush()).toMatchObject({ ok: false });
        expect(lease.session.getSnapshot().state).toBe("recovery");
        f.replica.confirmAll();
        await vi.waitFor(() =>
            expect(lease.session.getSnapshot()).toMatchObject({
                state: "saved",
                body: "Captured\n",
                recovery: null,
                problem: null,
            }),
        );
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("preserves later body/frontmatter reversions while an earlier intent is pending", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id),
            update = vi.spyOn(f.client, "update");
        lease.session.setBody("First\n");
        lease.session.patchFrontmatter({ title: "First" });
        const flush = lease.session.flush();
        await untilCaptured(lease);
        await vi.waitFor(async () =>
            expect((await f.client.pendingWrites()).length).toBe(1),
        );
        lease.session.setBody("Original body\n");
        lease.session.patchFrontmatter({ title: "Original" });
        f.replica.confirmAll();
        await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
        f.replica.confirmAll();
        expect(await flush).toMatchObject({ ok: true });
        expect(lease.session.getSnapshot()).toMatchObject({
            body: "Original body\n",
            dirty: false,
        });
        expect(lease.session.getSnapshot().frontmatter.title).toBe(
            "Original",
        );
        lease.release();
    });
    it("refuses metadata-only/mismatched source before open or submit", async () => {
        const f = await fixture(),
            row = await f.client.get(f.record.id, { include: { body: true } }),
            get = vi.spyOn(f.client, "get").mockResolvedValue(row),
            update = vi.spyOn(f.client, "update");
        await expect(f.client.records.open(f.record.id)).rejects.toMatchObject({
            code: "invalid_request",
        });
        get.mockResolvedValue({ ...row, document: "not the original source" });
        await expect(f.client.records.open(f.record.id)).rejects.toMatchObject({
            code: "invalid_request",
        });
        expect(update).not.toHaveBeenCalled();
    });
    it("refuses native protection and pending current records without minting an update", async () => {
        const f = await fixture(),
            row = await f.client.get(f.record.id, {
                include: { body: true, document: true },
            });
        vi.spyOn(f.client, "get").mockResolvedValue({
            ...row,
            state: { ...row.state, unresolved: 1 },
        });
        const lease = await f.client.records.open(f.record.id),
            update = vi.spyOn(f.client, "update");
        lease.session.setBody("mine");
        expect(await lease.session.flush()).toMatchObject({
            ok: false,
            problem: { code: "conflict" },
        });
        expect(update).not.toHaveBeenCalled();
        expect(() => lease.session.resolve({ keep: "mine" })).toThrow();
        lease.release();
    });
    it("does not publish an applied receipt followed by another genuine pending current readback", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id),
            original = f.client.awaitReceipt.bind(f.client);
        const receipt = vi
            .spyOn(f.client, "awaitReceipt")
            .mockImplementation(async (mid, o) => {
                f.replica.confirmAll();
                const r = await original(mid, o);
                const seen = await f.client.get(f.record.id, {
                    include: { body: true, document: true },
                });
                await f.client.update(seen, {
                    body: "other pending\n",
                    ifRevision: seen.revision,
                });
                return r;
            });
        lease.session.setBody("first\n");
        expect(await lease.session.flush()).toMatchObject({
            ok: false,
            problem: { reason: "unqualified_readback" },
        });
        expect(lease.session.getSnapshot().recovery).not.toBeNull();
        receipt.mockRestore();
        f.replica.confirmAll();
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        lease.release();
    });
    it("requires explicit current-source conflict resolution, never a blind fresh revision", async () => {
        const f = await fixture(),
            lease = await f.client.records.open(f.record.id);
        lease.session.setBody("mine");
        const current = await f.client.get(f.record.id, {
                include: { body: true, document: true },
            }),
            w = await f.client.update(current, { body: "theirs" });
        await w.confirmed;
        expect(await lease.session.flush()).toMatchObject({
            ok: false,
            problem: { code: "conflict" },
        });
        expect(lease.session.getSnapshot().body).toBe("mine");
        lease.session.resolve({ keep: "mine" });
        expect(await lease.session.flush()).toMatchObject({ ok: true });
        expect(lease.session.getSnapshot().body).toBe("mine");
        lease.release();
    });
    it("cancels one lease without cancelling a peer's draft or closing the client", async () => {
        const f = await fixture(),
            controller = new AbortController(),
            a = await f.client.records.open(f.record.id, {
                signal: controller.signal,
            }),
            b = await f.client.records.open(f.record.id);
        a.session.setBody("peer draft");
        controller.abort();
        expect(() => a.session.setBody("bad")).toThrow();
        expect(b.session.getSnapshot().body).toBe("peer draft");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        b.release();
    });
    it("keeps getSnapshot stable and public native maps isolated from the actual base", async () => {
        const f = await fixture(),
            lease = await f.client.records.open(f.record.id),
            snap = lease.session.getSnapshot();
        expect(lease.session.getSnapshot()).toBe(snap);
        snap.record.frontmatter.title = "tampered";
        snap.frontmatter.title = "tampered";
        lease.session.setBody("changed");
        expect(lease.session.getSnapshot().frontmatter.title).toBe(
            "Original",
        );
        lease.release();
    });
    it("opens an earlier session's pending write as saved on device and edits on top of it", async () => {
        const f = await fixture(true),
            seen = await f.client.get(f.record.id, {
                include: { body: true, document: true },
            });
        const other = await f.client.update(seen, {
            body: "other session",
            ifRevision: seen.revision,
        });
        const next = await connect({
            connector: f.replica.connector(),
            app: { name: "writer-test", version: "test" },
            reconnect: false,
        });
        clients.push(next);
        const lease = await next.records.open(f.record.id, { autosave: false });
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved_on_device",
            body: "other session",
            recovery: null,
        });
        await vi.waitFor(() =>
            expect(next.ledger.getSnapshot().pending.map((e) => e.mutationId)).toEqual([other.mutationId]),
        );
        const layered = lease.session.getSnapshot().record.revision;
        const update = vi.spyOn(next, "update");
        lease.session.setBody("on top\n");
        const flushing = lease.session.flush();
        await vi.waitFor(() => expect(lease.session.getSnapshot().recovery?.write).toBeTruthy());
        f.replica.confirmAll();
        expect(await flushing).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(1);
        expect(update.mock.calls[0]![1]).toMatchObject({ ifRevision: layered, body: "on top\n" });
        lease.release();
    });
    it("refuses a genuine receipt for another record supplied through a recovery hint", async () => {
        const f = await fixture(),
            other = f.replica.seed({ path: "notes/other.md", body: "other" });
        const seen = await f.client.get(other.id, {
                include: { body: true, document: true },
            }),
            write = await f.client.update(seen, {
                body: "other updated",
                ifRevision: seen.revision,
            });
        await write.confirmed;
        const update = vi.spyOn(f.client, "update"),
            lease = await f.client.records.open(f.record.id, {
                recovery: {
                    mutationId: write.mutationId,
                    recordId: f.record.id,
                    baseRevision: seen.revision,
                },
            });
        expect(await lease.session.flush()).toMatchObject({
            ok: false,
            problem: { reason: "receipt_record_witness_required" },
        });
        expect(lease.session.getSnapshot().recovery?.mutationId).toBe(
            write.mutationId,
        );
        expect(update).not.toHaveBeenCalled();
        lease.release();
    });
    it("autosaves only when explicitly configured and stops delivery on release", async () => {
        const f = await fixture(),
            update = vi.spyOn(f.client, "update"),
            lease = await f.client.records.open(f.record.id, {
                autosave: { idleMs: 5 },
            });
        lease.session.setBody("autosaved");
        await vi.waitFor(() =>
            expect(lease.session.getSnapshot()).toMatchObject({
                state: "saved",
                body: "autosaved",
                dirty: false,
            }),
        );
        expect(update).toHaveBeenCalledTimes(1);
        lease.session.setBody("retained unsent");
        lease.release();
        await new Promise((r) => setTimeout(r, 20));
        expect(update).toHaveBeenCalledTimes(1);
    });
    it("a cancelled second flush waiter cannot cancel the original capture", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id);
        lease.session.setBody("one");
        const first = lease.session.flush();
        await untilCaptured(lease);
        const controller = new AbortController(),
            second = lease.session.flush({ signal: controller.signal });
        controller.abort();
        await expect(second).rejects.toMatchObject({ code: "cancelled" });
        f.replica.confirmAll();
        expect(await first).toMatchObject({ ok: true });
        lease.release();
    });
    it.each([NaN])(
        "validates a peer timeout %s without touching the original drive",
        async (duration) => {
            const f = await fixture(true),
                a = await f.client.records.open(f.record.id),
                b = await f.client.records.open(f.record.id),
                update = vi.spyOn(f.client, "update");
            a.session.setBody("original pending draft");
            const first = a.session.flush({ timeoutMs: 1000 }),
                mid = await untilCaptured(a);
            expect(() => b.session.flush({ timeoutMs: duration })).toThrow(
                expect.objectContaining({
                    code: "invalid_request",
                    reason: "invalid_timeout",
                }),
            );
            expect(a.session.getSnapshot().recovery?.mutationId).toBe(mid);
            expect(a.session.getSnapshot().body).toBe("original pending draft");
            await vi.waitFor(async () =>
                expect((await f.client.pendingWrites()).length).toBe(1),
            );
            f.replica.confirmAll();
            expect(await first).toMatchObject({ ok: true });
            expect(update).toHaveBeenCalledTimes(1);
            a.release();
            b.release();
        },
    );
    // Regression: two separate leases, original 1000ms versus peer 10ms.
    it("bounds a peer lease flush wait without cancelling its original owner", async () => {
        const f = await fixture(true),
            a = await f.client.records.open(f.record.id),
            b = await f.client.records.open(f.record.id),
            owner = new AbortController(),
            update = vi.spyOn(f.client, "update");
        a.session.setBody("original pending draft");
        const first = a.session.flush({
                timeoutMs: 1000,
                signal: owner.signal,
            }),
            mid = await untilCaptured(a);
        await vi.waitFor(async () =>
            expect((await f.client.pendingWrites()).length).toBe(1),
        );
        const second = b.session.flush({ timeoutMs: 10 });
        const outcome = await Promise.race([
            second.then(
                () => "settled",
                () => "settled",
            ),
            new Promise<string>((r) =>
                setTimeout(() => r("still waiting"), 100),
            ),
        ]);
        const originalStillOwned = a.session.getSnapshot().recovery?.mutationId;
        // Unlike a timeout on the waiter, explicit owner cancellation may stop its own drive.
        owner.abort();
        expect(await first).toMatchObject({ ok: false });
        a.release();
        b.release();
        expect(originalStillOwned).toBe(mid);
        expect(update).toHaveBeenCalledTimes(1);
        expect(outcome).toBe("settled");
    });
    it("refuses a mismatching receipt without changing or replacing the original MID", async () => {
        const f = await fixture(true),
            lease = await f.client.records.open(f.record.id),
            update = vi.spyOn(f.client, "update");
        vi.spyOn(f.client, "awaitReceipt").mockResolvedValue({
            mutation: crypto.randomUUID(),
            state: "confirmed",
        });
        lease.session.setBody("mine");
        expect(await lease.session.flush()).toMatchObject({
            ok: false,
            problem: { reason: "mutation_identity_mismatch" },
        });
        expect(lease.session.getSnapshot().recovery).not.toBeNull();
        expect(update).toHaveBeenCalledTimes(1);
        lease.release();
    });
    it("isolates late read replies after aborted open and captures UUID selection before queueing", async () => {
        const f = await fixture(),
            controller = new AbortController(),
            row = await f.client.get(f.record.id, {
                include: { body: true, document: true },
            });
        vi.spyOn(f.client, "get").mockImplementation(async () => {
            controller.abort();
            return row;
        });
        await expect(
            f.client.records.open(f.record.id, { signal: controller.signal }),
        ).rejects.toHaveProperty("name", "AbortError");
    });
    it("bounds retained session count without discarding the first draft", async () => {
        const f = await fixture(),
            first = await f.client.records.open(f.record.id);
        first.session.setBody("keep me");
        first.release();
        for (let i = 1; i < 64; i++) {
            const row = f.replica.seed({
                path: `notes/retained-${i}.md`,
                body: "original",
            });
            const lease = await f.client.records.open(row.id);
            lease.session.setBody("retained");
            lease.release();
        }
        const extra = f.replica.seed({
            path: "notes/overflow.md",
            body: "original",
        });
        await expect(f.client.records.open(extra.id)).rejects.toMatchObject({
            reason: "record_session_budget",
        });
        const again = await f.client.records.open(f.record.id);
        expect(again.session.getSnapshot().body).toBe("keep me");
        again.release();
    });
    it.each([1, 8])("saves and reviews competing sources at %i × 1,048,576 code units", async (mib) => {
        const { client, replica } = await fixture();
        // MemoryReplica writes this exact header. Use one-byte source at the
        // synced limit, and multibyte text at the local session's code-unit limit.
        const header = '---\ntitle: "Test"\n---\n';
        const common = (mib === 1 ? "\n" : "é").repeat(mib * 1024 * 1024 - header.length - 1);
        const row = replica.seed({ path: "notes/boundary.md", frontmatter: { title: "Test" }, body: common + "a" });
        const lease = await client.records.open(row.id, { checkpoint: { scope: crypto.randomUUID() } });
        const session = lease.session;
        expect(session.getSnapshot().record.document?.length).toBe(mib * 1024 * 1024);
        session.setBody(common + "b");
        expect((await session.flush()).ok).toBe(true);
        expect((await client.get(row.id, { include: { body: true } })).body === common + "b").toBe(true);
        session.setBody(common + "c");
        replica.editElsewhere(row.id, { body: common + "d" });
        expect(await session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        const conflict = session.getSnapshot();
        expect(conflict.body === common + "c").toBe(true);
        expect(conflict.remote?.body === common + "d").toBe(true);
        session.resolve({ keep: "mine" });
        expect((await session.flush()).ok).toBe(true);
        expect((await client.get(row.id, { include: { body: true } })).body === common + "c").toBe(true);
        lease.release();
    }, 60_000);
    it("refuses a new reservation at 96 MiB and preserves every released draft", async () => {
        const { client, replica } = await fixture();
        const common = "x".repeat(8 * 1024 * 1024 - 1);
        const rows = Array.from({ length: 3 }, (_, i) =>
            replica.seed({ path: `notes/large-${i}.md`, body: common + "a" }));
        for (const row of rows.slice(0, 2)) {
            const lease = await client.records.open(row.id);
            lease.session.setBody(common + "b");
            lease.release();
        }
        const last = await client.records.open(rows[2]!.id);
        last.session.setBody("small draft");
        // Three pairs of distinct 16 MiB strings, plus the record metadata.
        expect(() => last.session.setBody(common + "b")).toThrowError(expect.objectContaining({ reason: "record_session_budget" }));
        last.release();
        const extra = replica.seed({ path: "notes/extra.md", body: common + "c" });
        await expect(client.records.open(extra.id)).rejects.toMatchObject({ reason: "record_session_budget" });
        for (const row of rows) {
            const lease = await client.records.open(row.id);
            expect(lease.session.getSnapshot().body === (row === rows[2] ? "small draft" : common + "b")).toBe(true);
            lease.session.setBody(row.body);
            lease.release();
        }
        (await client.records.open(extra.id)).release();
    }, 60_000);
    it("keeps a peer above 96 MiB and admits growing edits and new records again after release", async () => {
        const {client, replica} = await fixture();
        const body = "x".repeat(8 * 1024 * 1024);
        const rows = Array.from({length: 5}, (_, i) => replica.seed({path: `notes/peer-budget-${i}.md`, body}));
        const extra = replica.seed({path: "notes/extra.md", body: "extra"});
        const leases = await Promise.all(rows.map(row => client.records.open(row.id)));
        const small = replica.seed({path: "notes/small.md", body: "base"});
        const smallLease = await client.records.open(small.id);
        const session = leases[0]!.session;
        try {
            smallLease.session.setBody("mine");
            replica.editElsewhere(small.id, {body: "theirs"});
            expect(await smallLease.session.flush()).toMatchObject({ok: false, problem: {code: "conflict"}});
            session.setBody("original draft");
            replica.editElsewhere(rows[0]!.id, {body: "y".repeat(body.length)});
            expect(await session.flush()).toMatchObject({ok: false, problem: {code: "conflict"}});
            const conflict = session.getSnapshot();
            expect(conflict.state).toBe("conflict");
            expect(conflict.remote?.body === "y".repeat(body.length)).toBe(true);
            const refusal = {reason: "record_session_budget"};
            await expect(client.records.open(extra.id)).rejects.toMatchObject(refusal);
            const beforeEdits = session.getSnapshot();
            expect(beforeEdits.body).toBe("original draft");
            expect(() => session.setBody("a longer draft than before")).toThrowError(expect.objectContaining(refusal));
            expect(() => session.patchFrontmatter({newField: "new value"})).toThrowError(expect.objectContaining(refusal));
            expect(() => session.resolve({body: body + "!"})).toThrowError(expect.objectContaining(refusal));
            expect(session.getSnapshot()).toBe(beforeEdits);
            const beforeMerge = smallLease.session.getSnapshot();
            expect(() => smallLease.session.resolve({body: "m".repeat(1024)})).toThrowError(expect.objectContaining(refusal));
            expect(smallLease.session.getSnapshot()).toBe(beforeMerge);
            smallLease.session.resolve({keep: "theirs"});
            expect(smallLease.session.getSnapshot().state).toBe("saved");
            session.setBody("shorter");
            expect(session.getSnapshot().body).toBe("shorter");
            leases[1]!.release();
            (await client.records.open(extra.id)).release();
            session.setBody("a longer draft than before");
            session.resolve({keep: "mine"});
            expect((await session.flush()).ok).toBe(true);
            expect(session.getSnapshot().state).toBe("saved");
        } finally {
            smallLease.release();
            for (const lease of leases) lease.release();
        }
    }, 60_000);
    it("validates the import budget and restores a stored draft above it without changing storage", async () => {
        const {client, replica, record} = await fixture();
        const big = "a".repeat(8 * 1024 * 1024);
        const rows = Array.from({length: 5}, (_, i) => replica.seed({path: `notes/retained-${i}.md`, body: big}));
        const leases = await Promise.all(rows.map(row => client.records.open(row.id)));
        const baseBody = "b".repeat(big.length), body = "c".repeat(big.length);
        const entry = {revision: crypto.randomUUID(), value: JSON.stringify({version: 1, base: {body: baseBody, revision: null, frontmatter: {}}, body, patch: [], capture: null})};
        const stored = {read: async () => entry, replace: vi.fn(async () => {})};
        const empty = {read: async () => null, replace: vi.fn(async () => {})};
        const restored = {scope: "restored", store: stored};
        const imported = {scope: "imported", store: empty, importDraft: {baseBody, body}};
        try {
            await expect(client.records.open(record.id, {checkpoint: imported})).rejects.toMatchObject({reason: "record_session_budget"});
            expect(empty.replace).not.toHaveBeenCalled();
            const reopened = await client.records.open(record.id, {checkpoint: restored});
            expect(reopened.session.getSnapshot().body === body).toBe(true);
            expect(reopened.session.getSnapshot().checkpoint?.needsReview).toBe(true);
            expect(stored.replace).not.toHaveBeenCalled();
            expect(() => leases[0]!.session.patchFrontmatter({title: "new"})).toThrowError(expect.objectContaining({reason: "record_session_budget"}));
            leases[1]!.release();
            leases[2]!.release();
            leases[0]!.session.patchFrontmatter({title: "new"});
            reopened.release();
        } finally { for (const lease of leases) lease.release(); }
    }, 60_000);
    it("refuses an oversized imported body before replacing the stored checkpoint", async () => {
        const { client, record } = await fixture();
        const store = { read: async () => null, replace: vi.fn(async () => {}) };
        await expect(client.records.open(record.id, { checkpoint: {
            scope: "large-import", store, importDraft: { baseBody: null, body: "x".repeat(8 * 1024 * 1024 + 1) },
        } })).rejects.toMatchObject({ reason: "record_session_budget" });
        expect(store.replace).not.toHaveBeenCalled();
    });
    it("bounds draft retention without evicting original work", async () => {
        const f = await fixture(),
            lease = await f.client.records.open(f.record.id);
        lease.session.setBody("safe draft");
        expect(() =>
            lease.session.setBody("x".repeat(8 * 1024 * 1024 + 1)),
        ).toThrow();
        expect(lease.session.getSnapshot().body).toBe("safe draft");
        lease.release();
    });
    it("accepts a normalized acknowledgement of its own write without conflicting with newer typing", async () => {
        const f = await fixture(),
            lease = await f.client.records.open(f.record.id, { autosave: false }),
            original = f.client.update.bind(f.client);
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const update = vi
            .spyOn(f.client, "update")
            .mockImplementationOnce(async (target, input, options) => {
                const write = await original(
                    target,
                    { ...input, body: `${input.body ?? ""}\n` },
                    options,
                );
                await held;
                return write;
            });
        lease.session.setBody("First");
        const first = lease.session.flush();
        await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        lease.session.setBody("Second");
        release();
        expect(await first).toMatchObject({ ok: true });
        expect(update).toHaveBeenCalledTimes(2);
        expect(lease.session.getSnapshot()).toMatchObject({
            state: "saved",
            body: "Second",
            remote: null,
            dirty: false,
        });
        expect(
            (await f.client.get(f.record.id, { include: { body: true } })).body,
        ).toBe("Second");
        lease.release();
    });
});

describe("offline record lease schedules", () => {
    it.each([11, 22, 33, 44, 55, 66])("retains local intent through reconnect (seed %i)", async seed => {
        let random = seed;
        const next = (limit: number) => {
            random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
            return (random >>> 16) % limit;
        };
        const f = await fixture();
        const other = f.replica.seed({ path: "notes/other.md", body: "Other base\n" });
        const ids = [f.record.id, other.id];
        let client = f.client;
        let leases = await Promise.all(ids.map(id => client.records.open(id)));
        const snapshot = (note: number) => leases[note]!.session.getSnapshot();
        let writes = vi.spyOn(client, "update");
        const onlineBody = `Acknowledged ${seed}\n`;
        leases[0]!.session.setBody(onlineBody);
        expect(await leases[0]!.session.flush()).toMatchObject({ ok: true });
        expect(snapshot(0)).toMatchObject({ state: "saved", body: onlineBody, dirty: false });

        f.replica.setOnline(false);
        vi.spyOn(client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
        const drafts = [onlineBody, "Other base\n"];
        const titles = ["Original", "Other"];
        const mutations: string[] = [];
        const remaining = [2 + next(4), 2 + next(4)];
        for (let step = 0; remaining.some(count => count > 0); step++) {
            const preferred = next(ids.length);
            const note = remaining[preferred]! > 0 ? preferred : 1 - preferred;
            const session = leases[note]!.session;
            drafts[note] = `Offline ${seed}/${note}/${step}`;
            titles[note] = `Title ${seed}/${note}/${step}`;
            session.setBody(drafts[note]!);
            session.patchFrontmatter({ title: titles[note]! });
            expect(snapshot(note)).toMatchObject({
                state: "unsaved", dirty: true, body: drafts[note], frontmatter: { title: titles[note] },
            });
            expect(snapshot(1 - note).body).toBe(drafts[1 - note]);
            remaining[note]!--;
            if (remaining[note] === 0) {
                expect(await session.flush()).toMatchObject({ ok: true, saved: "on_device" });
                expect(snapshot(note)).toMatchObject({ state: "saved_on_device", body: drafts[note], dirty: false });
                mutations.push(snapshot(note).lastReceipt!.mutation);
            }
        }
        expect(writes).toHaveBeenCalledTimes(3);

        for (const lease of leases) lease.release();
        client.close();
        client = await f.replica.client();
        clients.push(client);
        writes = vi.spyOn(client, "update");
        leases = await Promise.all(ids.map(id => client.records.open(id)));
        for (const note of [0, 1]) {
            expect(snapshot(note)).toMatchObject({
                state: "saved_on_device", body: drafts[note], frontmatter: { title: titles[note] },
            });
        }

        // Fail the first reconciliation read for the live record, then deliver
        // another peer notification after observing the failure.
        const get = client.get.bind(client);
        const transient = vi.fn(() => mdbaseError("unavailable", "reconnect read failed"));
        const read = vi.spyOn(client, "get").mockImplementation(async (target, options) => {
            if (target === ids[0] && !transient.mock.calls.length) throw transient();
            return get(target, options);
        });
        // Deliver the log service outcome as a batch before the observer re-reads.
        for (const mutation of mutations) f.replica.reject(mutation);
        const normalized = seed % 2 === 0;
        const peerBody = normalized ? `${drafts[0]}\n` : `Peer ${seed}\n`;
        f.replica.editElsewhere(ids[0]!, { body: peerBody, frontmatter: { title: "Peer title", peer: true } });
        f.replica.deleteElsewhere(ids[1]!);
        f.replica.setOnline(true);
        await vi.waitFor(() => expect(transient).toHaveBeenCalledOnce());
        expect(snapshot(0).body).toBe(drafts[0]);
        expect(writes).not.toHaveBeenCalled();
        read.mockRestore();
        f.replica.editElsewhere(ids[0]!, {});
        await vi.waitFor(() => {
            expect(snapshot(0)).toMatchObject({
                state: "conflict", dirty: true, body: drafts[0], frontmatter: { title: titles[0], peer: true },
                remote: { body: peerBody, frontmatter: { title: "Peer title", peer: true } },
            });
            expect(snapshot(1)).toMatchObject({ state: "deleted", body: drafts[1], frontmatter: { title: titles[1] } });
        });
        expect(await leases[0]!.session.flush()).toMatchObject({ ok: false });
        expect(writes).not.toHaveBeenCalled();

        const resolution = Math.floor(seed / 11) % 3;
        const merged = `${drafts[0]}\n\n${peerBody}`;
        const session = leases[0]!.session;
        session.resolve(resolution === 0 ? { keep: "theirs" } : resolution === 1 ? { keep: "mine" } : { body: merged });
        const expected = {
            body: resolution === 0 ? peerBody : resolution === 1 ? drafts[0] : merged,
            frontmatter: { title: resolution === 0 ? "Peer title" : titles[0], peer: true },
        };
        expect(snapshot(0)).toMatchObject({ ...expected, remote: null });
        expect(await session.flush()).toMatchObject({ ok: true });
        expect(snapshot(0)).toMatchObject({ ...expected, state: "saved", dirty: false, remote: null });
        expect(await client.get(ids[0]!, { include: { body: true } })).toMatchObject(expected);
        expect(writes).toHaveBeenCalledTimes(resolution === 0 ? 0 : 1);
        expect(await leases[1]!.session.flush()).toMatchObject({ ok: false, problem: { code: "not_found" } });
        expect(snapshot(1)).toMatchObject({ state: "deleted", body: drafts[1], frontmatter: { title: titles[1] } });
        expect(writes).toHaveBeenCalledTimes(resolution === 0 ? 0 : 1);
        for (const lease of leases) lease.release();
    });
});

describe("a record restored under its ID while a draft of it is open", () => {
    it.each(["as it was", "with another body"] as const)("makes the draft a draft again when the record is back %s", async how => {
        const f = await fixture();
        const saved = await f.client.get(f.record.id, { include: { body: true, document: true } });
        const lease = await f.client.records.open(f.record.id);
        lease.session.setBody("My draft\n");
        f.replica.deleteElsewhere(f.record.id);
        await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({ state: "deleted", problem: { code: "not_found" } }));
        expect(await lease.session.flush()).toMatchObject({ ok: false });

        const doc = how === "as it was" ? saved.document! : saved.document!.replace("Original body", "Restored body");
        const restore = await f.client.submit([{ kind: "document", id: f.record.id,
            base: { path: saved.path, doc }, new: { path: saved.path, doc }, ifRevision: saved.revision }]);
        expect((await f.client.awaitReceipt(restore.mutationId)).state).toBe("confirmed");
        if (how === "as it was") {
            await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({ state: "unsaved", body: "My draft\n", problem: null }));
            expect(await lease.session.flush()).toMatchObject({ ok: true });
            expect((await f.client.get(f.record.id, { include: { body: true } })).body).toBe("My draft\n");
        } else {
            await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
                state: "conflict", body: "My draft\n", remote: { body: "Restored body\n" } }));
        }
        lease.release();
    });
});
