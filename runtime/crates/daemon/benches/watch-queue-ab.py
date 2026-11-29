#!/usr/bin/env python3
"""Compare two daemon release libtest binaries containing watch::bench.

Build each with rcargo test --release --locked -p mdbn-daemon --lib --no-run.
For the baseline, copy src/watch/bench.rs and append only the cfg(test) module
declaration to its src/watch.rs before building.
"""

import argparse
import math
import os
import re
import statistics
import subprocess


def sample(binary, files, fixture):
    run = subprocess.run(
        [binary, "--exact", "watch::bench::bench_watch_queue", "--ignored", "--nocapture"],
        env={**os.environ, "WATCH_FILES": str(files), "WATCH_FIXTURE": fixture},
        stdout=subprocess.PIPE,
        text=True,
        check=True,
    )
    marker = re.search(r"\bWATCH ([0-9]+) ([0-9a-f]{64})\b", run.stdout)
    if marker is None:
        raise RuntimeError(f"{binary}: missing benchmark result\n{run.stdout}")
    nanos, digest = marker.groups()
    return int(nanos), digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline")
    parser.add_argument("candidate")
    parser.add_argument("--pairs", type=int, default=40)
    parser.add_argument("--warmups", type=int, default=6)
    args = parser.parse_args()
    if args.pairs < 1 or args.warmups < 0:
        parser.error("pairs must be positive and warmups nonnegative")
    os.environ.pop("WATCH_PROFILE_ITERATIONS", None)

    print("| Fixture | Files | Main median (ms) | Head median (ms) | Main p95 (ms) | Head p95 (ms) |", flush=True)
    print("|---|---:|---:|---:|---:|---:|", flush=True)
    binaries = [args.baseline, args.candidate]
    for fixture in ("edits", "mixed", "overflow"):
        for files in (32, 1024, 10000):
            samples = [[], []]
            expected_digest = None
            for pair in range(args.warmups + args.pairs):
                for variant in (pair % 2, 1 - pair % 2):
                    nanos, digest = sample(binaries[variant], files, fixture)
                    if expected_digest is None:
                        expected_digest = digest
                    if digest != expected_digest:
                        raise RuntimeError(f"{fixture} {files}, pair {pair}: digest mismatch")
                    if pair >= args.warmups:
                        samples[variant].append(nanos)
            medians = [statistics.median(times) / 1e6 for times in samples]
            tails = [sorted(times)[math.ceil(len(times) * 0.95) - 1] / 1e6 for times in samples]
            results = [f"{value:.6f}" for value in medians + tails]
            print(f"| {fixture} | {files:,} | " + " | ".join(results) + " |", flush=True)
            print(f"<!-- SHA-256 {expected_digest} -->", flush=True)


if __name__ == "__main__":
    main()
