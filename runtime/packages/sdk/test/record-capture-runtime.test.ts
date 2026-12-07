import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mdbaseError } from "../src/errors.js";
import type { RoomEvents, RoomProvider } from "../src/records/room.js";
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

it.each(["restore", "discard"] as const)("handles the original dispatch arriving after the lookup (%s)", async choice => {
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

function localRoom() {
    let events: RoomEvents;
    const room: RoomProvider = { feature: "room-v1", async join() {
        return { status: "live", saved: true, draft: null, text: {}, listen(joined) { events = joined; }, flush: async () => {}, close: () => null };
    } };
    return { room, handBack: () => events.ended({ base: "Original", body: "Original\nMine" }) };
}

it.each(["whole", "fields", "merge"].flatMap(shape =>
    ["original first", "resend first"].map(order => ({ shape, order })),
))("settles one $shape update ($order)", async ({ shape, order }) => {
    const { first, peer, before } = await editors();
    const { room, handBack } = localRoom();
    const { session } = await first.records.open(before.id, shape === "whole" ? {} : { room });
    if (shape === "whole") session.setBody("Whole");
    else {
        await vi.waitFor(() => expect(session.getSnapshot().room?.status).toBe("live"));
        if (shape === "fields") session.patchFrontmatter({ title: "Mine" });
        else {
            handBack();
            await (await peer.update(before, { body: "Original\nPeer" })).confirmed;
        }
    }
    const submit = first.update.bind(first);
    const update = vi.spyOn(first, "update").mockRejectedValueOnce(mdbaseError("unavailable", "dispatch lost"));
    expect(await session.flush()).toMatchObject({ ok: false });
    const [target, changes, options] = update.mock.calls[0]!;
    const mutationId = options!.mutationId!;
    expect(changes.ifRevision).toBe(shape === "whole" ? before.revision : undefined);
    if (shape === "merge") expect(changes.bodyBaseText).toBe("Original");
    const deliver = () => peer.update(target, changes, { ...options, signal: undefined });
    const lookup = vi.spyOn(first, "awaitReceipt");
    update.mockImplementationOnce(async (...args) => {
        await expect(lookup.mock.results[0]!.value).rejects.toMatchObject({ code: "not_found" });
        const early = order === "original first" ? await deliver() : await submit(...args);
        const receipt = await peer.receipt(mutationId);
        const applied = await peer.get(before.id);
        const late = order === "original first" ? await submit(...args) : await deliver();
        expect(late.receipt).toMatchObject(receipt);
        expect(await peer.get(before.id)).toEqual(applied);
        return order === "original first" ? late : early;
    });
    const saved = await session.flush();
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true });
    expect(update.mock.calls.map(([target, changes, options]) => [target, changes, options!.mutationId]))
        .toEqual([[target, changes, mutationId], [target, changes, mutationId]]);
    expect(session.getSnapshot()).toMatchObject({ state: "saved", recovery: null, lastReceipt: { mutation: mutationId, state: "confirmed" } });
    const record = await peer.get(before.id, { include: { body: true } });
    if (shape === "fields") expect(record.frontmatter.title).toBe("Mine");
    expect(record.body).toBe(shape === "whole" ? "Whole" : shape === "fields" ? "Original" : "Original\nPeer\nMine");
    expect(await first.receipt(mutationId)).toEqual(await peer.receipt(mutationId));
});

it("returns the original receipt even if a later submit reuses the ID with different edits", async () => {
    const { first, peer, before } = await editors();
    const mutationId = uuidv7();
    const original = await first.update(before.id, { body: "First" }, { mutationId });
    await original.confirmed;
    const receipt = await peer.receipt(mutationId);
    const applied = await peer.get(before.id);
    const again = await peer.update(before.id, { body: "Different" }, { mutationId });
    expect(again.receipt).toMatchObject(receipt);
    expect(await peer.get(before.id)).toEqual(applied);
    expect(await first.get(before.id, { include: { body: true } })).toMatchObject({ body: "First" });
});

it.each(["confirmed", "refused"])("sends once per drive after repeated loss until %s", async outcome => {
    const { first, peer, before } = await editors();
    const { session } = await first.records.open(before.id);
    const lost = mdbaseError("unavailable", "dispatch lost");
    const update = vi.spyOn(first, "update").mockRejectedValueOnce(lost).mockRejectedValueOnce(lost);
    session.setBody("Mine");
    expect(await session.flush()).toMatchObject({ ok: false });
    const id = session.getSnapshot().recovery!.mutationId;
    expect(await session.flush()).toMatchObject({ ok: false });
    expect(update).toHaveBeenCalledTimes(2);
    if (outcome === "refused") await (await peer.update(before, { body: "Peer" })).confirmed;
    expect(await session.flush()).toMatchObject({ ok: outcome === "confirmed" });
    expect(update.mock.calls.map(([, , options]) => options!.mutationId)).toEqual([id, id, id]);
    expect(await peer.receipt(id)).toMatchObject({ state: outcome === "confirmed" ? "confirmed" : "rejected" });
    expect(session.getSnapshot().recovery).toBeNull();
    await session.flush();
    expect(update).toHaveBeenCalledTimes(3);
});

