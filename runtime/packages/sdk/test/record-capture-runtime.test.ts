import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mdbaseError } from "../src/errors.js";
import { WasmRuntime } from "../src/runtime/wasm.js";
import { connect, inProcessConnector, type MdbaseClient } from "../src/thin-client.js";
import { uuidv7 } from "../src/values.js";

const wasm = readFileSync(process.env.MDBN_RUNTIME_WASM ?? join(import.meta.dirname, "../../../target/wasm/runtime.wasm"));
const clients: MdbaseClient[] = [];
let runtime: WasmRuntime;
afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    runtime.dispose();
});

async function editors() {
    runtime = await WasmRuntime.instantiate(wasm);
    runtime.open({ collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only",
        signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32)) });
    const open = async () => {
        const client = await connect({ app: { name: "editor", version: "1" }, connector: inProcessConnector(runtime), reconnect: false });
        clients.push(client);
        return client;
    };
    const first = await open(), peer = await open();
    const created = await first.create({ path: "note.md", body: "Original" });
    await created.confirmed;
    const before = await first.get(created.recordId, { include: { body: true } });
    return { first, peer, open, before };
}

it("keeps an accepted browser-local Host write's receipt visible to the peer and reopened client", async () => {
    const { first, peer, open, before } = await editors();
    expect(first.hello.grant.grant).toBeUndefined();
    const mutationId = uuidv7();
    await expect(peer.receipt(mutationId)).rejects.toMatchObject({ code: "not_found" });
    await (await first.update(before, { body: "Captured", ifRevision: before.revision }, { mutationId })).confirmed;
    first.close();
    for (const client of [peer, await open()]) {
        expect(client.hello.grant.grant).toBeUndefined();
        expect(await client.get(before.id, { include: { body: true } })).toMatchObject({ body: "Captured", state: { state: "confirmed" } });
        expect(await client.receipt(mutationId)).toMatchObject({ mutation: mutationId, state: "confirmed" });
    }
});

it.each(["restore", "discard", "living"] as const)("handles the original dispatch arriving after the lookup (%s)", async choice => {
    const { first, peer, open, before } = await editors();
    const checkpoint = { scope: crypto.randomUUID() };
    const initial = await first.records.open(before.id, { checkpoint });
    const interrupted = vi.spyOn(first, "update").mockRejectedValueOnce(mdbaseError("unavailable", "lost connection"));
    initial.session.setBody("Writing");
    expect(await initial.session.flush()).toMatchObject({ ok: false });
    const [target, changes, options] = interrupted.mock.calls[0]!;
    const mutationId = options!.mutationId!;
    // Model an outstanding request on another connection. The replica receives the same op and ID.
    const deliver = async () => { await (await peer.update(target, changes, { ...options, signal: undefined })).confirmed; };
    if (choice === "living") {
        const lookup = first.awaitReceipt.bind(first);
        vi.spyOn(first, "awaitReceipt").mockImplementationOnce(async (...args) => {
            try { return await lookup(...args); }
            catch (error) { expect(error).toMatchObject({ code: "not_found" }); await deliver(); throw error; }
        });
        expect(await initial.session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(initial.session.getSnapshot()).toMatchObject({ state: "conflict", body: "Writing", remote: { body: "Writing" }, recovery: null });
        expect(interrupted).toHaveBeenCalledTimes(1);
        initial.session.resolve({ keep: "theirs" });
        expect(initial.session.getSnapshot().state).toBe("saved");
    } else {
        first.close();
        // Reopen the checkpoint on a fresh native session, as the surviving tab does.
        const client = await open();
        const update = vi.spyOn(client, "update");
        const { session } = await client.records.open(before.id, { checkpoint });
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({
            recovery: null, body: "Writing", remote: { body: "Original" }, checkpoint: { needsReview: true },
        }));
        expect(await peer.get(before.id, { include: { body: true } })).toMatchObject({ body: "Original" });
        if (choice === "restore") {
            await deliver();
            await vi.waitFor(() => expect(session.getSnapshot().remote?.body).toBe("Writing"));
            await session.reviewDraft("mine");
        } else {
            await session.reviewDraft("theirs");
            expect(session.getSnapshot().body).toBe("Original");
            await deliver();
        }
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ state: "saved", body: "Writing", recovery: null }));
        expect(await session.flush()).toMatchObject({ ok: true });
        expect(update).not.toHaveBeenCalled();
    }
    expect(await peer.receipt(mutationId)).toMatchObject({ state: "confirmed", mutation: mutationId });
    expect(await peer.get(before.id, { include: { body: true } })).toMatchObject({ body: "Writing" });
});

it("uses the original revision when a delayed dispatch lands between Restore and its new write", async () => {
    const { first, peer, before } = await editors();
    const oldId = uuidv7();
    const checkpoint = { scope: crypto.randomUUID(), importDraft: {
        baseBody: before.body!, baseRevision: before.revision, body: "Writing",
        recovery: { recordId: before.id, baseRevision: before.revision, mutationId: oldId },
    } };
    const { session } = await first.records.open(before.id, { checkpoint });
    await vi.waitFor(() => expect(session.getSnapshot().recovery).toBeNull());
    await session.reviewDraft("mine");
    const submit = first.update.bind(first);
    const update = vi.spyOn(first, "update").mockImplementationOnce(async (...args) => {
        await (await peer.update(before, { body: "Writing", ifRevision: before.revision }, { mutationId: oldId })).confirmed;
        return submit(...args);
    });
    expect(await session.flush()).toMatchObject({ ok: false, problem: { code: "conflict" } });
    const [, changes, options] = update.mock.calls[0]!;
    expect(changes.ifRevision).toBe(before.revision);
    expect(options!.mutationId).not.toBe(oldId);
    expect(await peer.receipt(oldId)).toMatchObject({ state: "confirmed" });
    expect(await first.receipt(options!.mutationId!)).toMatchObject({ state: "rejected" });
    expect(session.getSnapshot()).toMatchObject({ state: "conflict", body: "Writing", remote: { body: "Writing" } });
});
