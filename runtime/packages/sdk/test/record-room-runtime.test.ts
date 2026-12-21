// Record sessions in a live room on the real runtime (`runtime.wasm`, built by
// `cargo xtask wasm`): two SDK sessions of one local-only replica, which relays
// room frames between its sessions. record-room.test.ts covers what the real
// replica cannot be made to do on demand (an unreachable log, skipped entries).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MdbaseClient, RecordLease } from "../src/index.js";
import { liveRooms, roomText } from "../src/room/index.js";
import { uuid } from "../src/codec.js";
import { WasmRuntime } from "../src/runtime/wasm.js";
import { connect, inProcessConnector } from "../src/thin-client.js";
import { revisionOf, uuidv7 } from "../src/values.js";

const wasm = readFileSync(process.env.MDBN_RUNTIME_WASM ?? join(import.meta.dirname, "../../../target/wasm/runtime.wasm"));
const BODY = "First line\nMiddle line\nLast line\n";
const clients: MdbaseClient[] = [];
const leases = new Set<RecordLease>();
let runtime: WasmRuntime | undefined;

afterEach(() => {
    for (const lease of leases) lease.release();
    leases.clear();
    for (const client of clients.splice(0)) client.close();
    runtime?.dispose();
    runtime = undefined;
    vi.restoreAllMocks();
});

