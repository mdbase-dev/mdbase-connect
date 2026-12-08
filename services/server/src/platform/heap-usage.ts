import { getHeapStatistics } from "node:v8";

// Periodic heap gauge, written as a "privacy-safe Connect metric" log line like
// the server's other metrics, so an instance approaching V8's heap limit shows
// in its logs before it exits with "JavaScript heap out of memory" (#2535).
// The limit is whatever V8 derived for the process (the container's memory
// unless --max-old-space-size is set). Only process-wide figures are logged.

const SAMPLE_INTERVAL_MS = 60_000;
/** A quiet instance logs one sample per this many. */
const QUIET_SAMPLES_PER_LOG = 5;
/** At or above this share of the limit, every sample is logged. */
const HIGH_USED_RATIO = 0.7;

export interface HeapSample {
  heapUsedBytes: number;
  heapLimitBytes: number;
  externalBytes: number;
  rssBytes: number;
  maxRssBytes: number;
}

export interface HeapUsageMetric {
  metric: "heap_usage";
  heap_used_bytes: number;
  heap_limit_bytes: number;
  heap_used_percent: number;
  external_bytes: number;
  rss_bytes: number;
  /** Peak resident set since the process started: catches a spike between samples. */
  max_rss_bytes: number;
}

export function sampleHeap(): HeapSample {
  const heap = getHeapStatistics();
  return {
    heapUsedBytes: heap.used_heap_size,
    heapLimitBytes: heap.heap_size_limit,
    externalBytes: heap.external_memory,
    rssBytes: process.memoryUsage.rss(),
    // resourceUsage reports kilobytes.
    maxRssBytes: process.resourceUsage().maxRSS * 1024
  };
}

export function heapUsageMetric(sample: HeapSample): HeapUsageMetric {
  return {
    metric: "heap_usage",
    heap_used_bytes: sample.heapUsedBytes,
    heap_limit_bytes: sample.heapLimitBytes,
    heap_used_percent: Math.round((sample.heapUsedBytes / sample.heapLimitBytes) * 1000) / 10,
    external_bytes: sample.externalBytes,
    rss_bytes: sample.rssBytes,
    max_rss_bytes: sample.maxRssBytes
  };
}

export class HeapUsageGauge {
  private timer: NodeJS.Timeout | undefined;
  private samples = 0;

  constructor(
    private readonly log: (metric: HeapUsageMetric) => void,
    private readonly sample: () => HeapSample = sampleHeap,
    private readonly intervalMs = SAMPLE_INTERVAL_MS
  ) {}

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    const sample = this.sample();
    const high = sample.heapUsedBytes >= sample.heapLimitBytes * HIGH_USED_RATIO;
    if (high || this.samples % QUIET_SAMPLES_PER_LOG === 0) this.log(heapUsageMetric(sample));
    this.samples += 1;
  }
}