it.each(["discard", "restore", "resend"])("uses the same checkpoint generation when %s wins", async winner => {
    const { first, peer, before } = await editors();
    const checkpoint = { scope: crypto.randomUUID() };
    const { room, handBack } = localRoom();
    const { session: living } = await first.records.open(before.id, { checkpoint, room });
    await vi.waitFor(() => expect(living.getSnapshot().room?.status).toBe("live"));
    handBack();
    const resend = vi.spyOn(first, "update").mockRejectedValueOnce(mdbaseError("unavailable", "dispatch lost"));
    expect(await living.flush()).toMatchObject({ ok: false });
    const id = living.getSnapshot().recovery!.mutationId;
    let release!: () => void, absent!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const missing = new Promise<void>(resolve => { absent = resolve; });
    const lookup = first.awaitReceipt.bind(first);
    vi.spyOn(first, "awaitReceipt").mockImplementationOnce(async (...args) => {
        try { return await lookup(...args); }
        catch (error) {
            expect(error).toMatchObject({ code: "not_found" });
            absent();
            await held;
            throw error;
        }
    });
    const drive = living.flush();
    await missing;
    const restore = vi.spyOn(peer, "update");
    const { session: reopened } = await peer.records.open(before.id, { checkpoint });
    await vi.waitFor(() => expect(reopened.getSnapshot()).toMatchObject({ recovery: null, checkpoint: { needsReview: true } }));
    if (winner === "resend") {
        release();
        expect(await drive).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(reopened.getSnapshot().remote?.body).toBe("Original\nMine"));
        await expect(reopened.reviewDraft("mine")).rejects.toMatchObject({ code: "conflict" });
        expect(reopened.getSnapshot()).toMatchObject({ recovery: null, checkpoint: { needsReview: true, stored: false } });
        expect(await reopened.flush()).toMatchObject({ ok: false });
        expect(restore).not.toHaveBeenCalled();
        expect(resend.mock.calls.map(([, , options]) => options!.mutationId)).toEqual([id, id]);
    } else {
        await reopened.reviewDraft(winner === "discard" ? "theirs" : "mine");
        expect(await reopened.flush()).toMatchObject({ ok: true });
        release();
        expect(await drive).toMatchObject({ ok: false, problem: { code: "conflict" } });
        expect(living.getSnapshot()).toMatchObject({ recovery: null, state: "conflict", body: "Original\nMine",
            checkpoint: { needsReview: true, stored: false } });
        expect(resend).toHaveBeenCalledTimes(1);
        expect(restore).toHaveBeenCalledTimes(winner === "restore" ? 1 : 0);
        await expect(peer.receipt(id)).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await peer.get(before.id, { include: { body: true } })).body).toBe(winner === "discard" ? "Original" : "Original\nMine");
});

it.each([false, true])("saves later typing only after the replay settles (checkpoint: %s)", async stored => {
    const { first, peer, before } = await editors();
    const { session } = await first.records.open(before.id, {
        checkpoint: stored ? { scope: crypto.randomUUID() } : undefined, requireLive: true,
    });
    const update = vi.spyOn(first, "update").mockRejectedValueOnce(mdbaseError("unavailable", "dispatch lost"));
    session.setBody("First");
    expect(await session.flush()).toMatchObject({ ok: false });
    const original = session.getSnapshot().recovery!.mutationId;
    session.setBody("Later");
    expect(await session.flush()).toMatchObject({ ok: true });
    expect(update.mock.calls.map(([, changes]) => [changes.body, changes.requireLive]))
        .toEqual([["First", true], ["First", true], ["Later", true]]);
    const ids = update.mock.calls.map(([, , options]) => options!.mutationId!);
    expect(ids.slice(0, 2)).toEqual([original, original]);
    expect(ids[2]).not.toBe(original);
    for (const id of [original, ids[2]!]) expect(await peer.receipt(id)).toMatchObject({ mutation: id, state: "confirmed" });
    expect(session.getSnapshot()).toMatchObject({ state: "saved", recovery: null, body: "Later" });
    expect(await peer.get(before.id, { include: { body: true } })).toMatchObject({ body: "Later" });
});
