#!/usr/bin/env python3
"""A test package in seconds: a finished package (tools/build_public.py --cdn) with this checkout's page over it. The engine, the images and the
game data stay the base's (copied without using disk, APFS). For tests only: an upload is built by build_public.py.
Usage: python3 tools/page_over.py <base package> <new package> [--sed 'file.js:::old:::new' ...]"""
import gzip, hashlib, json, re, shutil, subprocess, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]; web = ROOT / 'web'; sys.path.insert(0, str(ROOT / 'tools'))
from build_public import first_paint, lists
base, dist, seds = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), [s.split(':::') for s in sys.argv[4:]] if '--sed' in sys.argv else []
if dist.exists():
    if not (dist / '.page_over').is_file(): raise SystemExit(f'{dist} was not made by page_over.py: not replaced')
    shutil.rmtree(dist)
dist.parent.mkdir(parents=True, exist_ok=True)
subprocess.run(['cp', '-Rc', str(base), str(dist)], check=True); (dist / '.page_over').write_text(str(base))
base_html = (dist / 'index.html').read_text()
head = '<script>window.RN_PUBLIC=1' + re.search(r'window\.RN_PUBLIC=1(.*?</script>)', base_html)[1]; v = re.search(r'RN_V="(\w+)"', head)[1]
seeds = ''.join(re.findall(r'<script>window\.RN_SEED(?:_PHONE)?=.*?</script>', base_html))
shutil.rmtree(dist / 'b')
tmp = dist / 'tmp-page'; tmp.mkdir(); files = [p for p in sorted(web.iterdir()) if p.suffix in ('.js', '.css') and p.name not in ('coi-serviceworker.js', 'hop_sw.js')]
for p in files: shutil.copy2(p, tmp / p.name)
for p in sorted(web.glob('menu_*.json')): d = p.read_bytes(); (dist / p.name).write_bytes(d); (dist / (p.name + '.gz')).write_bytes(gzip.compress(d, 6, mtime=0))
(tmp / 'index.html').write_text((web / 'index.html').read_text().replace('<head>', '<head>\n' + seeds + head, 1).replace('href="manifest.json"', 'href="app.webmanifest"'))
(tmp / 'lite.js').write_text((tmp / 'lite.js').read_text().replace('`out/${', '`/out/${'))
for f, old, new in seds:
    s = (tmp / f).read_text(); assert old in s, f'{f}: {old}'; (tmp / f).write_text(s.replace(old, new))
mini = lambda x: subprocess.run(['node', str(ROOT / 'tools/minify.mjs'), str(ROOT / 'build/maps/over'), *map(str, x)], check=True)
mini([tmp / p.name for p in files])
data = {p.name: (tmp / p.name).read_bytes().replace(b'url(fonts/', b'url(/fonts/') for p in files}
if (dist / 'pipes.json').is_file(): data['pipes.json'] = (dist / 'pipes.json').read_bytes()
b = 'b/' + hashlib.md5(b''.join(n.encode() + d for n, d in sorted(data.items()))).hexdigest()[:10]; (dist / b).mkdir(parents=True)
page = (tmp / 'index.html').read_text()
for x in ('src="out/', 'href="out/'): assert x in page, x; page = page.replace(x, x + v + '/')      # the wasm's address is MP_WASM_OUT, from RN_V
page = first_paint(page, data['boot.css'].decode())
page = re.sub(r'(<script src|<link rel="stylesheet" href|<link rel="preload" as="script" href)="([\w.-]+)"', lambda m: f'{m[1]}="{b}/{m[2]}"', page)
(tmp / 'index.html').write_text(page); mini([tmp / 'index.html']); (dist / 'index.html').write_bytes((tmp / 'index.html').read_bytes()); lists(dist)
for n, d in data.items():
    for t in (dist / b / n, dist / n): t.write_bytes(d); Path(str(t) + '.gz').write_bytes(gzip.compress(d, 6, mtime=0))
(dist / 'index.html.gz').write_bytes(gzip.compress((dist / 'index.html').read_bytes(), 6, mtime=0)); shutil.rmtree(tmp)
print(dist, b, 'engine', v)
