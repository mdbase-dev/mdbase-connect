import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const MINIMUM_WS = [8, 23, 0] as const;

function wsVersionFrom(resolveFrom: string): number[] {
  const require = createRequire(resolveFrom);
  const { version } = require("ws/package.json") as { version: string };
  return version.split(".").map(Number);
}

function atLeast(version: number[], minimum: readonly number[]): boolean {
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i] !== minimum[i]) return (version[i] ?? 0) > minimum[i];
  }
  return true;
}

describe("ws dependency", () => {
  it("the server and @fastify/websocket both load ws 8.23.0 or later", () => {
    const fastifyWebsocket = createRequire(import.meta.url).resolve("@fastify/websocket");
    for (const from of [import.meta.url, fastifyWebsocket]) {
      const version = wsVersionFrom(from);
      expect(atLeast(version, MINIMUM_WS), `ws ${version.join(".")} from ${from}`).toBe(true);
    }
  });
});
