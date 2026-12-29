#!/usr/bin/env python3

"""Did the fast drawing help the players who have it? Visits of one build that saw a picture: how many played a minute, how smooth, how many stopped,
'fast' against 'plain' (web/index.html FAST_SHARE), by system.   tools/crash/fast_share.py <RN_V> [UTC day ...]   (rclone remote r2:, read only; SINCE=2h reads only the newest)
       tools/crash/fast_share.py <RN_V> --files day.ndjson ...
The frame times count game steps: 'fast' takes 30 a second and draws a picture between them, so 33 ms there is right; compare minute and stops."""
import collections, datetime as dt, json, os, pathlib, subprocess, sys, tempfile
v, rest = sys.argv[1], sys.argv[2:]
if rest[:1] == ['--files']: text = ''.join(open(f).read() for f in rest[1:])
else:
    with tempfile.TemporaryDirectory() as tmp:   # copy, not cat: cat reads thousands of small files one after another
        for d in rest or [dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%d')]:
            subprocess.run(['rclone', 'copy', f'r2:maxpayne-crash/funnel/{d}/', f'{tmp}/{d}', '--transfers', '64', '--checkers', '64', '--fast-list', '--use-server-modtime', *(['--max-age', os.environ['SINCE']] if os.environ.get('SINCE') else [])], check=True)
        text = '\n'.join(f.read_text() for f in pathlib.Path(tmp).rglob('*') if f.is_file())
visits = collections.defaultdict(dict)
for line in text.splitlines():
    try: r = json.loads(line)
    except ValueError: continue
    if r.get('v') == v: visits[r['sid']].setdefault(r['ev'], r)
groups = collections.defaultdict(list)
for x in visits.values():
    r = x.get('perf') or x.get('run') or x.get('stop')
    if r and r.get('gpu_path') in ('fast', 'plain', 'auto', 'auto-on', 'auto-off'): groups[(r['os'], r['gpu'].split(' ')[0], r['gpu_path'])].append(x)
mid = lambda a: sorted(a)[len(a) // 2] if a else 0
print(f"{'system':10}{'renderer':10}{'drawing':9}{'visits':>7}{'minute':>8}{'stops':>7}{'frame p50':>11}{'p95':>7}")
for (o, g, path), xs in sorted(groups.items()):
    ran = [x for x in xs if 'run' in x]; perf = [x['perf'] for x in ran if 'perf' in x]
    print(f"{o:10}{g or '-':10}{path:9}{len(xs):7}{100 * len(perf) / max(1, len(ran)):7.0f}%{sum('stop' in x for x in xs):7}{mid([p['ft50'] for p in perf]):11.1f}{mid([p['ft95'] for p in perf]):7.1f}")
