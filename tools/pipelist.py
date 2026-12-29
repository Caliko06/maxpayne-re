#!/usr/bin/env python3
"""web/pipes.json (not in git: shader text made from the game): every pipeline of the game, so that it is compiled during the load (web/gpu.js pipesEarly).
Made from console logs of runs with ?pipelist=1:   tools/pipelist.py <console.log> ... [--out web/pipes.json]     (GATE: tools/campaign3.sh <package> <out> pipelist=1)
An existing --out is added to, not replaced."""
import json, os, re, sys
args = sys.argv[1:]; out = None
if '--out' in args: k = args.index('--out'); out = args[k + 1]; del args[k:k + 2]
parts, pipes = {}, set()
if out and os.path.exists(out): old = json.load(open(out)); L = old['lines']; pipes = set(old['pipes']); parts = {n: ['\n'.join(L[i] for i in p[0]), p[1]] if isinstance(p[0], list) else p for n, p in old['parts'].items()}
had = len(pipes)
for name in args:
    n0 = len(pipes)
    for line in open(name, errors='replace'):
        if m := re.search(r'\bpipepart (\w+) (.*)$', line): parts[m[1]] = json.loads(m[2])
        elif m := re.search(r'\bpipe (\w+_\w+,\w+_\w+,\w+_\w+,[\d,]+)$', line): pipes.add(m[1])
    print(f'{name}: {len(pipes) - n0} new')
pipes = {p for p in pipes if all(n in parts for n in p.split(',')[:3])}
use = {n for p in pipes for n in p.split(',')[:3]}
lines = {}      # each line of shader text once: they share nearly all of them
pack = lambda p: [[lines.setdefault(l, len(lines)) for l in p[0].split('\n')], p[1]] if isinstance(p[0], str) else p
packed = {n: pack(parts[n]) for n in sorted(use)}
text = json.dumps({'lines': list(lines), 'parts': packed, 'pipes': sorted(pipes)}, separators=(',', ':'))
print(f'{len(pipes)} pipelines ({len(pipes) - had} new), {len(use)} parts, {len(text)} bytes')
if out: open(out, 'w').write(text)
