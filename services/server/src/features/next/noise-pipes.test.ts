import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { expect, it, onTestFinished, vi } from "vitest";
import type { DatabasePool } from "../../database-types.js";
import { LocalRelayBroker, pipeSubject } from "../relay/relay-broker.js";
import type { EgressMeter } from "../usage/egress.js";
import { deviceBindDigest, NEXT_DEVICE_CAPABILITY, NextRelayDevices } from "./devices.js";
import { ed25519RawPublicKey } from "./policy-keys.js";
import { NOISE_PIPE_CAPABILITY, NoisePipes, registerNoisePipeClientRoute } from "./noise-pipes.js";

const cases = JSON.parse(readFileSync(new URL("../../../../../runtime/conformance/relay-grant-refusals.json", import.meta.url), "utf8")) as {
  name: string; reason: string; close_code: number;
}[];

class Socket extends EventEmitter {
  readyState = 1;
  send = vi.fn();
  close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = 3;
    this.emit("close");
  });
}

it.each(cases)("maps the daemon refusal for $name through the broker to the client", async ({ reason, close_code }) => {
  const db = { query: vi.fn(async () => ({ rows: [{ connector_id: "connector", relay_generation: "1", noise_pk: Buffer.alloc(32, 1) }] })) } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const pipes = new NoisePipes(db, broker);
  const device = new Socket();
  const client = new Socket();
  const get = vi.fn();
  registerNoisePipeClientRoute({ get } as unknown as FastifyInstance, { db, broker, egress: { add: vi.fn() } as unknown as EgressMeter });
  const handle = get.mock.calls[0]![2] as (socket: WebSocket) => void;
  try {
    await pipes.attach(device as unknown as WebSocket, "connector", "1", "device");
    handle(client as unknown as WebSocket);
    client.emit("message", Buffer.from(JSON.stringify({
      type: "pipe_auth", access_token: "fixture-token", collection: "collection", grant: "grant",
      device: "device", device_noise_pk: Buffer.alloc(32, 1).toString("hex"),
    })), false);
    await vi.waitFor(() => expect(device.send).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(1));
    const opened = JSON.parse(String(device.send.mock.calls[0]![0])) as { pipe_id: string };
    pipes.handleDeviceClose(device as unknown as WebSocket, { type: "pipe_close", pipe_id: opened.pipe_id, reason });
    await vi.waitFor(() => expect(client.close).toHaveBeenCalledWith(close_code, reason));
    expect(JSON.parse(client.send.mock.calls[1]?.[0] ?? "null")).toEqual({ type: "pipe_close", pipe_id: opened.pipe_id, reason });
    expect(client.send.mock.invocationCallOrder[1]).toBeLessThan(client.close.mock.invocationCallOrder[0]!);
  } finally {
    client.close();
    pipes.close();
    await broker.close();
  }
});

it("tells the daemon when the client leaves, so its session ends", async () => {
  const db = { query: vi.fn(async () => ({ rows: [{ connector_id: "connector", relay_generation: "1", noise_pk: Buffer.alloc(32, 1) }] })) } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const pipes = new NoisePipes(db, broker);
  const device = new Socket();
  const client = new Socket();
  const get = vi.fn();
  registerNoisePipeClientRoute({ get } as unknown as FastifyInstance, { db, broker, egress: { add: vi.fn() } as unknown as EgressMeter });
  const handle = get.mock.calls[0]![2] as (socket: WebSocket) => void;
  try {
    await pipes.attach(device as unknown as WebSocket, "connector", "1", "device");
    handle(client as unknown as WebSocket);
    client.emit("message", Buffer.from(JSON.stringify({
      type: "pipe_auth", access_token: "fixture-token", collection: "collection", grant: "grant",
      device: "device", device_noise_pk: Buffer.alloc(32, 1).toString("hex"),
    })), false);
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(1));
    const opened = JSON.parse(String(device.send.mock.calls[0]![0])) as { pipe_id: string };
    client.close();
    await vi.waitFor(() => expect(device.send).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(device.send.mock.calls[1]![0]))).toEqual({ type: "pipe_close", pipe_id: opened.pipe_id, reason: "client_closed" });
  } finally {
    pipes.close();
    await broker.close();
  }
});

