import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import type { DatabasePool } from "../../database-types.js";
import { LocalRelayBroker, pipeSubject } from "../relay/relay-broker.js";
import type { EgressMeter } from "../usage/egress.js";
import { NoisePipes, registerNoisePipeClientRoute } from "./noise-pipes.js";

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
