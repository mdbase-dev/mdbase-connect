import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

export const seeds = [0x13579bdf, 0x2468ace0, 0xa5a5a5a5, 0xc0ffee];
export function random(seed) {
  return (limit) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
}

export function loadMain(bundle, modules = {}, globals = {}) {
  const url = new URL(`../../dist/main/${bundle}.js`, import.meta.url);
  const filename = fileURLToPath(url);
  const require = createRequire(url);
  const module = { exports: {} };
  const bindings = {
    require: (name) => Object.hasOwn(modules, name) ? modules[name] : require(name),
    module,
    exports: module.exports,
    __dirname: dirname(filename),
    __filename: filename,
    ...globals
  };
  compileFunction(readFileSync(filename, "utf8"), Object.keys(bindings), { filename })(...Object.values(bindings));
  return module.exports;
}

export function fakeClock() {
  const pending = new Map();
  const schedule = (callback, ms) => {
    const timer = { unref() {} };
    pending.set(timer, { callback, ms });
    return timer;
  };
  return {
    globals: {
      setTimeout: schedule,
      setInterval: schedule,
      clearTimeout: (timer) => pending.delete(timer)
    },
    get delays() { return [...pending.values()].map(({ ms }) => ms); },
    fire(ms) {
      const entry = [...pending].find(([, timer]) => timer.ms === ms);
      assert.ok(entry, `expected a ${ms}ms timer; pending: ${this.delays}`);
      const [timer, { callback }] = entry;
      pending.delete(timer);
      callback();
    }
  };
}

const { encodeFrame } = createRequire(import.meta.url)("../../dist/main/daemon-client.js");

// The real control client still frames, multiplexes and dispatches every request.
export function fakeControl(onRequest) {
  const sockets = new Set();
  const net = {
    createConnection() {
      const socket = new EventEmitter();
      sockets.add(socket);
      socket.destroy = () => {
        if (sockets.delete(socket)) socket.emit("close");
      };
      socket.end = socket.destroy;
      socket.deliver = (frame) => {
        if (sockets.has(socket)) socket.emit("data", encodeFrame(frame));
      };
      socket.write = (bytes) => {
        const request = JSON.parse(bytes.subarray(4).toString());
        onRequest(request, (result) => socket.deliver({ v: 1, id: request.id, result }));
      };
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    }
  };
  return {
    net,
    get count() { return sockets.size; },
    crash() { for (const socket of sockets) socket.destroy(); },
    push(status) {
      for (const socket of sockets) socket.deliver({ v: 1, push: "status", payload: status });
    }
  };
}

export const readiness = { ready: true, binary_version: "0.2.0", schema_version: 1, control_protocol: 1 };
export const status = { readiness, account: { signed_in: false, online: true }, collections: [] };
export const endpoint = { kind: "unix", path: "/unused/control.sock" };
