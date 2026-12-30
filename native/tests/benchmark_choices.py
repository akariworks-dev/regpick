"""Time the 'Keep all remaining local files' choice in a real POSIX terminal."""
import argparse
import json
from pathlib import Path
import statistics
import time

from terminal import Terminal


def run(binary, count):
    cli = Terminal()
    cli.setUp()
    try:
        def entry(name):
            return dict(name=name, files=[dict(target=name + ".ts", content="upstream")])

        existing = ["existing" + str(i) for i in range(count)]
        for name in existing:
            (cli.root / (name + ".ts")).write_text("local")
        items = [entry(name) for name in existing] + [entry("fresh")]
        (cli.root / "lib.json").write_text(json.dumps(items))
        start = time.perf_counter()
        status, log = cli.run_cli(["add", "lib.json", "--all"], [
            (b"Conflict in", b"\x1b[B" * 3 + b"\r"),
            (b"Write 1 file", b"y\r"),
        ], binary=binary, timeout=60)
        elapsed = (time.perf_counter() - start) * 1000
        cli.assertEqual(status, 0, log[-1000:])
        cli.assertEqual((cli.root / "fresh.ts").read_text(), "upstream")
        for name in existing:
            cli.assertEqual((cli.root / (name + ".ts")).read_text(), "local")
        lock = json.loads((cli.root / "regpick.lock.json").read_text())
        cli.assertEqual(list(lock["components"]), ["fresh"])
        return elapsed
    finally:
        cli.doCleanups()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binaries", type=Path, nargs="+")
    parser.add_argument("--sizes", nargs="+", type=int, default=[1000, 2000, 4000])
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    if args.runs < 1 or min(args.sizes) < 2:
        parser.error("Use at least one run and two files.")
    binaries = [path.resolve(strict=True) for path in args.binaries]
    for count in args.sizes:
        times = {binary: [] for binary in binaries}
        for i in range(args.runs):
            for binary in binaries if i % 2 == 0 else reversed(binaries):
                times[binary].append(run(binary, count))
        for binary, samples in times.items():
            print(json.dumps(dict(binary=str(binary), conflicts=count,
                                  samplesMs=samples, medianMs=round(statistics.median(samples), 2))), flush=True)


if __name__ == "__main__":
    main()
