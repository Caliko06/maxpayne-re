#!/usr/bin/env python3
"""Before vs after a deploy of maxpayne.cc, rendered by compare.html.
Cut = the first funnel beacon of build CUT (default: the live build). Funnel and crash beacons split by build: 'after' =
builds first seen at or after the cut, 'before' = builds first seen earlier. Old builds keep reporting after a deploy (pages
cached in the visitor's browser); they stay 'before', and their share of the starts after the cut is `stale`.
Visits and zone traffic carry no build, so they split by time at the cut's UTC hour (live mode only).
Usage: set -a; . ~/.config/cloudflare/credentials.env; set +a; python3 tools/analytics/compare.py [hours=36] [--cut BUILD]
       python3 tools/analytics/compare.py --local-dir <dir> | --ndjson <file> [--cut BUILD]   (offline, no Cloudflare)
Writes <out>/compare_data.js (default out/analytics/, gitignored) and copies compare.html next to it."""
import argparse, collections, datetime as dt, os, shutil, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pull
from pull import clean, crash_summary, group, iso, live_build, tel_summary

p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
p.add_argument("hours", nargs="?", type=int, default=36)
p.add_argument("--cut", help="build that starts the 'after' side (default: the live build)")
pull.add_source_args(p)
args = p.parse_args()
funnel, crash, since, now = pull.load(args, args.hours)
if not funnel:
    raise SystemExit("compare: no funnel beacons in the window")
bv = lambda r: r.get("v") or "?"
first, last = {}, {}
for r in sorted(funnel, key=lambda r: r["at_utc"]):
    first.setdefault(bv(r), r["at_utc"])
    last[bv(r)] = r["at_utc"]
live = live_build(funnel)
cut_build = args.cut or live
if cut_build not in first:
    raise SystemExit(f"compare: build {cut_build} has no funnel beacon; builds: {sorted(first, key=first.get)}")
cut_at = first[cut_build]
cut_hour = pull.parse_iso(cut_at).replace(minute=0, second=0)
funnel, crash = clean(funnel), clean(crash)
# a build with crash reports but no funnel beacon is placed by the report's own time
is_after = lambda r: first.get(bv(r), r["at_utc"]) >= cut_at
z = None if pull.offline(args) else pull.zone(since, now)["hour"]


def cohort(after, t0, t1):
    f = [r for r in funnel if is_after(r) == after]
    c = [r for r in crash if is_after(r) == after]
    out = {"from": iso(t0), "until": iso(t1), "hours": round((t1 - t0).total_seconds() / 3600),
           "builds": sorted({bv(r) for r in f}, key=lambda v: first[v]), "tel": tel_summary(f, c), "crash": crash_summary(c, "")}
    if z is not None:
        out["web"] = pull.web(t0, t1)
        out["zone"] = pull.zone_sum([h for h in z if (h["k"] >= iso(cut_hour)) == after])["total"]
    return out


per_build = {g["k"]: g for g in group(funnel, bv)}
crashes = collections.Counter(bv(r) for r in crash)
after_cut = [r for r in funnel if r["at_utc"] >= cut_at]
data = {
    "generated": iso(dt.datetime.now(dt.timezone.utc)), "since": iso(since), "until": iso(now), "hours": round((now - since).total_seconds() / 3600),
    "offline": pull.offline(args), "cut": {"build": cut_build, "at": cut_at, "hour": iso(cut_hour)}, "live": live,
    "a": cohort(False, since, cut_hour), "b": cohort(True, cut_hour, now),
    "hour": {"tel": group(funnel, lambda r: r["at_utc"][:13]), "crash": collections.Counter(r["at_utc"][:13] for r in crash).most_common()},
    "by_build": [{**per_build.get(v, {"k": v, "run": 0, "stop": 0, "rate": 0, "warm": 0, "p50": 0, "p90": 0}),
                  "first": first[v], "last": last[v], "crash": crashes[v], "after": first[v] >= cut_at}
                 for v in sorted(first, key=first.get)],
    "stale": {"n": sum(not is_after(r) for r in after_cut), "of": len(after_cut)},
    "sources": pull.sources(args),
}
if z is not None:
    data["hour"].update(web=sorted(pull.rum("datetimeHour", since, now, 100), key=lambda r: r["k"]), zone=z)
pull.write_js(args.out, "compare_data.js", data)
shutil.copy(os.path.join(pull.HERE, "compare.html"), os.path.join(args.out, "compare.html"))
for k in "ab":
    t, c = data[k]["tel"], data[k]["crash"]
    print(f"{k} {data[k]['from']}..{data[k]['until']} {data[k]['hours']}h builds {data[k]['builds']}"
          f" | starts {t['sessions']} run {t['runs']} ({100 * t['runs'] / max(1, t['sessions']):.1f}%) p50 {t['load']['p50']} | crash {c['total']} {[(x['k'][:1], x['n']) for x in c['cls']]}")
print("stale", data["stale"], "cut", data["cut"], "->", os.path.join(args.out, "compare.html"))
