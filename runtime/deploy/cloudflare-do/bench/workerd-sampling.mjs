import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import WebSocket from "ws";

export function workerPid() {
  const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
  const workers = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
  assert.equal(workers.length, 1);
  return workers[0];
}

export function cpuMs(pid) {
  let ns = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      ns += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, "utf8").split(" ")[0]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return ns / 1e6;
}

export async function inspector(mf, name) {
  const url = await mf.getInspectorURL();
  url.protocol = "http:";
  const targets = await (await fetch(new URL("/json/list", url))).json();
  const socket = new WebSocket(targets.find(t => t.id === `core:user:${name}`).webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  return {
    async command(method, params = {}) {
      socket.send(JSON.stringify({ id: ++id, method, params }));
      for (;;) {
        const [message] = await once(socket, "message");
        const response = JSON.parse(message);
        if (response.id !== id) continue;
        assert.ok(!response.error, JSON.stringify(response.error));
        return response.result;
      }
    },
    close() { socket.terminate(); },
  };
}

const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
export const report = (n, arm, runs) => {
  const summary = Object.fromEntries(Object.keys(runs[0]).map(key => [key,
    [quantile(runs.map(run => run[key]), 0.5), quantile(runs.map(run => run[key]), 0.95)]]));
  console.log(JSON.stringify({ n, arm, pairs: runs.length, ...summary }));
};
export const heapBytes = node => node.selfSize + node.children.reduce((sum, child) => sum + heapBytes(child), 0);
export const arms = pair => pair % 2 ? ["patch", "base"] : ["base", "patch"];
