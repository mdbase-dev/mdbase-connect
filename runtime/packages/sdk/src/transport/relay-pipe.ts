/**
 * The relay's Noise pipe for thin clients (Connect `GET /v1/next/relay/client`,
 * Connect #596):
 *
 * 1. Open the WebSocket. Browsers can't set headers, so the first **text** frame is
 *    `{type: "pipe_auth", access_token, collection, grant, device, device_noise_pk}`.
 * 2. Wait for `{type: "pipe_opened", pipe_id}` before sending any binary frame.
 * 3. Binary frames then carry the §12.3 stream: `u32be(len) ‖ Noise message`, at most
 *    65,539 bytes per frame. The relay forwards them opaquely. Authorization is the
 *    replica's (Noise IK with the grant's `client_pk`); relay admission is a filter.
 * 4. `{type: "pipe_close", pipe_id, reason}` or a close code ends the pipe.
 *
 * Close codes → the 15 codes: 4401 → `unauthenticated`; 4403 (`grant_inactive`) →
 * `forbidden`; 4404 (`connector_offline`: no bound daemon) → `unavailable` /
 * `no_device_online`; 4429 (`connector_busy`) → `rate_limited`; 4000 with
 * `device_key_mismatch` → `unauthenticated` (the routed key isn't the device's; never
 * retried blindly); other 4000 reasons → `unavailable` with that reason.
 */
import { LOCAL_APPLICATION_BUILD, localApplicationWebSocketUrl } from "../local-build.js";
import { mdbaseError, MdbaseError, type ErrorCode } from "../errors.js";
import type { JsonObject } from "../plain.js";
import { relayCloseDiagnostic } from "./relay-close.js";
import { toHex } from "../cbor.js";
import type { MessageCarrier, WebSocketFactory, WebSocketLike } from "./noise-session.js";

export interface PipeAuth {
  /** The app's Connect access token. */
  accessToken: string;
  /** The relay's (Connect's local) collection ID. */
  collection: string;
  grant: string;
  /** Target device and its Noise key, as the routing endpoint returned them. */
  device: string;
  devicePublicKey: Uint8Array;
}

/** Max binary frame: u32be length + one Noise message. */
const MAX_PIPE_FRAME = 4 + 65535;

const CLOSE_REASONS = new Set("unauthenticated grant_inactive token_expired connector_offline connector_busy device_mismatch device_key_mismatch closed client_closed handshake_timeout idle lifetime frame_too_large invalid_frame not_served relay_closing authorization_unavailable grant_revoked grant_lease_expired grant_pending_approval grant_revoked_on_device unknown_grant".split(" "));

const PIPE_CLOSE_CODES: Readonly<Record<string, number>> = Object.assign(Object.create(null) as Record<string, number>, {
  unauthenticated: 4401,
  grant_inactive: 4403,
  grant_revoked_on_device: 4403,
  grant_pending_approval: 4403,
  unknown_grant: 4403,
  connector_offline: 4404,
  connector_busy: 4429,
});

function pipeCloseCode(reason?: string): number {
  return typeof reason === "string" && Object.hasOwn(PIPE_CLOSE_CODES, reason) ? PIPE_CLOSE_CODES[reason]! : 4000;
}

