// What a draft does when the record, its path or its type changes underneath
// it: cases from review of the follow rule, on MemoryReplica and on the real
// runtime (`runtime.wasm`, built by `cargo xtask wasm`). The plain cases are in
// record-follow.test.ts.
import "fake-indexeddb/auto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {WasmRuntime} from "../src/runtime/wasm.js";
import {connect, inProcessConnector} from "../src/thin-client.js";
import {uuidv7} from "../src/values.js";
import {include} from "../src/records/witness.js";
import {mdbaseError} from "../src/errors.js";
import {RecordSessionImpl} from "../src/records/session.js";
import {browserDraftStore} from "../src/records/checkpoint.js";
import {fixture, BODY, clients, snap} from "./record-room.fixture.js";

let runtime: WasmRuntime | undefined;
afterEach(() => { runtime?.dispose(); runtime = undefined; });
async function real() {
    const wasm = readFileSync(process.env.MDBN_RUNTIME_WASM ?? join(import.meta.dirname, "../../../target/wasm/runtime.wasm"));
    const rt = runtime = await WasmRuntime.instantiate(wasm);
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only",
        signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const make = async () => {
        const c = await connect({app: {name: "review", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
        clients.push(c);
        return c;
    };
    return {c: await make(), peer: await make(), make};
}
const storedTitle = [
    "---", "kind: mdbase.type", "name: task", "schema:", "  dialect: json-schema-2020-12",
    "  value: {type: object, properties: {title: {type: string}}}", "collection:", "  path:",
    "    pattern: 'tasks/{title}.md'", "    fields: [title]", "---", "",
].join("\n");

it("keeps later typing as body when the peer removes the frontmatter block during settlement", async () => {
    const {c, peer} = await real();
    const w = await c.create({path: "test.md", frontmatter: {title: "old"}, body: "Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId, {checkpoint: {scope: crypto.randomUUID()}})).session;
    const later = "---\ntitle: markup in my body\n---\nLater text\n";
    const receipt = c.awaitReceipt.bind(c);
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const r = await receipt(...args);
        expect(r.state).toBe("confirmed");
        s.setBody(later);
        const first = await peer.get(w.recordId, {include});
        expect(first.body).toBe("First save\n");
        await (await peer.replaceDocument(first, first.body!)).confirmed;
        return r;
    });
    s.setBody("First save\n");
    expect(await s.flush()).toMatchObject({ok: true});
    expect(s.getSnapshot().body).toBe(later);
    expect(await peer.get(w.recordId, {include})).toMatchObject({body: later, frontmatter: {}});
});

it("saves text typed during a save as body when it begins with two horizontal rules", async () => {
    const {c, peer, make} = await real();
    const w = await c.create({path: "plain.md", document: "Original\n"});
    await w.confirmed;
    const checkpoint = {scope: crypto.randomUUID()};
    const a = await c.records.open(w.recordId, {checkpoint});
    const later = "---\nSome prose\n---\nMore\n";
    const receipt = c.awaitReceipt.bind(c);
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const {records: _records, ...status} = await receipt(...args);
        a.session.setBody(later);
        return status;
    });
    a.session.setBody("First\n");
    expect(await a.session.flush()).toMatchObject({ok: true});
    expect(await peer.get(w.recordId, {include})).toMatchObject({body: later, frontmatter: {}});
    a.release();
    const b = await (await make()).records.open(w.recordId, {checkpoint});
    expect(b.session.getSnapshot()).toMatchObject({body: later, checkpoint: {needsReview: false}});
    b.release();
});

it("keeps the record's fields when text is typed while a rename of a record that ends at its closing line is saved", async () => {
    const {c, peer} = await real();
    await (await c.resources.put("_types/task.md", storedTitle.replace("name: task", "name: task\nmatch:\n  path_glob: 'tasks/**/*.md'"))).confirmed;
    const doc = "---\nstatus: important\n---";
    const w = await c.create({path: "tasks/Old.md", document: doc});
    await w.confirmed;
    const a = await c.records.open(w.recordId, {checkpoint: {scope: crypto.randomUUID()}});
    const receipt = c.awaitReceipt.bind(c);
    vi.spyOn(c, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const {records: _records, ...status} = await receipt(...args);
        expect(await peer.get(w.recordId, {include})).toMatchObject({path: "tasks/New.md", body: "", document: doc});
        a.session.setBody("My note\n");
        return status;
    });
    a.session.patchFrontmatter({title: "New"});
    expect(await a.session.flush()).toMatchObject({ok: true});
    expect(await peer.get(w.recordId, {include})).toMatchObject({body: "My note\n", frontmatter: {status: "important"}});
    a.release();
});