it("counts a pipe's client bytes in each direction under the client's bundle family", async () => {
  const db = { query: vi.fn(async () => ({ rows: [{
    connector_id: "connector", application_family: "bundle:dev.example.notes", relay_generation: "1", noise_pk: Buffer.alloc(32, 1)
  }] })) } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const pipes = new NoisePipes(db, broker);
  const device = new Socket();
  const client = new Socket();
  const add = vi.fn();
  const get = vi.fn();
  registerNoisePipeClientRoute({ get } as unknown as FastifyInstance, { db, broker, egress: { add } as unknown as EgressMeter });
  const handle = get.mock.calls[0]![2] as (socket: WebSocket) => void;
  try {
    await pipes.attach(device as unknown as WebSocket, "connector", "1", "device");
    handle(client as unknown as WebSocket);
    const auth = Buffer.from(JSON.stringify({
      type: "pipe_auth", access_token: "fixture-token", collection: "collection", grant: "grant",
      device: "device", device_noise_pk: Buffer.alloc(32, 1).toString("hex"),
    }));
    client.emit("message", auth, false);
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(1));
    const opened = JSON.parse(String(client.send.mock.calls[0]![0])) as { pipe_id: string };
    // The authentication frame arrives before admission names the application.
    expect(add).toHaveBeenNthCalledWith(1, "ws", "pipe.client_to_device.received", auth.length, "");
    expect(add).toHaveBeenNthCalledWith(2, "ws", "pipe.device_to_client.sent",
      Buffer.byteLength(String(client.send.mock.calls[0]![0])), "bundle:dev.example.notes");

    client.emit("message", Buffer.alloc(300), true);
    await vi.waitFor(() => expect(device.send).toHaveBeenCalledTimes(2));
    expect(add).toHaveBeenLastCalledWith("ws", "pipe.client_to_device.received", 300, "bundle:dev.example.notes");

    const id = Buffer.from(opened.pipe_id.replaceAll("-", ""), "hex");
    pipes.handleDeviceBinary(device as unknown as WebSocket, Buffer.concat([Buffer.from("MDBN"), id, Buffer.alloc(5_000)]));
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(2));
    expect(add).toHaveBeenLastCalledWith("ws", "pipe.device_to_client.sent", 5_000, "bundle:dev.example.notes");
  } finally {
    client.close();
    pipes.close();
    await broker.close();
  }
});

function relayDevice() {
  const connector = randomUUID();
  const id = randomUUID();
  const { privateKey } = generateKeyPairSync("ed25519");
  const query = vi.fn(async () => ({ rows: [{ sign_pk: Buffer.from(ed25519RawPublicKey(privateKey)) }] }));
  const db = { query } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const pipes = new NoisePipes(db, broker);
  onTestFinished(async () => {
    pipes.close();
    await broker.close();
  });
  const devices = new NextRelayDevices(db, pipes);
  const device = new Socket();
  const socket = device as unknown as WebSocket;
  const nonce = devices.welcome(socket, [NEXT_DEVICE_CAPABILITY, NOISE_PIPE_CAPABILITY]).device_nonce!;
  const sig = sign(null, deviceBindDigest(connector, "1", Buffer.from(nonce, "hex")), privateKey).toString("hex");
  const bind = (signature = sig) => devices.handleMessage(socket, connector, "1", { type: "device_bind", device_id: id, sig: signature });
  return { bind, broker, device, devices, id, pipes, query, socket };
}

