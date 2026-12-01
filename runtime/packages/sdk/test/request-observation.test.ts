import { afterEach, expect, it, vi } from "vitest";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { diagnosticVersion } from "../src/application/request-observation.js";
import { clientFrame } from "../src/wire.js";
import pkg from "../package.json" with { type: "json" };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("emits a fixed diagnostic for a silent original request without retaining page history", async () => {
  const base = new MemoryReplica().connector();
  const client = await connect({app: {name: "private-name/path", version: "1.2.3"}, connector: {
    description: base.description, async open(hello, signal) {
      const opened = await base.open(hello, signal);
      const send = opened.port.send.bind(opened.port);
      opened.port.send = frame => {
        const request = clientFrame.dec(frame);
        if (request.kind !== "request" || request.method !== "get") send(frame);
      };
      return opened;
    },
  }});
  try {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "performance"]});
    const mark = vi.spyOn(performance, "mark");
    const result = expect(client.get({path: "private-path.md"})).rejects.toMatchObject({code: "outcome_unknown"});
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(mark.mock.calls.filter(([name]) => name === "mdbase:sdk:diagnostic")).toEqual([
      ["mdbase:sdk:diagnostic", {detail: {operation: "read", elapsed_ms: 30_000, bytes_moved: 0, progressing: false,
        app_version: "1.2.3", sdk_version: pkg.version}}],
    ]);
    expect(performance.getEntriesByName("mdbase:sdk:diagnostic")).toHaveLength(0);
  } finally { client.close(); }
});

it("keeps only bounded version metadata", () => {
  expect(diagnosticVersion("0.2.0-rc.1")).toBe("0.2.0-rc.1");
  for (const value of ["1.2.3+account", "1.2.3-private-record", "1", "name@example.com", "https://example.com"]) {
    expect(diagnosticVersion(value)).toBeNull();
  }
});

it("observes an unknown settlement returned as data without copying the mutation or problem", async () => {
  const client = await connect({app:{name:"fixture",version:"2.1.0"},connector:new MemoryReplica().connector()});
  const mutation = crypto.randomUUID();
  vi.spyOn(client, "receipt").mockResolvedValue({mutation, state:"unknown"} as Awaited<ReturnType<typeof client.receipt>>);
  const mark = vi.spyOn(performance, "mark");
  try {
    expect(await client.settle(mutation)).toMatchObject({outcome:"unknown",mutationId:mutation});
    expect(mark.mock.calls.filter(([name]) => name === "mdbase:sdk:diagnostic")).toEqual([
      ["mdbase:sdk:diagnostic", {detail:{operation:"receipt",elapsed_ms:expect.any(Number),progressing:false,
        bytes_moved:0,app_version:"2.1.0",sdk_version:pkg.version}}],
    ]);
  } finally { client.close(); }
});
