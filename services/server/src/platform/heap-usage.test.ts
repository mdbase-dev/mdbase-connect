import { afterEach, expect, it, vi } from "vitest";
import {
  HeapUsageGauge, heapUsageMetric, sampleHeap, sampleHeapSpaces, type HeapSample, type HeapUsageMetric
} from "./heap-usage.js";

const MIB = 1024 * 1024;

function sample(heapUsedMiB: number): HeapSample {
  return {
    heapUsedBytes: heapUsedMiB * MIB,
    heapLimitBytes: 259 * MIB,
    externalBytes: 4 * MIB,
    rssBytes: 180 * MIB,
    maxRssBytes: 210 * MIB
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("reports heap used against V8's limit, with the peak resident set", () => {
  expect(heapUsageMetric(sample(129.5))).toEqual({
    metric: "heap_usage",
    heap_used_bytes: 129.5 * MIB,
    heap_limit_bytes: 259 * MIB,
    heap_used_percent: 50,
    external_bytes: 4 * MIB,
    rss_bytes: 180 * MIB,
    max_rss_bytes: 210 * MIB
  });
});

it("samples this process's real heap", () => {
  const live = sampleHeap();
  expect(live.heapUsedBytes).toBeGreaterThan(0);
  expect(live.heapLimitBytes).toBeGreaterThan(live.heapUsedBytes);
  expect(live.maxRssBytes).toBeGreaterThanOrEqual(live.rssBytes / 2);
});

it("logs at start and every fifth minute, and every minute once heap passes 70% of the limit", () => {
  vi.useFakeTimers();
  const heights = [40, 41, 42, 43, 44, 45, 46, 182, 200, 50, 51];
  let minute = 0;
  const logged: number[] = [];
  const gauge = new HeapUsageGauge(
    (metric) => logged.push(metric.heap_used_bytes / MIB),
    { sample: () => sample(heights[minute++]!) }
  );
  gauge.start();
  vi.advanceTimersByTime(10 * 60_000);
  gauge.close();
  vi.advanceTimersByTime(5 * 60_000);
  // Minutes 0 and 5 on schedule, 7 and 8 above 70% of 259 MiB (181.3 MiB),
  // and minute 10 on schedule again; nothing after close.
  expect(logged).toEqual([40, 45, 182, 200, 51]);
});

it("reads V8's old, large-object and new spaces", () => {
  const spaces = sampleHeapSpaces();
  expect(Object.keys(spaces).sort()).toEqual(["large_object_space", "new_space", "old_space"]);
  expect(spaces.old_space).toBeGreaterThan(0);
});

it("adds the heap-space breakdown and owner counts only to samples at or above 70% of the limit", () => {
  vi.useFakeTimers();
  const heights = [40, 182, 45];
  let minute = 0;
  const logged: HeapUsageMetric[] = [];
  const spaces = vi.fn(() => ({ old_space: 150 * MIB, large_object_space: 20 * MIB, new_space: 8 * MIB }));
  const probes = vi.fn(() => ({
    relay: { connectors: 3, pending: 1, max_socket_buffered_bytes: 4096 },
    database_pool: { total: 4, idle: 3, waiting: 0 }
  }));
  const gauge = new HeapUsageGauge((metric) => logged.push(metric), {
    sample: () => sample(heights[minute++]!), spaces, probes
  });
  gauge.start();
  vi.advanceTimersByTime(2 * 60_000);
  gauge.close();
  expect(logged).toHaveLength(2);
  // A quiet sample costs no space or probe reads and carries neither field.
  expect(logged[0]).not.toHaveProperty("heap_space_used_bytes");
  expect(logged[0]).not.toHaveProperty("counts");
  expect(logged[1]).toEqual({
    ...heapUsageMetric(sample(182)),
    heap_space_used_bytes: { old_space: 150 * MIB, large_object_space: 20 * MIB, new_space: 8 * MIB },
    counts: {
      relay: { connectors: 3, pending: 1, max_socket_buffered_bytes: 4096 },
      database_pool: { total: 4, idle: 3, waiting: 0 }
    }
  });
  // Minute 2 (45 MiB) is neither high nor on the five-minute schedule.
  expect(spaces).toHaveBeenCalledTimes(1);
  expect(probes).toHaveBeenCalledTimes(1);
});

it("logs a high sample without its breakdown when a probe throws, and keeps sampling", () => {
  vi.useFakeTimers();
  const heights = [182, 190];
  let minute = 0;
  const logged: HeapUsageMetric[] = [];
  const gauge = new HeapUsageGauge((metric) => logged.push(metric), {
    sample: () => sample(heights[minute++]!),
    spaces: () => ({ old_space: 150 * MIB }),
    probes: () => { throw new Error("socket for connector 0123 has no bufferedAmount"); }
  });
  expect(() => gauge.start()).not.toThrow();
  expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
  gauge.close();
  expect(logged).toEqual([
    { ...heapUsageMetric(sample(182)), breakdown_failed: true },
    { ...heapUsageMetric(sample(190)), breakdown_failed: true }
  ]);
  expect(JSON.stringify(logged)).not.toContain("connector");
});