it("owns one subscription across overlapping device binds and releases it on disconnect", async () => {
  const { bind, broker, device, devices, id, pipes, query, socket } = relayDevice();
  const subscribe = vi.spyOn(broker, "subscribePipe");
  // Both handlers start in the same turn, before the first lookup resumes.
  await Promise.all([bind(), bind()]);
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledTimes(1);
  expect(devices.boundDevice(socket)).toBe(id);
  expect(pipes.isBound(socket, "1", id)).toBe(true);
  expect(device.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
    { type: "device_bind_failed", reason: "already_bound" },
    { type: "device_bound", device_id: id, noise_pipes: true }
  ]);
  const close = vi.spyOn(await subscribe.mock.results[0]!.value, "close");
  device.close();
  expect(devices.boundDevice(socket)).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(1);
  expect(pipes.stats().sockets).toBe(0);
});

it("refuses a second bind while the first is still subscribing", async () => {
  const { bind, broker, device, devices, id, socket } = relayDevice();
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const subscribe = vi.spyOn(broker, "subscribePipe").mockImplementationOnce(async () => {
    await held;
    return { close: async () => {} };
  });
  const first = bind();
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
  expect(devices.boundDevice(socket)).toBeUndefined();
  await bind();
  finish();
  await first;
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(device.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
    { type: "device_bind_failed", reason: "already_bound" },
    { type: "device_bound", device_id: id, noise_pipes: true }
  ]);
});

it("allows a verified retry after a bad signature and a failed subscription", async () => {
  const { bind, broker, device, devices, id, pipes, socket } = relayDevice();
  const subscribe = vi.spyOn(broker, "subscribePipe").mockRejectedValueOnce(new Error("offline"));
  await bind("00".repeat(64));
  expect(subscribe).not.toHaveBeenCalled();
  expect(device.send).toHaveBeenCalledWith(JSON.stringify({ type: "device_bind_failed", reason: "unknown_device_or_signature" }));
  await expect(bind()).rejects.toThrow("offline");
  expect(devices.boundDevice(socket)).toBeUndefined();
  expect(pipes.stats().sockets).toBe(0);
  await bind();
  expect(devices.boundDevice(socket)).toBe(id);
  expect(pipes.isBound(socket, "1", id)).toBe(true);
  expect(device.send).toHaveBeenCalledTimes(2);
});

it("does not commit a device that disconnects during subscription", async () => {
  const { bind, broker, device, devices, pipes, socket } = relayDevice();
  const close = vi.fn(async () => {});
  vi.spyOn(broker, "subscribePipe").mockImplementationOnce(async () => {
    device.close();
    return { close };
  });
  await bind();
  expect(close).toHaveBeenCalledTimes(1);
  expect(devices.boundDevice(socket)).toBeUndefined();
  expect(device.send).not.toHaveBeenCalled();
  expect(pipes.stats().sockets).toBe(0);
});

it("never overwrites a subscription installed by a concurrent attach", async () => {
  const { broker, device, pipes, socket } = relayDevice();
  const first = vi.fn(async () => {});
  const second = vi.fn(async () => {});
  vi.spyOn(broker, "subscribePipe").mockResolvedValueOnce({ close: first }).mockResolvedValueOnce({ close: second });
  await Promise.all(["first", "second"].map(id => pipes.attach(socket, "connector", "1", id)));
  expect(second).toHaveBeenCalledTimes(1);
  expect(pipes.isBound(socket, "1", "first")).toBe(true);
  device.close();
  expect(first).toHaveBeenCalledTimes(1);
});

