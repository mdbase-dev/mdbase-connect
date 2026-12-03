// What a draft follows, on the real runtime (`runtime.wasm`, built by
// `cargo xtask wasm`): the frontmatter is compared as the record has it
// written, which MemoryReplica does not write the way Core does.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import type { MdbaseClient } from "../src/index.js";
import { include } from "../src/records/witness.js";
import { WasmRuntime } from "../src/runtime/wasm.js";
import { connect, inProcessConnector } from "../src/thin-client.js";
import { uuidv7 } from "../src/values.js";

const wasm = readFileSync(process.env.MDBN_RUNTIME_WASM ?? join(import.meta.dirname, "../../../target/wasm/runtime.wasm"));
const clients: MdbaseClient[] = [];
let runtime: WasmRuntime | undefined;

afterEach(() => {
    vi.restoreAllMocks();
    for (const client of clients.splice(0)) client.close();
    runtime?.dispose();
    runtime = undefined;
});

async function fixture(frontmatter: Record<string, string | bigint>) {
    const rt = runtime = await WasmRuntime.instantiate(wasm);
    rt.open({
        collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only",
        signSecretKey: crypto.getRandomValues(new Uint8Array(32)),
        kemSecretKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const client = async () => {
        const c = await connect({ app: { name: "follow-test", version: "1" }, connector: inProcessConnector(rt), reconnect: false });
        clients.push(c);
        return c;
    };
    const a = await client(), b = await client();
    const write = await a.create({ path: "notes/shared.md", frontmatter, body: "Original\n" });
    await write.confirmed;
    return { a, b, id: write.recordId };
}

it("writes a draft of the body after a field changed, and asks about a draft of a field after the body changed", async () => {
    const f = await fixture({ status: "draft", title: "Title" });
    const lease = await f.a.records.open(f.id, { autosave: false });
    lease.session.setBody("Mine\n");
    await (await f.b.update(f.id, { patch: { status: "theirs" } })).confirmed;
    expect(await lease.session.flush()).toMatchObject({ ok: true, record: { body: "Mine\n", frontmatter: { status: "theirs" } } });
    lease.session.patchFrontmatter({ title: "Mine" });
    await (await f.b.update(f.id, { body: "Theirs\n" })).confirmed;
    expect(await lease.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
    expect(await f.b.get(f.id, { include })).toMatchObject({ body: "Theirs\n", frontmatter: { title: "Title" } });
    lease.release();
});

/** A record written as `doc`, on a runtime of its own. */
async function written(doc: string, run: (c: MdbaseClient, id: string) => Promise<void>) {
    const rt = runtime = await WasmRuntime.instantiate(wasm);
    rt.open({
        collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only",
        signSecretKey: crypto.getRandomValues(new Uint8Array(32)),
        kemSecretKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const c = await connect({ app: { name: "follow-test", version: "1" }, connector: inProcessConnector(rt), reconnect: false });
    clients.push(c);
    const w = await c.create({ path: "note.md", document: doc });
    await w.confirmed;
    await run(c, w.recordId);
}

it.each([
    ["unterminated closing line", "---\ntitle: original\n---\n", "---\ntitle: peer\n---", "Mine\n", {title: "peer"}],
    ["draft begins with YAML", "---\ntitle: original\n---\nOriginal\n", "Original\n", "---\ntitle: mine\n---\nMy text\n", {}],
] as const)("never acknowledges a body save that changes the peer's frontmatter (%s)", async (_name, initial, theirs, mine, fields) => {
    await written(initial, async (c, id) => {
        const a = await c.records.open(id);
        a.session.setBody(mine);
        await (await c.replaceDocument(await c.get(id, { include }), theirs)).confirmed;
        const result = await a.session.flush();
        const saved = await c.get(id, { include });
        if (result.ok) {
            expect({body: saved.body, fields: saved.frontmatter}).toEqual({body: mine, fields});
        } else {
            expect(saved.document).toBe(theirs);
            expect(a.session.getSnapshot().body).toBe(mine);
        }
    });
});

it.each([
    ["BOM and CRLF", "\uFEFF---\r\ntitle: Old\r\n---\r\n", "\uFEFF---\r\ntitle: New\r\n---\r\n", "Old\r\n", true],
    ["empty body", "---\ntitle: Old\n---\n", "---\ntitle: New\n---\n", "", true],
    ["body repeats part of the block", "---\ntitle: Old\n---\n", "---\ntitle: New\n---\n", "---\n", true],
    ["a block that was not there", "", "---\ntitle: New\n---\n", "old\n", false],
] as const)("a draft of the body follows a change to the frontmatter block it is written after (%s)", async (_name, before, after, body, follows) => {
    await written(before + body, async (c, id) => {
        const a = await c.records.open(id);
        a.session.setBody("Mine\n");
        await (await c.replaceDocument(await c.get(id, { include }), after + body)).confirmed;
        const result = await a.session.flush();
        const saved = await c.get(id, { include });
        if (follows) {
            expect(result).toMatchObject({ ok: true });
            expect(saved).toMatchObject({ document: `${after}Mine\n`, body: "Mine\n", frontmatter: { title: "New" } });
        } else {
            expect(result).toMatchObject({ ok: false, problem: { code: "conflict" } });
            expect(saved.document).toBe(after + body);
        }
    });
});

it.each([
    ["a body", "---\ntitle: Old\n---\nOriginal\n", false, "---\ntitle: Old\n---\nLater\n"],
    ["a body and a field", "---\ntitle: Old\n---\nOriginal\n", true, "---\ntitle: Mine\n---\nLater\n"],
    ["a body and the record's first field", "Original\n", true, "---\ntitle: Mine\n---\nLater\n"],
] as const)("text typed while a save of %s is confirmed is saved without a review", async (_name, initial, field, document) => {
    await written(initial, async (c, id) => {
        const a = await c.records.open(id, { autosave: false, checkpoint: { scope: crypto.randomUUID() } });
        const lookup = c.awaitReceipt.bind(c);
        // A receipt looked up by its mutation has no inline record.
        vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
            const { records: _records, ...status } = await lookup(...args);
            a.session.setBody("Later\n");
            return status;
        });
        a.session.setBody("First\n");
        if (field) a.session.patchFrontmatter({ title: "Mine" });
        expect(await a.session.flush()).toMatchObject({ ok: true });
        expect(a.session.getSnapshot()).toMatchObject({ state: "saved", body: "Later\n", checkpoint: { needsReview: false } });
        expect((await c.get(id, { include })).document).toBe(document);
        a.release();
    });
});

it.each([
    ["title", true], ["title", false], ["body", true],
] as const)("saves a second %s edit before recordless confirmation (includes status: %s)", async (field, withStatus) => {
    const { a, b, id } = await fixture({ title: "Original" });
    const { session } = await a.records.open(id, { checkpoint: { scope: crypto.randomUUID() } });
    const update = vi.spyOn(a, "update");
    const lookup = a.awaitReceipt.bind(a);
    vi.spyOn(a, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const status = await lookup(...args);
        expect(status.records).toBeUndefined();
        expect(session.getSnapshot().recovery?.receipt).toMatchObject({
            mutation: status.mutation, state: "confirmed", records: [{ id, revision: (await b.get(id)).revision }],
        });
        if (field === "title") session.patchFrontmatter({ title: "Later" });
        else session.setBody("Later body");
        return withStatus ? status : { mutation: status.mutation, state: status.state };
    });
    if (field === "title") session.patchFrontmatter({ title: "First" });
    else session.setBody("First body");
    expect(await session.flush()).toMatchObject({ ok: true });
    expect(update).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot()).toMatchObject({ state: "saved", dirty: false, checkpoint: { needsReview: false } });
    expect(await b.get(id, { include })).toMatchObject(field === "title"
        ? { frontmatter: { title: "Later" }, body: "Original\n" } : { frontmatter: { title: "Original" }, body: "Later body" });
});

it("keeps a later field for review when a peer changed the submitted revision before readback", async () => {
    const { a, b, id } = await fixture({ title: "Original" });
    const { session } = await a.records.open(id, { checkpoint: { scope: crypto.randomUUID() } });
    const lookup = a.awaitReceipt.bind(a);
    vi.spyOn(a, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const status = await lookup(...args);
        session.patchFrontmatter({ title: "Later" });
        await (await b.update(id, { patch: { title: "Peer" } })).confirmed;
        return status;
    });
    session.patchFrontmatter({ title: "First" });
    expect(await session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
    expect(session.getSnapshot()).toMatchObject({ checkpoint: { needsReview: true },
        frontmatter: { title: "Later" }, remote: { frontmatter: { title: "Peer" } } });
    expect((await b.get(id)).frontmatter.title).toBe("Peer");
});

it("does not replace a field exposed by a Markdown-to-base rename at the same source revision", async () => {
    await written("title: Peer\n", async (c, id) => {
        await (await c.resources.put("mdbase.yaml", "spec_version: '0.3.0'\nsettings: {record_extensions: [md, base]}\n")).confirmed;
        const a = await c.records.open(id);
        const initial = a.session.getSnapshot().record;
        expect(initial.frontmatter).toEqual({});
        a.session.patchFrontmatter({title: "Mine"});
        await (await c.submit([{kind: "document", id, base: {path: initial.path, doc: initial.document!},
            new: {path: "note.base", doc: initial.document!}}])).confirmed;
        const remote = await c.get(id, {include});
        expect(remote).toMatchObject({path: "note.base", revision: initial.revision, body: "", frontmatter: {title: "Peer"}});
        const result = await a.session.flush();
        const after = await c.get(id, {include});
        expect({ok: result.ok, title: after.frontmatter.title}).toEqual({ok: false, title: "Peer"});
    });
});

it.each([true, false])("does not overwrite another writer's path-stored title (body also changed: %s)", async changedBody => {
    await written("setup only", async c => {
        await (await c.resources.put("_types/task.md", [
            "---", "kind: mdbase.type", "name: task", "schema:", "  dialect: json-schema-2020-12",
            "  value:", "    type: object", "    properties:", "      title: {type: string}",
            "collection:", "  path:", "    pattern: 'tasks/{title}.md'", "    fields: [title]", "---", "",
        ].join("\n"))).confirmed;
        const created = await c.create({type: "task", frontmatter: {title: "Old"}, body: "Original\n"});
        await created.confirmed;
        const a = await c.records.open(created.recordId);
        const initial = a.session.getSnapshot().record;
        expect(initial.document).not.toContain("title:");
        a.session.patchFrontmatter({title: "Mine"});
        const w = await c.update(initial, {patch: {title: "Peer"}, ...(changedBody ? {body: "New\n"} : {})});
        await w.confirmed;
        const theirs = await c.get(initial.id, {include});
        expect(theirs.path).toBe("tasks/Peer.md");
        expect(theirs.frontmatter.title).toBe("Peer");
        const result = await a.session.flush();
        const actual = await c.get(initial.id);
        expect({ok: result.ok, path: actual.path, title: actual.frontmatter.title})
            .toEqual({ok: false, path: theirs.path, title: "Peer"});
    });
});