it.each([false, true])("carries on with text typed after a save kept on the device, once it is confirmed (autosave: %s)", async autosave => {
    const f = await fixture({confirmDelayMs: null}), c = await f.client();
    const a = await c.records.open(f.record.id, {checkpoint: {scope: crypto.randomUUID()}, autosave: autosave ? {idleMs: 20} : false});
    // A receipt looked up by its mutation has no inline record.
    vi.spyOn(c, "awaitReceipt").mockImplementation(async mutation => {
        const {records: _records, ...status} = await c.receipt(mutation);
        return status;
    });
    a.session.setBody("First");
    expect(await a.session.flush()).toMatchObject({ok: true, saved: "on_device"});
    a.session.setBody("Later");
    await a.session.keepDraft();
    f.replica.confirmAll();
    if (!autosave) {
        await vi.waitFor(() => expect(snap(a).recovery).toBeNull());
        expect(snap(a)).toMatchObject({state: "unsaved", body: "Later", checkpoint: {needsReview: false}});
        expect(await a.session.flush()).toMatchObject({ok: true});
    }
    // The second write is the later text, and it is confirmed like the first.
    await vi.waitFor(() => { f.replica.confirmAll(); expect(f.stored().body).toBe("Later"); });
    await vi.waitFor(() => { f.replica.confirmAll(); expect(snap(a)).toMatchObject({dirty: false, body: "Later", checkpoint: {needsReview: false}}); });
    a.release();
});

it("keeps a displayed conflict pending across a transient read error", async () => {
    const f = await fixture(), c = await f.client(), s = (await c.records.open(f.record.id)).session;
    s.setBody("My draft");
    f.replica.editElsewhere(f.record.id, {body: "Intermediate"});
    await vi.waitFor(() => expect(s.getSnapshot().remote?.body).toBe("Intermediate"));
    vi.spyOn(c, "get").mockRejectedValueOnce(mdbaseError("unavailable", "temporary read failure"));
    expect(await s.flush()).toMatchObject({ok: false, problem: {code: "unavailable"}});
    f.replica.editElsewhere(f.record.id, {body: BODY, frontmatter: {title: "New title"}});
    const result = await s.flush();
    expect({ok: result.ok, body: f.stored().body}).toEqual({ok: false, body: BODY});
});

it.each([1, 8])("reviews and saves a checkpointed %i MiB draft on the local runtime", async (mib) => {
    const {c, peer, make} = await real();
    const version = (first: string) => first + "x".repeat(mib * 1024 * 1024 - 2) + "\n";
    const write = await c.create({path: "large.md", document: version("a")});
    await write.confirmed;
    const checkpoint = {scope: crypto.randomUUID()};
    const draft = await c.records.open(write.recordId, {checkpoint});
    expect(draft.session.getSnapshot().record.document?.length).toBe(mib * 1024 * 1024);
    draft.session.setBody(version("b"));
    await draft.session.keepDraft();
    draft.release();
    await (await peer.update(write.recordId, {body: version("c")})).confirmed;
    const reopened = await (await make()).records.open(write.recordId, {checkpoint});
    const seen = reopened.session.getSnapshot();
    expect(seen.checkpoint?.needsReview).toBe(true);
    expect(seen.body === version("b") && seen.remote?.body === version("c")).toBe(true);
    await reopened.session.reviewDraft("mine");
    expect((await reopened.session.flush()).ok).toBe(true);
    expect((await peer.get(write.recordId, {include})).document === version("b")).toBe(true);
    reopened.release();
}, 30_000);

