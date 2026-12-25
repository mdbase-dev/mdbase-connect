import { toHex } from "../../src/cbor.js";
import { uuidToBytes } from "../../src/codec.js";
import { clientPrologue, generateKeyPair } from "../../src/transport/noise.js";
import type { MessageCarrier, WebSocketLike } from "../../src/transport/noise-session.js";
import type { Connector } from "../../src/transport/port.js";
import { relayConnector } from "../../src/transport/relay.js";
import { serveNoise } from "../../src/testing/noise-server.js";
import { uuidv7 } from "../../src/values.js";

/** A pair of fake WebSockets: the client end and a server-side carrier. */
export function fakeWebSocket(onServer: (c: MessageCarrier) => void): (url: string) => WebSocketLike {
  return () => {
    const ws: WebSocketLike = {
      binaryType: "blob",
      readyState: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (d) => queueMicrotask(() => server.onmessage?.((d as Uint8Array).slice())),
      close: () => {
        queueMicrotask(() => {
          ws.onclose?.({ code: 1000 });
          server.onclose?.();
        });
      },
    };
    const server: MessageCarrier = {
      onmessage: null,
      onclose: null,
      send: (m) => queueMicrotask(() => ws.onmessage?.({ data: m.slice().buffer })),
      close: () => queueMicrotask(() => ws.onclose?.({ code: 1000 })),
    };
    onServer(server);
    queueMicrotask(() => ws.onopen?.({}));
    return ws;
  };
}

/** The app's approved relay route, served in process with the SDK's Noise peer. */
export function approvedRelay(collection: string, grant: string, producer: Connector) {
  const device = uuidv7(), replicaKey = generateKeyPair(), clientKey = generateKeyPair();
  const prologue = clientPrologue(uuidToBytes(collection), uuidToBytes(grant), uuidToBytes(device));
  const webSocket = fakeWebSocket(carrier => serveNoise(carrier, producer, {
    staticKey: replicaKey, prologue, authorize: k => toHex(k) === toHex(clientKey.publicKey),
  }));
  return relayConnector({collection, grant, staticKey: clientKey, webSocket,
    resolveRoute: async () => ({url: "wss://relay.test/s/1", targetDevice: device, noisePublicKey: replicaKey.publicKey}),
  });
}
