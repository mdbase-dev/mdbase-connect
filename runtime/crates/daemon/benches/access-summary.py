#!/usr/bin/env python3
"""Compare access-summary release runners built with identical fixture source."""

import argparse
import hashlib
import itertools
import math
from pathlib import Path
import statistics
import subprocess


def sample(process):
    process.stdin.write(b"sample\n")
    process.stdin.flush()
    elapsed, length = map(int, process.stdout.readline().split())
    result = process.stdout.read(length)
    assert len(result) == length
    return elapsed, result


def measure(options, size, setup, scope):
    repeats = {32: 100, 1024: 12, 10000: 2}[size]
    fixture = [str(size), setup, scope, str(repeats)]
    with (
        subprocess.Popen([options.main, *fixture], stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE) as main,
        subprocess.Popen([options.candidate, *fixture], stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE) as candidate,
    ):
        assert main.stdout.readline() == candidate.stdout.readline() == b"ready\n"
        main_times, candidate_times = [], []
        for index in range(options.warmup + options.pairs):
            if index % 2 == 0:
                main_ns, main_json = sample(main)
                candidate_ns, candidate_json = sample(candidate)
            else:
                candidate_ns, candidate_json = sample(candidate)
                main_ns, main_json = sample(main)
            assert main_json == candidate_json, (size, setup, scope, index)
            if index >= options.warmup:
                main_times.append(main_ns / repeats)
                candidate_times.append(candidate_ns / repeats)
        for process in (main, candidate):
            process.stdin.close()
            assert process.wait(timeout=10) == 0

    def stats(times):
        return statistics.median(times), sorted(times)[math.ceil(0.95 * len(times)) - 1]

    main_stats = stats(main_times)
    candidate_stats = stats(candidate_times)
    digest = hashlib.sha256(main_json).hexdigest()
    label = f"{size:>6} {setup:<5} {scope:<8}"
    print(label, *(f"{ns / 1_000:.3f}" for ns in (*main_stats, *candidate_stats)),
          len(main_json), digest, sep="  ", flush=True)
    return all(candidate <= main for main, candidate in zip(main_stats, candidate_stats))


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("main", type=lambda path: Path(path).resolve())
    parser.add_argument("candidate", type=lambda path: Path(path).resolve())
    parser.add_argument("--warmup", type=int, default=8)
    parser.add_argument("--pairs", type=int, default=60)
    options = parser.parse_args()
    if options.warmup < 0 or options.pairs < 1:
        parser.error("need at least one measured pair and a nonnegative warmup")
    print(" grants setup scope      main p50/p95 (µs)   candidate p50/p95 (µs)  json bytes  sha256")
    holds = [measure(options, *cell) for cell in itertools.product(
        (32, 1024, 10000), ("plain", "mixed"), ("all", "filtered")
    )]
    return 0 if all(holds) else 1


if __name__ == "__main__":
    raise SystemExit(run())
