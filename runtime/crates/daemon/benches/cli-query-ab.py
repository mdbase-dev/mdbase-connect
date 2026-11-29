"""Compare two release CLI binaries on warmed synthetic Markdown collections."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import resource
import statistics
import subprocess
import tempfile
import time


def invoke(binary, profile, command):
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.perf_counter_ns()
    result = subprocess.run(
        [binary, "--state-dir", profile, *command], capture_output=True, timeout=120
    )
    wall = (time.perf_counter_ns() - start) / 1_000_000
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = (after.ru_utime - before.ru_utime + after.ru_stime - before.ru_stime) * 1000
    return (result.returncode, result.stdout, result.stderr), (wall, cpu)


def stats(samples):
    return {
        name: {
            "median_ms": round(statistics.median(metric), 3),
            "p95_ms": round(sorted(metric)[math.ceil(len(metric) * 0.95) - 1], 3),
        }
        for name, metric in zip(("wall", "cpu"), zip(*samples))
    }


def compare(binaries, work_dir, count, pairs):
    root = work_dir / f"query-{count}"
    profile = work_dir / "profile"
    root.mkdir()
    (root / "mdbase.yaml").write_text('spec_version: "0.3.0"\nname: Fixture\n')
    names = [f"record-{i:05}.md" for i in range(count)]
    for i, name in enumerate(names):
        (root / name).write_text(
            f'---\ntitle: "Note {i:05}"\nrank: {i}\ntags: [alpha, beta]\n'
            'meta: { z: true, a: "café" }\n---\nA short body with a quote and Unicode “text”.\n',
            encoding="utf-8",
        )

    query = ["query", "-C", root, "--order-by", "file.path", "--limit", str(count)]
    for mode, command in [("paths", query), ("json", ["--json", *query, "--include-body"])]:
        expected, _ = invoke(binaries[0], profile, command)
        code, stdout, stderr = expected
        assert code == 0 and not stderr, (count, mode, code, stderr)
        paths = (
            [row["path"] for row in json.loads(stdout)["records"]]
            if mode == "json" else stdout.decode().splitlines()
        )
        assert paths == names, (count, mode, len(paths))

        samples = [[], []]
        warmup = 6
        for pair in range(warmup + pairs):
            for variant in (pair % 2, 1 - pair % 2):
                result, elapsed = invoke(binaries[variant], profile, command)
                assert result == expected, (count, mode, pair, variant, result[0], result[2])
                if pair >= warmup:
                    samples[variant].append(elapsed)
        print(json.dumps({
            "records": count,
            "mode": mode,
            "stdout_bytes": len(stdout),
            "stdout_sha256": hashlib.sha256(stdout).hexdigest(),
            "baseline": stats(samples[0]),
            "candidate": stats(samples[1]),
        }), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--work-dir", type=Path, required=True, help="parent for temporary fixtures")
    parser.add_argument("--pairs", type=int, default=41)
    args = parser.parse_args()
    if args.pairs < 1:
        parser.error("--pairs must be positive")
    binaries = (args.baseline.resolve(), args.candidate.resolve())
    with tempfile.TemporaryDirectory(prefix="w43-query-", dir=args.work_dir) as scratch:
        for count in (32, 1_024, 10_000):
            compare(binaries, Path(scratch), count, args.pairs)


if __name__ == "__main__":
    main()
