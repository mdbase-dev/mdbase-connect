// Shared by the direct room and the application-owned port. This side has no Yjs.
import type { MdbaseClient } from "../client.js";
import { uuid } from "../codec.js";
import type { CborValue } from "../cbor.js";
import type { BodyEdit, Uuid } from "../wire.js";

export interface Checkpoint { edits: BodyEdit[]; base: string; revision: string; data: Uint8Array }
export interface Settlement { readonly state: string; confirmed: Promise<unknown> }

export interface RoomTransport {
  send(frame: Uint8Array): void;
  leave(): void;
  submit(checkpoint: Checkpoint, mutation: Uuid): Promise<Settlement>;
}

export function roomParams(record: Uuid, frame?: Uint8Array) {
  const params = new Map<number, CborValue>([[0, uuid.enc(record)]]);
  if (frame) params.set(1, frame);
  return params;
}

export function submitCheckpoint(client: MdbaseClient, record: Uuid, c: Checkpoint, mutation: Uuid, signal?: AbortSignal) {
  return client.submit([{ kind: "update", id: record, bodyEdits: c.edits, bodyBase: c.base, ifRevision: c.revision }],
    { mutationId: mutation, room: c.data, signal });
}

// All consumers of one original client share the same per-record membership queue.
const queues = new WeakMap<MdbaseClient, Map<Uuid, Promise<void>>>();
export function reserveRoom(client: MdbaseClient, record: Uuid) {
  const queue = queues.get(client) ?? new Map<Uuid, Promise<void>>();
  queues.set(client, queue);
  const previous = queue.get(record);
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  // Disposing a waiter must not allow its successor to pass an earlier owner.
  const tail = previous ? previous.then(() => done) : done;
  queue.set(record, tail);
  void tail.then(() => { if (queue.get(record) === tail) queue.delete(record); });
  return { previous, release };
}
