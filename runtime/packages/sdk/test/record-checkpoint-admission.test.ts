import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { fixture } from "./record-room.fixture.js";
import type { RecordCheckpointEntry } from "../src/records/types.js";

function host(value: string | null) {
    let entry: RecordCheckpointEntry | null = value === null ? null : {revision: crypto.randomUUID(), value};
    return {read: vi.fn(async () => entry), replace: vi.fn(async (_: string, expected: string | null, next: RecordCheckpointEntry | null) => {
        expect(expected).toBe(entry?.revision ?? null);
        entry = next;
    })};
}
const draft = {version: 1, base: {body: null, revision: null, frontmatter: {}}, body: "saved locally", patch: [], capture: null};
it.each([["malformed JSON", "{"], ["invalid base revision", JSON.stringify({...draft, base: {...draft.base, revision: 17}})]])("rejects %s at open and preserves storage", async (_, value) => {
    const f = await fixture(), c = await f.client(), store = host(value);
    await expect(c.records.open(f.record.id, {checkpoint: {scope:"test", store}})).rejects.toMatchObject({code: "invalid_request"});
    expect((await store.read())?.value).toBe(value);
    expect(store.replace).not.toHaveBeenCalled();
});
it.each(["frontmatter", "patch tuple", "unset key", "packed hex", "packed CBOR", "packed bytes", "packed integer key", "capture body", "capture patch", "capture ref", "loose flag"])(
    "rejects an invalid %s before retaining the stored draft", async field => {
        const f = await fixture(), c = await f.client();
        const capture = {body: "captured", patch: [], ref: {recordId: f.record.id, mutationId: crypto.randomUUID(), baseRevision: null}};
        const changes: Record<string, object> = {
            frontmatter: {base: {...draft.base, frontmatter: []}},
            "patch tuple": {patch: [["field"]]}, "unset key": {patch: [[17, null]]},
            "packed hex": {patch: [["field", "zz"]]}, "packed CBOR": {patch: [["field", "ff"]]},
            // A byte string, and a map with an integer key inside a list: not field values.
            "packed bytes": {patch: [["field", "420102"]]}, "packed integer key": {patch: [["field", "81a10001"]]},
            "capture body": {capture: {...capture, body: 17}}, "capture patch": {capture: {...capture, patch: {}}},
            "capture ref": {capture: {...capture, ref: {...capture.ref, baseRevision: 17}}},
            "loose flag": {capture: {...capture, loose: false}},
        };
        const stored = JSON.stringify({...draft, ...changes[field]});
        const store = host(stored);
        await expect(c.records.open(f.record.id, {checkpoint: {scope: "invalid", store}})).rejects.toMatchObject({code: "invalid_request"});
        expect((await store.read())?.value).toBe(stored);
        expect(store.replace).not.toHaveBeenCalled();
        (await c.records.open(f.record.id)).release();
    }
);
it("validates an imported base before retaining or writing the draft", async () => {
    const f = await fixture(), c = await f.client(), store = host(null);
    const importDraft = {baseBody: "old", body: "new", baseRevision: 17};
    // @ts-expect-error untyped application input
    await expect(c.records.open(f.record.id, {checkpoint: {scope: "invalid", store, importDraft}})).rejects.toMatchObject({code: "invalid_request"});
    expect(store.replace).not.toHaveBeenCalled();
    (await c.records.open(f.record.id)).release();
});
it("cancelling an open while the checkpoint read waits leaves an empty store", async () => {
    const f = await fixture(), c = await f.client(), store = host(null);
    let proceed!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { proceed = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    store.read.mockImplementationOnce(async () => { started(); await waiting; return null; });
    const ac = new AbortController();
    const open = c.records.open(f.record.id, {signal: ac.signal, checkpoint:{scope:"abort", store, importDraft:{body:"imported",baseBody:null}}});
    await reading;
    ac.abort();
    proceed();
    await expect(open).rejects.toThrow();
    expect(store.replace).not.toHaveBeenCalled();
    expect(await store.read()).toBeNull();
});
it("reopens a checkpoint the SDK saved after following a larger peer body", async () => {
    const f = await fixture(), c = await f.client(), store = host(null);
    const checkpoint = {scope:"large-peer",store};
    const l = await c.records.open(f.record.id, {checkpoint});
    const large = "a".repeat(8388609);
    f.replica.editElsewhere(f.record.id, {body:large});
    await vi.waitFor(() => expect(l.session.getSnapshot().body.length).toBe(large.length), {timeout:10000});
    l.session.setBody("my local draft");
    await l.session.keepDraft();
    l.release(); c.close();
    f.replica.editElsewhere(f.record.id, {body:"ordinary peer text"});
    const next = await f.client();
    const reopened = await next.records.open(f.record.id, {checkpoint});
    expect(reopened.session.getSnapshot().body).toBe("my local draft");
    reopened.release();
}, 20000);
it.each(["existing lease", "released stored draft"])("drops an ignored import (%s)", async mode => {
    const {setFlagsFromString} = await import("node:v8");
    const {runInNewContext} = await import("node:vm");
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc");
    const f = await fixture(), c = await f.client(), store = host(mode === "existing lease" ? null : JSON.stringify(draft));
    const checkpoint = {scope:"retained", store};
    const first = mode === "existing lease" ? await c.records.open(f.record.id, {checkpoint}) : null;
    const clone = globalThis.structuredClone;
    let ignored: WeakRef<object> | undefined;
    globalThis.structuredClone = function(value, options) {
        const result = clone(value, options);
        if (result && typeof result === "object" && "body" in result && result.body === "ignored import") ignored = new WeakRef(result);
        return result;
    };
    try {
        const open = () => c.records.open(f.record.id, {checkpoint:{...checkpoint, importDraft:{baseBody:null, body:"ignored import"}}});
        const second = mode === "existing lease" ? await open() : await open().then(l => {l.release(); return null;});
        expect(ignored).toBeDefined();
        for (let i=0; i<3; i++) {await new Promise(r=>setImmediate(r)); gc();}
        expect(ignored!.deref()).toBeUndefined();
        second?.release();
    } finally { first?.release(); globalThis.structuredClone = clone; }
});

it("checks the new size of a sibling's Write receipt between publications", async () => {
    const f = await fixture(), client = await f.client();
    const row = f.replica.seed({path: "sibling.md", body: "original"});
    const sibling = await client.records.open(row.id);
    const saving = await client.records.open(f.record.id);
    const settle = client.awaitReceipt.bind(client);
    vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
        const receipt = await settle(...args);
        sibling.session.setBody("first measurement");
        const before = sibling.session.getSnapshot();
        const write = saving.session.getSnapshot().recovery!.write!;
        const related = {...sibling.session.getSnapshot().record, frontmatter: {values: Array(50).fill("x".repeat(1024 * 1024))}};
        write.update({...receipt, records: [...receipt.records ?? [], related]});
        expect(() => sibling.session.setBody("growing after the receipt changed")).toThrowError(expect.objectContaining({reason: "record_session_budget"}));
        expect(sibling.session.getSnapshot()).toBe(before);
        return receipt;
    });
    try {
        saving.session.setBody("saved");
        expect((await saving.session.flush()).ok).toBe(true);
        sibling.session.setBody("growing after settlement");
    } finally {
        saving.release();
        sibling.release();
    }
});

it("rejects a malformed conflict-resolution body before changing the session", async () => {
    const f = await fixture(), client = await f.client();
    const lease = await client.records.open(f.record.id);
    lease.session.setBody("mine");
    f.replica.editElsewhere(f.record.id, {body: "peer"});
    expect(await lease.session.flush()).toMatchObject({ok: false, problem: {code: "conflict"}});
    const before = lease.session.getSnapshot();
    // @ts-expect-error untyped application input
    expect(() => lease.session.resolve({body: 17})).toThrowError(expect.objectContaining({code: "invalid_request"}));
    expect(lease.session.getSnapshot()).toBe(before);
    lease.release();
});

it("reads a stored capture's mutation in the log's lower case", async () => {
    const { readDraft } = await import("../src/records/checkpoint.js");
    const recordId = crypto.randomUUID(), mutationId = crypto.randomUUID();
    const capture = {body: "captured", patch: [], ref: {recordId, mutationId: mutationId.toUpperCase(), baseRevision: null}};
    const read = readDraft({revision: "r", value: JSON.stringify({...draft, capture})}, undefined, recordId);
    expect(read?.capture?.ref.mutationId).toBe(mutationId);
});