export function pipeCloseError(code?: number, reason?: string): MdbaseError {
  // Only fixed protocol reasons survive: arbitrary close text can contain secrets.
  const r = typeof reason === "string" && CLOSE_REASONS.has(reason) ? reason : undefined;
  const close = relayCloseDiagnostic(code);
  const details: JsonObject = { relayCloseCode: close.closeCode, relayCloseClass: close.closeClass };
  const error = (c: ErrorCode, message: string, why: string, retryAfterMs?: number) =>
    mdbaseError(c, message, { reason: why, details, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  switch (close.closeCode) {
    case 4401:
      return error("unauthenticated", r ?? "relay: unauthenticated", "relay_unauthenticated");
    case 4403:
      return error("forbidden", r ?? "relay: grant inactive", r ?? "grant_inactive");
    case 4404:
      if (r) details.relay = r;
      return error("unavailable", "no device of this collection is online", "no_device_online");
    case 4429:
      return error("rate_limited", r ?? "relay: busy", r ?? "connector_busy", 5000);
    case 4000:
      if (r === "grant_lease_expired") return error("unavailable", "grant lease expired", r, 1000);
      if (r === "token_expired") return error("unavailable", "relay access token expired", r);
      if (r === "device_key_mismatch") return error("unauthenticated", "relay: the routed key is not the device's", r);
      return error("unavailable", `relay closed the pipe: ${r ?? "unknown"}`, r ?? "pipe_closed");
    default:
      return error("unavailable", `relay connection closed${close.closeCode === null ? "" : ` (${close.closeCode})`}`, "relay_closed");
  }
}

function defaultWs(url: string): WebSocketLike {
  const Ws = (globalThis as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
  if (!Ws) throw mdbaseError("unavailable", "no WebSocket implementation; pass webSocket");
  return new Ws(url);
}

/** Open a relay pipe and return a carrier of whole Noise messages. */
export function relayPipeCarrier(
  url: string,
  auth: PipeAuth,
  factory: WebSocketFactory = defaultWs,
  signal?: AbortSignal,
): Promise<MessageCarrier> {
  // The access token travels in the first frame: never over plaintext.
  let scheme = "";
  try {
    scheme = new URL(url).protocol;
  } catch {
    return Promise.reject(mdbaseError("invalid_request", `invalid relay URL ${url}`, "relay_url"));
  }
  if (scheme !== "wss:" && !(LOCAL_APPLICATION_BUILD && localApplicationWebSocketUrl(url))) {
    return Promise.reject(mdbaseError("invalid_request", "relay pipes require wss:", "relay_insecure"));
  }
  if (!auth.grant) {
    return Promise.reject(mdbaseError("invalid_request", "relay pipes require a grant", "grant_required"));
  }
  return new Promise((resolve, reject) => {
    let ws: WebSocketLike;
    try {
      ws = factory(url);
    } catch (e) {
      reject(mdbaseError("unavailable", `cannot open ${url}: ${String(e)}`));
      return;
    }
    ws.binaryType = "arraybuffer";
    let opened = false;
    let terminal: MdbaseError | undefined;
    let buf = new Uint8Array(0);
    // Handlers live in variables behind accessors, not as `onmessage: null` in the
    // literal: the carrier leaves only through resolve(), and Rollup would decide
    // those properties stay null and delete the calls below, dropping every relay message.
    let onmessage: MessageCarrier["onmessage"] = null;
    let onclose: MessageCarrier["onclose"] = null;
    const carrier: MessageCarrier = {
      get onmessage() {
        return onmessage;
      },
      set onmessage(f) {
        onmessage = f;
      },
      get onclose() {
        return onclose;
      },
      set onclose(f) {
        onclose = f;
        if (f && terminal) f(terminal);
      },
      send(m) {
        if (terminal) throw terminal;
        if (m.length > 65535) throw mdbaseError("too_large", "Noise message over 65535 bytes");
        const f = new Uint8Array(4 + m.length);
        new DataView(f.buffer).setUint32(0, m.length);
        f.set(m, 4);
        ws.send(f);
      },
      close() {
        try {
          ws.close(1000);
        } catch {
          // closed
        }
      },
    };
    const fail = (e: MdbaseError) => {
      if (terminal) return;
      terminal = e;
      if (!opened) {
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      } else onclose?.(e);
    };
    const onAbort = () => {
      ws.close();
      fail(mdbaseError("cancelled", "connect aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.onopen = () => {
      // A text frame: the credential never goes in the URL.
      ws.send(
        JSON.stringify({
          type: "pipe_auth",
          access_token: auth.accessToken,
          collection: auth.collection,
          grant: auth.grant,
          device: auth.device,
          device_noise_pk: toHex(auth.devicePublicKey),
        }),
      );
    };
    ws.onmessage = (ev) => {
      if (terminal) return;
      const d = ev.data;
      if (typeof d === "string") {
        let msg: { type?: string; reason?: string };
        try {
          msg = JSON.parse(d) as typeof msg;
        } catch {
          return;
        }
        if (msg.type === "pipe_opened" && !opened) {
          opened = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(carrier);
        } else if (msg.type === "pipe_close") {
          fail(pipeCloseError(pipeCloseCode(msg.reason), msg.reason));
          ws.close();
        }
        return;
      }
      if (!opened) return; // binary before pipe_opened: not part of the protocol
      const chunk =
        d instanceof ArrayBuffer
          ? new Uint8Array(d)
          : ArrayBuffer.isView(d)
            ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
            : null;
      if (!chunk) return;
      if (chunk.length > MAX_PIPE_FRAME) {
        ws.close();
        fail(mdbaseError("too_large", "relay frame over the limit"));
        return;
      }
      // Tolerate a relay that re-chunks: parse u32be-prefixed messages from a stream.
      const b = new Uint8Array(buf.length + chunk.length);
      b.set(buf);
      b.set(chunk, buf.length);
      let off = 0;
      while (b.length - off >= 4) {
        const len = new DataView(b.buffer, b.byteOffset + off, 4).getUint32(0);
        if (len > 65535) {
          ws.close();
          fail(mdbaseError("internal", "relay sent an oversized Noise message"));
          return;
        }
        if (b.length - off - 4 < len) break;
        onmessage?.(b.slice(off + 4, off + 4 + len));
        off += 4 + len;
      }
      buf = b.slice(off);
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => fail(pipeCloseError(ev.code, ev.reason));
  });
}
