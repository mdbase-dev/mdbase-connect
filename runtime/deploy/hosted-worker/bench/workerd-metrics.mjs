import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import WebSocket from "ws";

export function cpuClock() {
  const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
  const workers = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
  assert.equal(workers.length, 1);
  const tasks = `/proc/${workers[0]}/task`;
  return () => readdirSync(tasks).reduce((ms, tid) => {
    try { return ms + Number(readFileSync(`${tasks}/${tid}/schedstat`, "utf8").split(" ")[0]) / 1e6; }
    catch (err) { if (err.code === "ENOENT") return ms; throw err; }
  }, 0);
}

export async function profiler(mf, name) {
  const url = await mf.getInspectorURL();
  url.protocol = "http:";
  const targets = await (await fetch(new URL("/json/list", url))).json();
  const target = targets.find(t => t.id === "core:user:" + name);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  return { close: () => socket.terminate(), async command(method, params = {}) {
    socket.send(JSON.stringify({ id: ++id, method, params }));
    for (;;) {
      const [message] = await once(socket, "message");
      const reply = JSON.parse(message);
      if (reply.id !== id) continue;
      assert.ok(!reply.error, JSON.stringify(reply.error));
      return reply.result;
    }
  } };
}

export const arms = ["before", "after"];
export const order = i => i % 2 ? ["after", "before"] : arms;
export const quantile = (values, p) => [...values].sort((a, b) => a-b)[Math.ceil(p * values.length) - 1];
export const allocated = node => node.children.reduce((n, child) => n + allocated(child), node.selfSize);