it("keeps nothing for a daemon socket that closed while its bind was subscribing", async () => {
  const db = { query: vi.fn() } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const device = new Socket();
  const subscribed: Array<{ subject: string; close: ReturnType<typeof vi.fn> }> = [];
  const subscribePipe = broker.subscribePipe.bind(broker);
  broker.subscribePipe = async (subject, handle) => {
    const binding = await subscribePipe(subject, handle);
    // The daemon drops its relay socket before the subscription resolves.
    device.close();
    const close = vi.fn(() => binding.close());
    subscribed.push({ subject, close });
    return { close };
  };
  const pipes = new NoisePipes(db, broker);
  try {
    await pipes.attach(device as unknown as WebSocket, "connector", "1", "device");
    expect(subscribed).toHaveLength(1);
    expect(subscribed[0]!.close).toHaveBeenCalledTimes(1);
    expect(pipes.isBound(device as unknown as WebSocket, "1", "device")).toBe(false);
    // A later attach for the same (closed) socket is not refused as a duplicate
    // of a retained entry; it is dropped the same way.
    await pipes.attach(device as unknown as WebSocket, "connector", "1", "device");
    expect(subscribed).toHaveLength(2);
    expect(subscribed[1]!.close).toHaveBeenCalledTimes(1);
  } finally {
    pipes.close();
    await broker.close();
  }
});

it("closes a pipe's subscription when the daemon socket detaches while it is subscribing", async () => {
  const pipeId = "00000000-0000-4000-8000-000000000001";
  const db = { query: vi.fn(async () => ({ rows: [{ relay_generation: "1", noise_pk: Buffer.alloc(32, 1) }] })) } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const device = new Socket();
  const inbound: Array<ReturnType<typeof vi.fn>> = [];
  const subscribePipe = broker.subscribePipe.bind(broker);
  broker.subscribePipe = async (subject, handle) => {
    const binding = await subscribePipe(subject, handle);
    if (subject !== pipeSubject(pipeId, "device")) return binding;
    // The daemon drops its relay socket before the pipe's subscription resolves.
    device.close();
    const close = vi.fn(() => binding.close());
    inbound.push(close);
    return { close };
  };
  const pipes = new NoisePipes(db, broker);
  const toClient: string[] = [];
  await broker.subscribePipe(pipeSubject(pipeId, "client"), (data) => {
    toClient.push(Buffer.from(data).toString("utf8"));
  });
  try {
    await pipes.attach(device as unknown as WebSocket, "connector", "1", "device");
    await broker.publishPipe(pipeSubject("open", "connector", "1"), Buffer.from(JSON.stringify({
      pipe_id: pipeId, collection_id: "collection", grant_id: "grant",
      device_id: "device", device_noise_pk: Buffer.alloc(32, 1).toString("hex")
    })));
    await vi.waitFor(() => expect(toClient).toEqual(["\u0002connector_offline"]));
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toHaveBeenCalledTimes(1);
    expect(device.send).not.toHaveBeenCalled();
    expect(pipes.stats()).toEqual({ sockets: 0, pipes: 0, max_socket_buffered_bytes: 0 });
    // Only the client's own subscription is left on the broker.
    expect(broker.stats()).toEqual({ bindings: 0, pipe_subjects: 1 });
  } finally {
    pipes.close();
    await broker.close();
  }
});

it("counts bound sockets, their pipes and the largest socket send backlog", async () => {
  const db = { query: vi.fn(async () => ({ rows: [{ relay_generation: "1", noise_pk: Buffer.alloc(32, 1) }] })) } as unknown as DatabasePool;
  const broker = new LocalRelayBroker();
  const pipes = new NoisePipes(db, broker);
  const first = Object.assign(new Socket(), { bufferedAmount: 512 });
  const second = Object.assign(new Socket(), { bufferedAmount: 2048 });
  try {
    await pipes.attach(first as unknown as WebSocket, "connector", "1", "device");
    await pipes.attach(second as unknown as WebSocket, "other", "1", "device");
    await broker.publishPipe(pipeSubject("open", "connector", "1"), Buffer.from(JSON.stringify({
      pipe_id: "00000000-0000-4000-8000-000000000002", collection_id: "collection", grant_id: "grant",
      device_id: "device", device_noise_pk: Buffer.alloc(32, 1).toString("hex")
    })));
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledTimes(1));
    expect(pipes.stats()).toEqual({ sockets: 2, pipes: 1, max_socket_buffered_bytes: 2048 });
  } finally {
    pipes.close();
    await broker.close();
  }
});
