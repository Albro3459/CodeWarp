#!/usr/bin/env python3
"""Writes a fixed amount of terminal output, then records when the writes started and ended

plain     80 byte text lines
ansi      80 column lines with a colour change every 8 columns, like a coloured build log
progress  one line rewritten in place with carriage returns, so scrollback does not grow
"""
import argparse
import json
import os
import time


def line(mode, i):
    if mode == "plain":
        return f"{i:08d} {'the quick brown fox jumps over the lazy dog ' * 2}"[:79] + "\n"
    if mode == "ansi":
        cells = "".join(f"\x1b[38;5;{(i + c) % 216 + 16}m{(i + c) % 100000000:08d}" for c in range(10))
        return cells[:-1] + "\x1b[0m\n"
    return f"\r{i:08d} {'#' * (i % 70):<70}"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lines", type=int, required=True)
    parser.add_argument("--mode", choices=["plain", "ansi", "progress"], default="plain")
    parser.add_argument("--rate-kb", type=float, default=0, help="throttle to this many KB/s")
    parser.add_argument("--done", required=True, help="file that gets the timings as JSON")
    args = parser.parse_args()

    # The same lines repeat, built once, so the writes run as fast as the reader takes them
    chunk_lines = 64 if args.rate_kb else 1024
    lines = [line(args.mode, i).encode() for i in range(chunk_lines)]
    chunk = b"".join(lines)
    written = 0
    start = time.time()
    for first in range(0, args.lines, chunk_lines):
        count = min(args.lines - first, chunk_lines)
        data = chunk if count == chunk_lines else b"".join(lines[:count])
        view = memoryview(data)
        while view:
            view = view[os.write(1, view):]
        written += len(data)
        if args.rate_kb:
            ahead = written / (args.rate_kb * 1024) - (time.time() - start)
            if ahead > 0:
                time.sleep(ahead)
    if args.mode == "progress":
        os.write(1, b"\n")
    end = time.time()
    with open(args.done, "w") as out:
        json.dump({"start": start, "end": end, "bytes": written, "lines": args.lines, "mode": args.mode}, out)


main()
