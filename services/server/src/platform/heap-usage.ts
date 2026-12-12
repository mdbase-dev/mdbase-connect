import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8";

// Periodic heap gauge, written as a "privacy-safe Connect metric" log line like
// the server's other metrics, so an instance approaching V8's heap limit shows
// in its logs before it exits with "JavaScript heap out of memory" (#2535).
// The limit is whatever V8 derived for the process (the container's memory
// unless --max-old-space-size is set). Only process-wide figures are logged.
//
// At or above HIGH_USED_RATIO a sample also names which V8 heap spaces hold
// the bytes and the sizes of the server's long-lived maps, sockets and pools,
// so a runaway shows which structure grows. Counts only: never identifiers,
// subjects, paths or payloads.

const SAMPLE_INTERVAL_MS = 60_000;
/** A quiet instance logs one sample per this many. */
const QUIET_SAMPLES_PER_LOG = 5;
/** At or above this share of the limit, every sample is logged, with its breakdown. */
const HIGH_USED_RATIO = 0.7;
/** The V8 spaces that hold long-lived objects, big strings and arrays, and young objects. */
const REPORTED_SPACES = new Set(["old_space", "large_object_space", "new_space"]);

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
  /** Used bytes by V8 heap space; at or above 70% of the limit only. */
  heap_space_used_bytes?: Record<string, number>;
  /** Owner name to its privacy-safe counts; at or above 70% of the limit only. */
  counts?: HeapProbeCounts;
  /** Reading the spaces or counts threw; the sample is logged without them. */
  breakdown_failed?: true;
}

/** Counts only, grouped by the owner that reports them. */
export type HeapProbeCounts = Record<string, Readonly<Record<string, number>>>;

export interface HeapBreakdown {
  spaceUsedBytes: Record<string, number>;
  counts: HeapProbeCounts;
}

export interface HeapUsageSources {
  sample?: () => HeapSample;
  spaces?: () => Record<string, number>;
  /** Read only when a sample is high, so it costs nothing on a healthy instance. */
  probes?: () => HeapProbeCounts;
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

export function sampleHeapSpaces(): Record<string, number> {
  return Object.fromEntries(getHeapSpaceStatistics()
    .filter((space) => REPORTED_SPACES.has(space.space_name))
    .map((space) => [space.space_name, space.space_used_size]));
}

export function heapUsageMetric(sample: HeapSample, breakdown?: HeapBreakdown): HeapUsageMetric {
  return {
    metric: "heap_usage",
    heap_used_bytes: sample.heapUsedBytes,
    heap_limit_bytes: sample.heapLimitBytes,
    heap_used_percent: Math.round((sample.heapUsedBytes / sample.heapLimitBytes) * 1000) / 10,
    external_bytes: sample.externalBytes,
    rss_bytes: sample.rssBytes,
    max_rss_bytes: sample.maxRssBytes,
    ...(breakdown ? { heap_space_used_bytes: breakdown.spaceUsedBytes, counts: breakdown.counts } : {})
  };
}

export class HeapUsageGauge {
  private timer: NodeJS.Timeout | undefined;
  private samples = 0;
  private readonly sample: () => HeapSample;
  private readonly spaces: () => Record<string, number>;
  private readonly probes: () => HeapProbeCounts;

  constructor(
    private readonly log: (metric: HeapUsageMetric) => void,
    sources: HeapUsageSources = {},
    private readonly intervalMs = SAMPLE_INTERVAL_MS
  ) {
    this.sample = sources.sample ?? sampleHeap;
    this.spaces = sources.spaces ?? sampleHeapSpaces;
    this.probes = sources.probes ?? (() => ({}));
  }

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
    if (high) {
      this.log(this.highMetric(sample));
    } else if (this.samples % QUIET_SAMPLES_PER_LOG === 0) {
      this.log(heapUsageMetric(sample));
    }
    this.samples += 1;
  }

  private highMetric(sample: HeapSample): HeapUsageMetric {
    try {
      return heapUsageMetric(sample, { spaceUsedBytes: this.spaces(), counts: this.probes() });
    } catch {
      // The breakdown reads live server state inside a timer: a throw here would
      // exit the process this gauge is diagnosing. The error is not logged, as
      // its message could carry what the metric line must not.
      return { ...heapUsageMetric(sample), breakdown_failed: true };
    }
  }
}
