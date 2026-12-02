// Shared by the record session room tests: a MemoryReplica with one seeded
// record, clients on it, and what the tests read from a lease.
import { afterEach, expect, vi } from "vitest";
import type * as Y from "yjs";
import type { MdbaseClient, RecordLease } from "../src/index.js";
import { liveRooms, roomText } from "../src/room/index.js";
import { MemoryReplica, type MemoryReplicaOptions } from "../src/testing/index.js";

export const clients: MdbaseClient[] = [];
export const leases: RecordLease[] = [];
afterEach(() => {
    for (const lease of leases.splice(0)) lease.release();
    for (const client of clients.splice(0)) client.close();
    vi.restoreAllMocks();
});

export const BODY = "First line\nSecond line\n";

export async function fixture(options: MemoryReplicaOptions = {}) {
    const replica = new MemoryReplica({ confirmDelayMs: 0, ...options });
    const record = replica.seed({ path: "notes/shared.md", body: BODY, frontmatter: { title: "Shared", status: "draft" } });
    const client = async (o: Parameters<MemoryReplica["client"]>[0] = {}): Promise<MdbaseClient> => {
        const c = await replica.client(o);
        clients.push(c);
        return c;
    };
    /** Open the record with a room and wait until the room has its text. */
    const open = async (c: MdbaseClient, o: Parameters<MdbaseClient["records"]["open"]>[1] = {}): Promise<RecordLease> => {
        const lease = await c.records.open(record.id, { autosave: false, room: liveRooms, ...o });
        leases.push(lease);
        await live(lease);
        return lease;
    };
    /** The record as the replica holds it. */
    const stored = () => replica.allRecords.find((r) => r.id === record.id)!;
    return { replica, record, client, open, stored };
}

export const snap = (lease: RecordLease) => lease.session.getSnapshot();
export const text = (lease: RecordLease): Y.Text => {
    const t = roomText(snap(lease));
    if (!t) throw new Error("the session has no room text");
    return t;
};
export const live = (lease: RecordLease) => vi.waitFor(() => expect(snap(lease).room?.status).toBe("live"));
export const shows = (lease: RecordLease, body: string) => vi.waitFor(() => expect(text(lease).toString()).toBe(body));
export const saved = (lease: RecordLease, body: string) =>
    vi.waitFor(() => expect(snap(lease)).toMatchObject({ state: "saved", dirty: false, body }));
