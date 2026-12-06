import type { CborValue } from "../cbor.js";
import { MdbaseError, mdbaseError } from "../errors.js";
import { WriteRefusal } from "../session.js";
import type { Uuid } from "../wire.js";
import type { Checkpoint, Settlement } from "./transport.js";

function waiting<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const taken = new WeakSet<MessagePort>();
export function openRoomPort(port: MessagePort, ended: () => void) {
  if (taken.has(port)) throw mdbaseError("invalid_request", "Room port already taken.");
  taken.add(port);
  const joined = waiting<{ record: Uuid; value: CborValue }>();
  const listeners = new Map<string, (value: CborValue) => void>();
  const early: { name: string; value: CborValue }[] = [];
  const writes = new Map<Uuid, { accepted: ReturnType<typeof waiting<Settlement>>; settled: ReturnType<typeof waiting<void>>; state: string }>();
  let closed = false, listening = false;
  const stop = (error: unknown) => {
    if (closed) return;
    closed = true;
    port.onmessage = port.onmessageerror = null;
    port.removeEventListener("close", disconnected);
    port.close();
    joined.reject(error);
    for (const [mutationId, w] of writes) {
      const unknown = new MdbaseError(mdbaseError("outcome_unknown", "Room port closed with a checkpoint outstanding.").toProblem(), { mutationId });
      w.accepted.reject(unknown); w.settled.reject(unknown);
    }
    writes.clear(); listeners.clear(); early.length = 0;
    ended();
  };
  const disconnected = () => stop(mdbaseError("unavailable", "Room port closed."));
  port.addEventListener("close", disconnected);
  port.onmessageerror = disconnected;
  port.onmessage = ({ data: m }) => {
    if (m.type === "closed") return stop(new MdbaseError(m.problem));
    if (m.type === "joined") return joined.resolve(m);
    if (m.type === "push") {
      if (listening) listeners.get(m.name)?.(m.value); else early.push(m);
      return;
    }
    const w = writes.get(m.mutation);
    if (!w) return;
    if (m.type === "accepted") {
      w.accepted.resolve({ get state() { return w.state; }, confirmed: w.settled.promise });
      return;
    }
    writes.delete(m.mutation);
    w.state = m.type;
    if (m.type === "confirmed") return w.settled.resolve();
    const problem = m.problem ?? mdbaseError(m.type === "unknown" ? "outcome_unknown" : "internal", "Room checkpoint " + m.type).toProblem();
    const error = new MdbaseError(problem, { mutationId: m.mutation });
    w.accepted.reject(m.type === "refused" ? new WriteRefusal(error, { mutationId: m.mutation }) : error);
    w.settled.reject(error);
  };
  port.postMessage({ type: "join" });
  return {
    join: joined.promise,
    listen: (name: string, cb: (value: CborValue) => void) => { listeners.set(name, cb); },
    drain() { listening = true; for (const m of early.splice(0)) listeners.get(m.name)?.(m.value); },
    send(frame: Uint8Array) { if (!closed) port.postMessage({ type: "send", frame }); },
    leave() { if (!closed) port.postMessage({ type: "leave" }); },
    close: disconnected,
    submit(checkpoint: Checkpoint, mutation: Uuid) {
      if (closed) return Promise.reject(new WriteRefusal(mdbaseError("unavailable", "Room port closed."), { mutationId: mutation }));
      const accepted = waiting<Settlement>(), settled = waiting<void>();
      void settled.promise.catch(() => {});
      writes.set(mutation, { accepted, settled, state: "pending" });
      port.postMessage({ type: "checkpoint", ...checkpoint, mutation });
      return accepted.promise;
    },
  };
}