it("confirms the first resolved save of an admitted 7.75 MiB record with repeated field values", async () => {
    const {c, peer} = await real();
    const labels = Array(128).fill("x".repeat(62 * 1024));
    const document = "---\nlabels: " + JSON.stringify(labels) + "\n---\na\n";
    const created = await c.create({path: "labels.md", document});
    await created.confirmed;
    const lease = await c.records.open(created.recordId, {checkpoint: {scope: crypto.randomUUID()}});
    try {
        lease.session.setBody("b\n");
        expect((await lease.session.flush()).ok).toBe(true);
        lease.session.setBody("c\n");
        lease.session.patchFrontmatter({title: "mine"});
        await (await peer.replaceDocument(await peer.get(created.recordId, {include}), document.replaceAll("x", "y"))).confirmed;
        expect(await lease.session.flush()).toMatchObject({ok: false, problem: {code: "conflict"}});
        const updates = vi.spyOn(c, "update");
        lease.session.resolve({keep: "mine"});
        expect((await lease.session.flush()).ok).toBe(true);
        expect(updates).toHaveBeenCalledTimes(1);
        expect(lease.session.getSnapshot().state).toBe("saved");
        const saved = await peer.get(created.recordId, {include});
        expect(saved.body).toBe("c\n");
        expect(saved.frontmatter.title).toBe("mine");
    } finally { lease.release(); }
}, 60_000);

it("installs a refreshed peer above the admission budget into a recovered checkpoint", async () => {
    const f = await fixture(), c = await f.client();
    const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), bytes => {
        if (bytes > 1024 * 1024) throw mdbaseError("invalid_request", "over budget", "record_session_budget");
    });
    await s.openCheckpoint({scope: crypto.randomUUID(), importDraft: {body: "Mine", baseBody: BODY}});
    s.resume({});
    f.replica.editElsewhere(f.record.id, {body: "x".repeat(2_150_000)});
    try {
        await s.refresh();
        expect(s.getSnapshot().remote?.body?.length).toBe(2_150_000);
        expect(await s.flush()).toMatchObject({ok: false, problem: {reason: "record_draft_review"}});
        await s.reviewDraft("mine");
        expect(s.getSnapshot()).toMatchObject({state: "unsaved", body: "Mine"});
    } finally { try { s.suspend(); } catch {} }
});

it("updates the saved checkpoint generation after following a same-source path-field rename", async () => {
    const {c, peer, make} = await real();
    await (await c.resources.put("_types/task.md", storedTitle)).confirmed;
    const w = await c.create({type: "task", frontmatter: {title: "Old"}, body: "Original\n"});
    await w.confirmed;
    const checkpoint = {scope: crypto.randomUUID()};
    const a = await c.records.open(w.recordId, {checkpoint});
    a.session.setBody("Mine\n");
    await a.session.keepDraft();
    const b = await (await make()).records.open(w.recordId, {checkpoint});
    const before = snap(a).record;
    await (await peer.update(before, {patch: {title: "New"}})).confirmed;
    const seen = await peer.get(w.recordId, {include});
    expect(seen).toMatchObject({path: "tasks/New.md", revision: before.revision, frontmatter: {title: "New"}});
    await vi.waitFor(() => expect((snap(a).remote ?? snap(a).record).path === seen.path || snap(b).remote?.path === seen.path).toBe(true));
    await a.session.keepDraft();
    const staleChoice = await b.session.reviewDraft("theirs").then(() => "accepted", () => "refused");
    expect({path: snap(a).record.path, baseTitle: snap(a).checkpoint?.baseFrontmatter.title, staleChoice})
        .toEqual({path: seen.path, baseTitle: "New", staleChoice: "refused"});
});

