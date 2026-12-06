#!/usr/bin/env python3
"""Where load time goes on maxpayne.cc, from the funnel beacon phase fields (mp-funnel-1, tools/crash/worker.js).
Per profile and cold/warm: p50/p90 of load_ms (page to play) and of each phase the beacon carries:
wasm_ms (engine download + compile), img_ms (game images), ff_ms, fe_ms, and where leavers left (tr vs wasm_ms).
Usage: set -a; . ~/.config/cloudflare/credentials.env; set +a; python3 tools/analytics/phases.py [hours=24] [--since UTC]
       python3 tools/analytics/phases.py --local-dir <dir> | --ndjson <file>   (offline, no Cloudflare)"""
import argparse, collections, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pull

PHASES = ("wasm_ms", "img_ms", "ff_ms", "fe_ms")
p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
p.add_argument("hours", nargs="?", type=int, default=24)
p.add_argument("--since", help="only beacons at or after this UTC time (e.g. the first beacon of a build)")
p.add_argument("--min", type=int, default=3, help="smallest group printed")
pull.add_source_args(p)
args = p.parse_args()
funnel, _, since, now = pull.load(args, args.hours)
rows = [r for r in pull.clean(funnel) if not args.since or r["at_utc"] >= args.since]
q = lambda xs, f: pull.pct(xs, f)
print(f"{pull.iso(since)}..{pull.iso(now)}: {len(rows)} beacons ({dict(collections.Counter(r.get('ev') for r in rows))})")
print(f"{'profile':10} {'cache':5} {'n':>5} | {'load p50/p90':>14} | " + " | ".join(f"{k[:-3]:>5} p50/p90" for k in PHASES))
for prof in sorted({r.get("profile") or "?" for r in rows}):
    for warm in (False, True):
        x = [r for r in rows if r.get("ev") == "run" and (r.get("profile") or "?") == prof and bool(r.get("warm")) == warm]
        if len(x) < args.min:
            continue
        L = [r.get("load_ms", 0) for r in x]
        cols = []
        for k in PHASES:
            v = [r[k] for r in x if r.get(k)]
            cols.append(f"{q(v, .5):5}/{q(v, .9):<7}")
        print(f"{prof:10} {'warm' if warm else 'cold':5} {len(x):5} | {q(L, .5):6}/{q(L, .9):<7} | " + " | ".join(cols))
ended = {r.get("sid") for r in rows if r.get("ev") in ("run", "stop")}
# a soft left (tab hidden) followed by run/stop is not a leaver
lf = [r for r in rows if r.get("ev") == "left" and not (pull.is_soft_hidden(r) and r.get("sid") in ended)]
if lf:
    ready = sum(r.get("wasm_ms", 0) > 0 and r.get("tr", 0) > r["wasm_ms"] for r in lf)
    print(f"left: {len(lf)}; engine already loaded (tr > wasm_ms) {ready}, still loading the engine {len(lf) - ready}")
