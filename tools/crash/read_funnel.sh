#!/bin/sh
# Funnel beacons (mp-funnel-1) for one UTC day (default today): conversion to run and load_ms p50/p90 by os, device and profile.
# Usage: tools/crash/read_funnel.sh [YYYY-MM-DD]   (needs the rclone remote r2:, read only)
D=${1:-$(date -u +%F)}
rclone cat "r2:maxpayne-crash/funnel/$D/" | python3 -c '
import sys, json, collections
rows = [json.loads(l) for l in sys.stdin if l.strip()]
rows = [r for r in rows if r.get("ev") in ("run", "stop")]
print(len(rows), "sessions")
by = collections.defaultdict(lambda: [0, 0, []])
for r in rows:
    e = by[(r.get("os") or "?", r.get("device") or "?", r.get("profile") or "?")]
    if r.get("ev") == "run":
        e[0] += 1
        e[2].append(r.get("load_ms", 0))
    else:
        e[1] += 1
for (osn, dev, prof), (ok, st, ms) in sorted(by.items(), key=lambda x: -(x[1][0] + x[1][1])):
    ms.sort()
    p50 = ms[len(ms)//2] if ms else 0
    p90 = ms[int(len(ms)*0.9)] if ms else 0
    pct = 100.0 * ok / max(1, ok + st)
    print(f"{osn:8s} {dev:8s} {prof:10s} | run={ok:4d} stop={st:4d} ({pct:5.1f}%) | load p50={p50}ms p90={p90}ms")
'
