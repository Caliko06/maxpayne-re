#!/usr/bin/env python3
"""Ranks the profiles of tools/fightprof.mjs: guest-thread ms per frame by function, and what one more enemy adds.
Usage: python3 tools/fightprof.py <out dir> [top 40] [--tree <function>]   (--tree: who calls it, inclusive time)
Waits (futex, sleep, the wait for the frame's tick) are left out; inclusive time counts a function once per stack."""
import collections, glob, json, os, re, sys
WAIT = re.compile(r"futex|_wait|usleep|nanosleep|clock_sleep|sched_yield|^\(idle\)$|^\(program\)$")
here = os.path.dirname(os.path.abspath(__file__)); NAMES = {}
for t in glob.glob(here + "/../rea/map/names/*.tsv"):
    for ln in open(t, errors="replace"):
        p = ln.split("\t")
        if len(p) > 1 and re.fullmatch(r"[0-9a-fA-F]{8}", p[0]): NAMES[int(p[0], 16)] = p[1]
def nice(n):
    m = re.search(r"f_([0-9a-f]{6,8})", n)
    return f"{n} {NAMES.get(int(m[1], 16), '')}" if m else n
def load(p):
    d = json.load(open(p)); pr = d["profile"]; nodes = {n["id"]: n for n in pr["nodes"]}; up = {}
    for n in pr["nodes"]:
        for c in n.get("children", ()): up[c] = n["id"]
    self_, incl, edges, wait = collections.Counter(), collections.Counter(), collections.Counter(), 0
    w = collections.Counter()
    for s, dt in zip(pr["samples"], pr["timeDeltas"]): w[s] += dt / 1000 / d["frames"]
    for s, v in w.items():
        st, i = [], s
        while i in nodes: st.append(nodes[i]["callFrame"]["functionName"] or "(anon)"); i = up.get(i)
        if any(WAIT.search(x) for x in st[:4]): wait += v; continue
        self_[st[0]] += v
        for x in set(st): incl[x] += v
        for a, b in set(zip(st, st[1:])): edges[a, b] += v
    return d["n"], sum(self_.values()), self_, incl, edges, wait
if __name__ == "__main__":
    a = sys.argv[1:]; tree = a[a.index("--tree") + 1] if "--tree" in a else None
    top = int(a[1]) if len(a) > 1 and a[1].isdigit() else 40
    R = sorted((load(p) for p in glob.glob(a[0] + "/n*.json")), key=lambda r: r[0]); ns = [r[0] for r in R]
    mean = sum(ns) / len(ns); den = sum((n - mean) ** 2 for n in ns) or 1
    slope = lambda v: sum((n - mean) * x for n, x in zip(ns, v)) / den
    tot = [r[1] for r in R]
    print("enemies    " + " ".join(f"{n:7d}" for n in ns) + "   per enemy"); print("guest ms   " + " ".join(f"{t:7.2f}" for t in tot) + f"   {slope(tot):.3f}")
    if tree:
        for k in (0, 1):
            print("callers" if k == 0 else "callees")
            ed = collections.defaultdict(lambda: [0] * len(R))
            for i, r in enumerate(R):
                for (c, p), v in r[4].items():
                    if (c, p)[k] == tree: ed[(p, c)[k]][i] = v
            for f, v in sorted(ed.items(), key=lambda x: -x[1][-1])[:top]: print("  " + " ".join(f"{x:6.3f}" for x in v) + f"  {slope(v):7.4f}  {nice(f)}")
        sys.exit()
    for title, k in (("self", 2), ("inclusive", 3)):
        print(f"\n{title}: ms per frame, slope per enemy")
        fs = {f for r in R for f in r[k]}; rows = [(slope([r[k][f] for r in R]), f) for f in fs]
        for s, f in sorted(rows, reverse=True)[:top]: print("  " + " ".join(f"{r[k][f]:6.3f}" for r in R) + f"  {s:7.4f}  {nice(f)}")
