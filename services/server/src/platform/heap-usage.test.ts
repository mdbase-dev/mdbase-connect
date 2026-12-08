import { afterEach, expect, it, vi } from "vitest";
import { HeapUsageGauge, heapUsageMetric, sampleHeap, type HeapSample } from "./heap-usage.js";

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
    () => sample(heights[minute++]!)
  );
  gauge.start();
  vi.advanceTimersByTime(10 * 60_000);
  gauge.close();
  vi.advanceTimersByTime(5 * 60_000);
  // Minutes 0 and 5 on schedule, 7 and 8 above 70% of 259 MiB (181.3 MiB),
  // and minute 10 on schedule again; nothing after close.
  expect(logged).toEqual([40, 45, 182, 200, 51]);
});
