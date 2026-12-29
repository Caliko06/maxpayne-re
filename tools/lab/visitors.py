"""What real visitors got, per engine version. Reads bk/funnel/<UTC day>/*.json under the current folder (private data: keep it in out/).
Fetch first (read only): rclone copy r2:maxpayne-crash/funnel/<UTC day> bk/funnel/<UTC day> --transfers 64 --checkers 64 --fast-list -q
Usage: python3 tools/lab/visitors.py [version ... | all]   (RN_V; default: the two with most visits; all: loads with no picture by cause, and the slow computers). Also writes S.pkl = {sid: [beacons by time]}.
Visits of the last minutes are still going on: they count as silent. Versions seen at different hours have different visitors."""
import collections, glob, json, pickle, re, sys
S = collections.defaultdict(list)
for f in glob.glob('bk/funnel/*/*.json'):
    try: r = json.load(open(f)); S[r.get('sid')].append(r)
    except Exception: pass
for s in S.values(): s.sort(key=lambda r: r.get('ts', 0))
pickle.dump(dict(S), open('S.pkl', 'wb'))
Q = lambda v, p: sorted(v)[int(p * (len(v) - 1))] if v else None
V = collections.Counter(s[0].get('v') for s in S.values())
def words(s, w): return [r['reason'] for r in s if r.get('ev') == 'tap' and str(r.get('reason', '')).startswith(w + ' ')]
def played(s): return max([int(m[1]) for t in words(s, 'end') + words(s, 'died') if (m := re.search(r'play (\d+)', t))] or [0])
def row(name, G):
    n = len(G); E = [{r.get('ev') for r in s} for s in G]; pc = lambda k: f'{k} ({100 * k // max(1, n)}%)'
    load = [r['load_ms'] / 1000 for s in G for r in s if r.get('ev') == 'run' and r.get('load_ms')]
    print(f"{name:22} visits {n:5} | picture {pc(sum('run' in e for e in E)):12} | minute {pc(sum('perf' in e for e in E)):12} | stop {pc(sum('stop' in e for e in E)):10}"
          f" | ended with no goodbye {sum(bool(words(s, 'died')) for s in G):3} | picture s p50 {Q(load, .5)} p90 {Q(load, .9)}")
def evs(s): return {r.get('ev') for r in s}
def had(s): return any(r.get('had') for r in s)
# Why a page load ended with no picture. The engine of a phone or tablet starts only after Play (web/index.html `launcher.chosen`), so a load without
# a picture is not a failure by itself. Only 'webkit engine' on iOS (from 2a3601b945) says Play was pressed; on a PC or Mac the engine starts by itself
# behind the menu. Every other load with no picture and no stop: Play is UNKNOWN.
def why(s):
    e = evs(s)
    if 'stop' in e: return 'stop'
    if s[0].get('os') == 'iOS' and any(t.startswith('webkit engine') for t in words(s, 'webkit')): return 'pressed Play, no picture'
    return 'left before a picture' if 'left' in e else 'silent'
def lost(G):
    print('  page loads with no picture, by cause (a returning player already had a picture on an earlier load)')
    for o, _ in collections.Counter(s[0].get('os') for s in G).most_common(4):
        for name, g in (('first time', [s for s in G if s[0].get('os') == o and not had(s)]), ('returning', [s for s in G if s[0].get('os') == o and had(s)])):
            N = [s for s in g if 'run' not in evs(s)]; c = collections.Counter(map(why, N))
            print(f"    {str(o):8} {name:10} {len(N):4} of {len(g):4} | " + ', '.join(f'{k} {n}' for k, n in c.most_common()))
KINDS = (('page and engine of different versions', 'stale_p|placeholder|older than|import env|import function'), ('no SIMD', 'simd'), ('no graphics card', 'adapter'), ('memory', 'memory'),
         ('not isolated', 'isolated'), ('network', 'fetch|network'), ('error with no text', 'errorevent'))
def kind(t): return next((k for k, w in KINDS if re.search(w, t.lower())), 'other')
def stops(G):
    for o, _ in collections.Counter(s[0].get('os') for s in G).most_common(4):
        c = collections.Counter(kind(str(next(r.get('reason') for r in s if r.get('ev') == 'stop'))) for s in G if s[0].get('os') == o and 'run' not in evs(s) and 'stop' in evs(s))
        print(f'  stops before a picture, {o}: ' + ', '.join(f'{k} {n}' for k, n in c.most_common()))
# Minute 1 on computers, first beacon of each visit. 'fast' and 'auto-on' compute 30 steps a second and draw pictures between them: their ft50 of 33 ms is
# the step, not the screen, so they stay out. slow: ft50 over 20 ms. cpu: the game's own work is 70% of the frame; the rest waits (GPU, screen or a 30 cap).
def slow(G):
    D = collections.defaultdict(list)
    for s in G:
        r = next((r for r in s if r.get('ev') == 'perf' and r.get('ft50')), None)
        if r and r.get('device') == 'desktop' and r.get('gpu_path') not in ('fast', 'auto-on'):
            c = r.get('cores') or 0; D[r['os'], '1-2' if c <= 2 else '3-4' if c <= 4 else '5-8' if c <= 8 else '9+', str(r.get('gpu')).split(' ')[0]].append(r)
    print('  slow computers (system, cores, renderer): slow of all | cpu, waiting | ft50 p50 p90')
    for k, v in sorted(D.items(), key=lambda x: -sum(r['ft50'] > 20 for r in x[1]) / len(x[1])):
        x = [r for r in v if r['ft50'] > 20]; c = sum(r['cpu50'] >= .7 * r['ft50'] for r in x); f = [r['ft50'] for r in v]
        if len(v) >= 20: print(f"    {' '.join(k):24} {len(x):4} of {len(v):4} | {c}, {len(x) - c} | {Q(f, .5)} {Q(f, .9)}")
if sys.argv[1:] == ['all']: G = list(S.values()); lost(G); stops(G); slow(G); sys.exit()
for v in sys.argv[1:] or [v for v, _ in V.most_common(2)]:
    G = [s for s in S.values() if s[0].get('v') == v]; print('\n==', v); row('all', G)
    for o, _ in collections.Counter(s[0].get('os') for s in G).most_common(6): row('  ' + str(o), [s for s in G if s[0].get('os') == o])
    lost(G)
    P = [played(s) for s in G if words(s, 'end') or words(s, 'died')]
    if P: print(f'  play seconds, {len(P)} visits that said it: p50 {Q(P, .5)} p90 {Q(P, .9)}; none {sum(p == 0 for p in P)}')
    M = [int(m[1]) for s in G for t in words(s, 'moves') if (m := re.match(r'moves (\d+)', t))]
    if M: print(f'  seconds to the first control: p50 {Q(M, .5)} p90 {Q(M, .9)} of {len(M)}')
    for (t, o), k in collections.Counter((str(r.get('reason'))[:90], r.get('os')) for s in G for r in s if r.get('ev') == 'stop').most_common(6): print(f'  stop x{k} {o}: {t}')