it("asks about a field draft when the body changed and a new type would override the value", async () => {
    const {c, peer} = await real();
    const policy = ["---", "kind: mdbase.type", "name: managed", "match:", "  path_glob: 'managed/*.md'",
        "schema:", "  dialect: json-schema-2020-12", "  value: {type: object, properties: {title: {type: string}}}",
        "lifecycle:", "  on_update:", "    set:", "      title: {literal: Managed}", "---", ""].join("\n");
    await (await c.resources.put("_types/managed.md", policy)).confirmed;
    const w = await c.create({path: "ordinary.md", frontmatter: {title: "Managed"}, body: "Original body\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    s.patchFrontmatter({title: "My title"});
    const before = await peer.get(w.recordId, {include});
    await (await peer.submit([{kind: "document", id: w.recordId,
        base: {path: before.path, doc: before.document!},
        new: {path: "managed/note.md", doc: before.document!.replace("Original body", "Peer body")}}])).confirmed;
    const moved = await peer.get(w.recordId, {include});
    expect(moved.frontmatter).toEqual(before.frontmatter);
    expect(moved.types).toContain("managed");
    const result = await s.flush();
    const after = await peer.get(w.recordId, {include});
    expect({ok: result.ok, persisted: after.frontmatter.title, draft: s.getSnapshot().frontmatter.title})
        .toEqual({ok: false, persisted: "Managed", draft: "My title"});
});

it("asks about a field draft when the body changed and the type's definition with it", async () => {
    const {c, peer} = await real();
    const definition = ["---", "kind: mdbase.type", "name: managed", "match:", "  path_glob: 'managed/*.md'",
        "schema:", "  dialect: json-schema-2020-12", "  value: {type: object, properties: {title: {type: string}}}"].join("\n");
    await (await c.resources.put("_types/managed.md", definition + "\n---\n")).confirmed;
    const w = await c.create({path: "managed/task.md", frontmatter: {title: "Old"}, body: "Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    s.patchFrontmatter({title: "My title"});
    const before = await peer.get(w.recordId, {include});
    await (await peer.update(before, {body: "Peer body\n"})).confirmed;
    await (await peer.resources.put("_types/managed.md", definition + "\nlifecycle:\n  on_update:\n    set:\n      title: {literal: Replacement}\n---\n")).confirmed;
    const current = await peer.get(w.recordId, {include});
    expect(current.frontmatter).toEqual(before.frontmatter);
    expect(current.types).toEqual(before.types);
    expect(current.body).toBe("Peer body\n");
    const result = await s.flush();
    const after = await peer.get(w.recordId, {include});
    expect({ok: result.ok, savedTitle: after.frontmatter.title, draft: s.getSnapshot().frontmatter.title})
        .toEqual({ok: false, savedTitle: "Old", draft: "My title"});
});

it.each(["clean", "body", "field", "both"] as const)("follows an ordinary own-client rename (%s)", async kind => {
    const {c} = await real();
    const w = await c.create({path: "old.md", frontmatter: {title: "Old"}, body: "Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    if (kind === "body" || kind === "both") s.setBody("Mine\n");
    if (kind === "field" || kind === "both") s.patchFrontmatter({title: "Mine"});
    const seen = s.getSnapshot().record;
    await (await c.rename(seen, "new.md")).confirmed;
    const result = await s.flush();
    expect(result).toMatchObject({ok: true, record: {path: "new.md",
        body: kind === "body" || kind === "both" ? "Mine\n" : "Original\n",
        frontmatter: {title: kind === "field" || kind === "both" ? "Mine" : "Old"}}});
});

it.each([
    ["BOM/CRLF to LF", "\uFEFF---\r\ntitle: Old\r\n---\r\n", "---\ntitle: New\n---\n", true],
    ["no block to closed", "", "---\ntitle: New\n---\n", false],
    ["BOM only to a closed block", "\uFEFF", "---\ntitle: New\n---\n", false],
    ["closed block to BOM only", "---\ntitle: Old\n---\n", "\uFEFF", false],
] as const)("handles a body that starts with delimiters (%s)", async (_label, old, next, shouldFollow) => {
    const {c, peer} = await real();
    const body = "original\n", mine = "---\nnot: a field\n---\ntext\n";
    const w = await c.create({path: "edge.md", document: old + body});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    s.setBody(mine);
    await (await peer.replaceDocument(await peer.get(w.recordId, {include}), next + body)).confirmed;
    const actual = await peer.get(w.recordId, {include});
    expect(actual.body).toBe(body);
    const result = await s.flush();
    expect(result.ok).toBe(shouldFollow);
    expect((await peer.get(w.recordId, {include})).document).toBe(next + (shouldFollow ? mine : body));
});

it("keeps a refusal visible when an undo races the retry precheck", async () => {
    const f = await fixture(), c = await f.client();
    const s = new RecordSessionImpl(c, await c.get(f.record.id, {include}), () => {});
    s.resume({});
    let onRetryRead!: () => void, onResumeRead!: () => void;
    const retryRead = new Promise<void>(resolve => { onRetryRead = resolve; });
    const resumeRead = new Promise<void>(resolve => { onResumeRead = resolve; });
    const send = c.update.bind(c);
    const writes = vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
        f.replica.editElsewhere(f.record.id, {frontmatter: {status: "New status"}});
        try { return await send(...args); }
        finally {
            const get = c.get.bind(c);
            vi.spyOn(c, "get").mockImplementationOnce(get).mockImplementationOnce(async (...readArgs) => {
                onRetryRead();
                await resumeRead;
                return get(...readArgs);
            });
        }
    });
    s.setBody("Refused submission");
    try {
        const flush = s.flush();
        // The old session returns its refusal without starting this second read.
        await Promise.race([retryRead, flush]);
        s.setBody(BODY);
        f.replica.editElsewhere(f.record.id, {body: "Different peer text"});
        onResumeRead();
        const result = await flush;
        expect({ok: result.ok, attempts: writes.mock.calls.length, local: s.getSnapshot().body, persisted: f.stored().body})
            .toEqual({ok: false, attempts: 1, local: BODY, persisted: "Different peer text"});
    } finally { s.suspend(); }
});

it("a YAML-document record keeps its fields when a body save is refused", async () => {
    const {c, peer} = await real();
    await (await c.resources.put("mdbase.yaml", "spec_version: '0.3.0'\nsettings: {record_extensions: [md, base]}\n")).confirmed;
    const w = await c.create({path: "report.base", document: "name: Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    s.setBody("My writing");
    await (await peer.update(w.recordId, {patch: {name: "Peer"}})).confirmed;
    const result = await s.flush();
    expect(result.ok).toBe(false);
    expect(s.getSnapshot().body).toBe("My writing");
    expect(await peer.get(w.recordId, {include})).toMatchObject({body: "", frontmatter: {name: "Peer"}});
});

it("preserves a malformed closed block when the runtime admits a body-only write", async () => {
    const {c, peer} = await real();
    const w = await c.create({path: "bad.md", document: "---\ntitle: first\n---\noriginal\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    s.setBody("---\ninside: body\n---\nnew\n");
    const bad = "---\ntitle: [oops\n---\n";
    const before = await peer.get(w.recordId, {include});
    await (await peer.submit([{kind: "document", id: w.recordId, base: {path: before.path, doc: before.document!},
        new: {path: before.path, doc: bad + "original\n"}}], {source: "external"})).confirmed;
    const current = await peer.get(w.recordId, {include});
    expect(current.document).toBe(bad + "original\n");
    const result = await s.flush();
    const after = await peer.get(w.recordId, {include});
    expect(after.document).toBe(bad + (result.ok ? "---\ninside: body\n---\nnew\n" : "original\n"));
    if (!result.ok) expect(s.getSnapshot().body).toBe("---\ninside: body\n---\nnew\n");
});

// Writing another field of that record is not refused: the rename leaves the
// revision the write names as it was (issue 2424 lists it).
it.each(["title"] as const)("asks about a path-stored title renamed after precheck while writing %s", async key => {
    const {c, peer} = await real();
    await (await c.resources.put("_types/task.md", storedTitle)).confirmed;
    const w = await c.create({type: "task", frontmatter: {title: "Old", status: "Draft"}, body: "Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    s.patchFrontmatter({[key]: "Mine"});
    const before = s.getSnapshot().record;
    const update = c.update.bind(c);
    vi.spyOn(c, "update").mockImplementationOnce(async (...args) => {
        await (await peer.update(before, {patch: {title: "Peer"}})).confirmed;
        expect(await peer.get(w.recordId)).toMatchObject({revision: before.revision, path: "tasks/Peer.md"});
        return update(...args);
    });
    const result = await s.flush();
    const after = await peer.get(w.recordId);
    expect({ok: result.ok, title: after.frontmatter.title, status: after.frontmatter.status})
        .toEqual({ok: false, title: "Peer", status: "Draft"});
});

it.each(["clean", "body", "field", "both"] as const)("compares fields after an own-client rename changes the title (%s)", async kind => {
    const {c} = await real();
    await (await c.resources.put("_types/task.md", storedTitle)).confirmed;
    const w = await c.create({type: "task", frontmatter: {title: "Old", status: "Draft"}, body: "Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    if (kind === "body" || kind === "both") s.setBody("Mine\n");
    if (kind === "field" || kind === "both") s.patchFrontmatter({status: "Mine"});
    const before = s.getSnapshot().record;
    await (await c.rename(before, "tasks/New.md")).confirmed;
    expect(await c.get(w.recordId)).toMatchObject({path: "tasks/New.md", revision: before.revision, frontmatter: {title: "New"}});
    const result = await s.flush();
    expect(result.ok).toBe(kind === "clean" || kind === "body");
    expect(await c.get(w.recordId, {include})).toMatchObject({path: "tasks/New.md", frontmatter: {title: "New", status: "Draft"},
        body: kind === "body" ? "Mine\n" : "Original\n"});
});

it("asks about a path-held field when the body changed and the path pattern with it", async () => {
    const {c, peer} = await real();
    const type = (pattern: string) => [
        "---", "kind: mdbase.type", "name: task", "schema:", "  dialect: json-schema-2020-12",
        "  value: {type: object, properties: {title: {type: string}, group: {type: string}}}", "collection:", "  path:",
        "    pattern: '" + pattern + "'", "    fields: [title, group]", "---", "",
    ].join("\n");
    await (await c.resources.put("_types/task.md", type("tasks/{group}/{title}.md"))).confirmed;
    const w = await c.create({type: "task", frontmatter: {title: "Same", group: "Same"}, body: "Original\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    const before = s.getSnapshot().record;
    s.patchFrontmatter({title: "Mine"});
    await (await peer.update(before, {body: "Peer body\n"})).confirmed;
    await (await peer.resources.put("_types/task.md", type("tasks/{title}/{group}.md"))).confirmed;
    const current = await peer.get(w.recordId, {include});
    expect(current).toMatchObject({path: "tasks/Same/Same.md", frontmatter: before.frontmatter, types: before.types,
        document: before.document!.replace("Original\n", "Peer body\n")});
    const result = await s.flush();
    const after = await peer.get(w.recordId);
    expect({ok: result.ok, path: after.path}).toEqual({ok: false, path: current.path});
});

it("returns the first refusal when the user undoes the retry during its checkpoint write", async () => {
    const {c,peer} = await real();
    const w = await c.create({path:"retry.md",document:"---\ntitle: Original\n---\nOriginal body\n"});
    await w.confirmed;
    const captures = new Set<string>();
    const s = (await c.records.open(w.recordId,{checkpoint:{scope:crypto.randomUUID(),store:{
        read: browserDraftStore.read,
        async replace(key, expected, next) {
            const capture = next && JSON.parse(next.value).capture;
            if (capture && !captures.has(capture.ref.mutationId)) {
                captures.add(capture.ref.mutationId);
                if (captures.size === 2) {
                    s.setBody("Original body\n");
                    expect(s.getSnapshot().dirty).toBe(false);
                }
            }
            return browserDraftStore.replace(key,expected,next);
        },
    }}})).session;
    const send = c.update.bind(c);
    const writes = vi.spyOn(c,"update").mockImplementationOnce(async (...args) => {
        await (await peer.update(w.recordId,{patch:{title:"Peer"}})).confirmed;
        return send(...args);
    });
    s.setBody("Retracted body\n");
    const result = await s.flush();
    expect({ok:result.ok, writes:writes.mock.calls.length,body:(await peer.get(w.recordId,{include})).body})
        .toEqual({ok:false,writes:1,body:"Original body\n"});
});

it.each(["body","field","both"])("saves after a peer's ordinary same-source rename (%s)", async kind => {
    const {c,peer} = await real();
    const w = await c.create({path:"old.md",document:"---\ntitle: Old\n---\nOriginal\n"});
    await w.confirmed;
    const s = (await c.records.open(w.recordId)).session;
    if (kind !== "field") s.setBody("Mine\n");
    if (kind !== "body") s.patchFrontmatter({title:"Mine"});
    const before = s.getSnapshot().record;
    await (await peer.rename(before,"new.md")).confirmed;
    expect(await peer.get(w.recordId,{include})).toMatchObject({revision:before.revision,path:"new.md"});
    expect(await s.flush()).toMatchObject({ok:true});
    expect(await peer.get(w.recordId,{include})).toMatchObject({path:"new.md",
        body:kind === "field" ? "Original\n" : "Mine\n",frontmatter:{title:kind === "body" ? "Old" : "Mine"}});
});