async function fixture(frontmatter: Record<string, string> = { status: "draft" }) {
    const rt = runtime = await WasmRuntime.instantiate(wasm);
    rt.open({
        collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only",
        signSecretKey: crypto.getRandomValues(new Uint8Array(32)),
        kemSecretKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const client = async () => {
        const c = await connect({ app: { name: "room-test", version: "1" }, connector: inProcessConnector(rt), reconnect: false });
        clients.push(c);
        expect(c.hello.features).toContain("room-v1");
        return c;
    };
    const a = await client();
    const b = await client();
    const write = await a.create({ path: "notes/shared.md", frontmatter, body: BODY });
    await write.confirmed;
    const id = write.recordId;
    const open = async (c: MdbaseClient) => {
        const lease = await c.records.open(id, { room: liveRooms, autosave: false });
        leases.add(lease);
        return lease;
    };
    const join = async (c: MdbaseClient) => {
        const lease = await open(c);
        await vi.waitFor(() => expect(lease.session.getSnapshot().room?.status).toBe("live"));
        return lease;
    };
    const stored = () => a.get(id, { include: { body: true } });
    return { a, b, id, client, open, join, stored };
}

const text = (lease: RecordLease) => roomText(lease.session.getSnapshot())!;
const saved = (lease: RecordLease, body: string) =>
    vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({ state: "saved", dirty: false, body }));

describe("record rooms on the Wasm runtime", () => {
    async function missingField(required = "dateCreated") {
        const f = await fixture({ type: "task", status: "open", title: "Task" });
        await (await f.a.resources.put("_types/task.md", [
            "---", "kind: mdbase.type", "name: task", "schema:", "  dialect: json-schema-2020-12",
            "  value:", "    type: object", `    required: [title, status, ${required}]`,
            "lifecycle:", "  on_update:", "    set:", "      dateModified: {now: true}", "---", "",
        ].join("\n"))).confirmed;
        return f;
    }

    it("keeps the draft when there are other validation errors", async () => {
        const f = await missingField("dateCreated, owner");
        const a = await f.join(f.a);
        text(a).insert(BODY.length, "Draft\n");
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "invalid_record" } });
        expect((await f.stored()).body).toBe(BODY);
        expect(a.session.getSnapshot()).toMatchObject({ dirty: true, body: BODY + "Draft\n" });
    });

    it("refuses the body retry if an external edit follows validation (#2639)", async () => {
        const f = await missingField();
        const a = await f.join(f.a);
        const edit = "Newer disk text\n";
        const update = f.a.update.bind(f.a);
        vi.spyOn(f.a, "update").mockImplementationOnce(async (target, changes, options) => {
            const current = await f.b.get(f.id, { include: { document: true } });
            await (await f.b.replaceDocument(current, current.document! + edit,
                { source: "external", ifRevision: current.revision })).confirmed;
            return update(target, changes, options);
        });
        text(a).insert(BODY.length, "Draft\n");
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect((await f.stored()).body).toBe(BODY + edit);
        expect(a.session.getSnapshot()).toMatchObject({ dirty: true, body: BODY + "Draft\n" });
    });

    it("saves room text when a new type requires a field missing from the original note (#2639)", async () => {
        const f = await missingField();
        const a = await f.join(f.a);
        text(a).insert(BODY.length, "Added\n");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, BODY + "Added\n");
        const after = await f.stored();
        expect(after.body).toBe(BODY + "Added\n");
        expect(after.frontmatter.dateCreated).toBeUndefined();
        expect(after.frontmatter.dateModified).toBeDefined();
        expect(f.a.ledger.getSnapshot().rejected).toHaveLength(0);
        a.session.patchFrontmatter({ title: "Changed" });
        expect(await a.session.flush()).toMatchObject({ ok: false, problem: { code: "invalid_record" } });
        expect((await f.stored()).frontmatter.title).toBe("Task");
    });

    it("opens the confirmed body for both sessions and refuses setBody", async () => {
        const f = await fixture();
        for (const lease of [await f.join(f.a), await f.join(f.b)]) {
            expect(lease.session.getSnapshot().room?.status).toBe("live");
            expect(text(lease).toString()).toBe(BODY);
            expect(() => lease.session.setBody("Replacement")).toThrowError(expect.objectContaining({ reason: "record_room" }));
        }
    });

    it("relays typing before the checkpoint and saves it once for both sessions", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        const b = await f.join(f.b);
        const body = `Hello ${BODY}`;
        text(a).insert(0, "Hello ");
        await vi.waitFor(() => expect(text(b).toString()).toBe(body));
        expect((await f.stored()).body).toBe(BODY);
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, body);
        await saved(b, body);
        expect((await f.stored()).body).toBe(body);
    });

    it("converges after both sessions type and flush at once", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        const b = await f.join(f.b);
        text(a).insert(0, "Opening. ");
        text(b).insert(text(b).length, "Closing.\n");
        const body = `Opening. ${BODY}Closing.\n`;
        const results = await Promise.all([a.session.flush(), b.session.flush()]);
        expect(results).toMatchObject([{ ok: true }, { ok: true }]);
        await saved(a, body);
        await saved(b, body);
        expect(text(a).toString()).toBe(body);
        expect(text(b).toString()).toBe(body);
        expect((await f.stored()).body).toBe(body);
    });

    it("saves a frontmatter patch while the other session edits the room", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        const b = await f.join(f.b);
        a.session.patchFrontmatter({ status: "final" });
        text(b).insert(0, "Edited. ");
        const body = `Edited. ${BODY}`;
        expect(await b.session.flush()).toMatchObject({ ok: true });
        expect(await a.session.flush()).toMatchObject({ ok: true });
        for (const lease of [a, b]) {
            await vi.waitFor(() => expect(lease.session.getSnapshot()).toMatchObject({
                state: "saved", body, frontmatter: { status: "final" }, room: { status: "live" },
            }));
        }
        expect(await f.stored()).toMatchObject({ body, frontmatter: { status: "final" } });
    });

    it("takes an ordinary body write into both rooms and keeps unsaved typing", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        const b = await f.join(f.b);
        const outside = await f.client();
        const external = `${BODY}Outside.\n`;
        const body = `Mine. ${external}`;
        text(a).insert(0, "Mine. ");
        await (await outside.update(f.id, { body: external })).confirmed;
        for (const lease of [a, b]) {
            await vi.waitFor(() => expect(text(lease).toString()).toBe(body));
        }
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, body);
        await saved(b, body);
        expect((await f.stored()).body).toBe(body);
    });

    it("saves through the room when a lease is released with unsaved typing", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        const submit = vi.spyOn(f.a, "submit");
        text(a).insert(0, "Mine. ");
        a.release();
        leases.delete(a);
        await vi.waitFor(async () => expect((await f.stored()).body).toBe(`Mine. ${BODY}`));
        expect(submit).toHaveBeenCalledTimes(1);
        const [ops, options] = submit.mock.calls[0]!;
        expect(ops).toMatchObject([{ kind: "update", id: f.id, ifRevision: expect.any(String) }]);
        expect(options?.room).toBeInstanceOf(Uint8Array);
        const again = await f.join(f.a);
        expect(await again.session.flush()).toMatchObject({ ok: true });
        await saved(again, `Mine. ${BODY}`);
        expect(submit).toHaveBeenCalledTimes(1);
    });

    it("merges a body written against an older version of the record, as handed-back text is", async () => {
        const f = await fixture();
        // Core uses the unchanged middle line to separate the two merge hunks.
        const external = BODY.replace("Last", "Other");
        await (await f.b.update(await f.stored(), { body: external })).confirmed;
        await (await f.a.update(f.id, { body: `Mine. ${BODY}`, bodyBase: revisionOf(BODY), bodyBaseText: BODY })).confirmed;
        expect((await f.stored()).body).toBe(`Mine. ${external}`);
        // Both changed the same line: refused, for the person to settle.
        const write = await f.a.update(f.id, { body: BODY.replace("First", "Opening"), bodyBase: revisionOf(BODY), bodyBaseText: BODY });
        await expect(write.confirmed).rejects.toMatchObject({ code: "conflict", reason: "body" });
    });

    it("answers as the session's flight and join handling expects", async () => {
        const f = await fixture();
        // A checkpoint whose answer was lost is settled by its receipt.
        await expect(f.a.receipt(uuidv7())).rejects.toMatchObject({ code: "not_found" });
        // A join whose answer was lost is followed by a leave, member or not.
        await f.a.call("room_leave", new Map([[0, uuid.enc(f.id)]])).catch(() => {});
        const a = await f.join(f.a);
        // A rename leaves the revision a checkpoint names alone.
        const before = (await f.stored()).revision;
        await (await f.b.rename(await f.stored(), "notes/moved.md")).confirmed;
        await vi.waitFor(() => expect(a.session.getSnapshot().record.path).toBe("notes/moved.md"));
        expect((await f.stored()).revision).toBe(before);
        text(a).insert(0, "After the move. ");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(a, `After the move. ${BODY}`);
    });

    it("knows its own save from a peer's by the entry, so a release after both writes nothing more", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        const b = await f.join(f.b);
        const submit = vi.spyOn(f.a, "submit");
        text(a).insert(0, "Mine. ");
        expect(await a.session.flush()).toMatchObject({ ok: true });
        await saved(b, `Mine. ${BODY}`);
        text(b).insert(text(b).length, "Theirs.\n");
        expect(await b.session.flush()).toMatchObject({ ok: true });
        const body = `Mine. ${BODY}Theirs.\n`;
        await saved(a, body);
        a.release();
        const again = await f.join(f.a);
        expect(await again.session.flush()).toMatchObject({ ok: true, record: { body } });
        expect(submit).toHaveBeenCalledTimes(1);
    });

    it("puts two lines appended without a terminator on lines of their own", async () => {
        const f = await fixture();
        await (await f.b.update(await f.stored(), { body: `${BODY}Peer` })).confirmed;
        await (await f.a.update(f.id, { body: `${BODY}Mine`, bodyBase: revisionOf(BODY), bodyBaseText: BODY })).confirmed;
        expect((await f.stored()).body).toBe(`${BODY}Peer\nMine`);
    });

    it("ends the room and marks the session deleted when the record is deleted", async () => {
        const f = await fixture();
        const a = await f.join(f.a);
        await (await f.b.delete(f.id)).confirmed;
        await vi.waitFor(() => expect(a.session.getSnapshot()).toMatchObject({ state: "deleted", room: null }));
    });
});
