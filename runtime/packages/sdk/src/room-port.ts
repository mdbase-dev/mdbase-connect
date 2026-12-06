// Producer for one record on the application's existing session. No Yjs on this side.
import type { CborValue } from "./cbor.js";
import type { MdbaseClient } from "./client.js";
import { uuid } from "./codec.js";
import { mdbaseError } from "./errors.js";
import { servesRooms } from "./records/room.js";
import { reserveRoom, roomParams, submitCheckpoint } from "./room/transport.js";
import { schemaToError, WriteRefusal } from "./session.js";
import type { Uuid } from "./wire.js";
import type { Receipt } from "./plain.js";

/** Lend one record's room over the transferred port. Dispose it when the
 * application retires this generation. The original client remains its own. */
export function serveRoomPort(client: MdbaseClient, record: Uuid, port: MessagePort): () => void {
  const session = client.currentSession();
  const params = roomParams(record);
  const off = new Set<() => void>();
  const lifetime = new AbortController();
  let ticket: ReturnType<typeof reserveRoom> | undefined;
  let requested = false, joined = false, closed = false;
  function dispose(error: unknown = mdbaseError("unavailable", "Room port closed.")) {
    if (closed) return;
    closed = true;
    lifetime.abort();
    port.onmessage = port.onmessageerror = null;
    port.removeEventListener("close", disconnected);
    for (const unsubscribe of off) unsubscribe();
    off.clear();
    if (requested && !session.closed) void session.request("room_leave", params).catch(() => {});
    ticket?.release();
    port.postMessage({ type: "closed", problem: schemaToError(error, "room").toProblem() });
    port.close();
  }
  const disconnected = () => dispose();
  off.add(session.onClose(disconnected));
  port.addEventListener("close", disconnected);
  port.onmessageerror = disconnected;
  port.onmessage = async ({ data: m }) => {
    try {
      if (!m || (m.record !== undefined && m.record !== record)) throw mdbaseError("forbidden", "Outside the lent room.");
      if (m.type === "leave") return dispose();
      if (m.type === "join" && !ticket) {
        if (!servesRooms(session.hello)) throw mdbaseError("unavailable", "This replica does not serve rooms.", "not_implemented");
        ticket = reserveRoom(client, record);
        await ticket.previous;
        if (closed) return;
        for (const name of ["room_frame", "room_members", "room_entry", "room_end"]) {
          off.add(session.onPush(name, value => {
            // A push that names no record is not this room's.
            let about: Uuid | undefined;
            try { about = uuid.dec((value as Map<number, CborValue>).get(0)!); } catch { return; }
            if (about === record) port.postMessage({ type: "push", name, value });
          }));
        }
        requested = true;
        const value = await session.request("room_join", params, { signal: lifetime.signal });
        if (!closed) { joined = true; port.postMessage({ type: "joined", record, value }); }
        return;
      }
      if (!joined || session.closed) throw mdbaseError("invalid_request", "Room is not joined.");
      if (m.type === "send" && m.frame instanceof Uint8Array) {
        // A frame is at most once. Session closure separately ends membership.
        void session.request("room_send", roomParams(record, m.frame), { signal: lifetime.signal }).catch(() => {});
        return;
      }
      if (m.type !== "checkpoint" || typeof m.mutation !== "string" || !Array.isArray(m.edits) ||
          typeof m.revision !== "string" || typeof m.base !== "string" || !(m.data instanceof Uint8Array))
        throw mdbaseError("invalid_request", "Invalid room port message.");
      // Construct the operation here: the remote endpoint cannot supply a path,
      // a header change, an operation for another record, or submit options.
      let write;
      try { write = await submitCheckpoint(client, record, m, m.mutation, lifetime.signal); }
      catch (e) {
        if (!closed) port.postMessage({ type: e instanceof WriteRefusal ? "refused" : "unknown", mutation: m.mutation, problem: schemaToError(e, "submit").toProblem() });
        return;
      }
      if (closed) return;
      port.postMessage({ type: "accepted", mutation: m.mutation });
      const settled = (receipt: Receipt) => {
        if (receipt.state === "pending") return;
        unsubscribe();
        off.delete(unsubscribe);
        // Only the settlement of this checkpoint crosses, never the receipt's records.
        port.postMessage({ type: receipt.state, mutation: m.mutation, problem: receipt.problem });
      };
      const unsubscribe = write.onReceipt(settled);
      off.add(unsubscribe);
      settled(write.receipt);
    } catch (error) { dispose(error); }
  };
  return disconnected;
}
