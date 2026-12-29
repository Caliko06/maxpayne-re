#!/usr/bin/env python3
"""A package with this tree's page files and another package's engine and game: python3 tools/weak/pagedist.py <package> <new package>
What tools/build_public.py does to the page, without its other steps (seconds, not minutes). The big files are APFS clones. For tests only."""
import hashlib, re, shutil, subprocess, sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2]); root = Path(__file__).resolve().parents[2]; web = root / 'web'
if dst.exists(): shutil.rmtree(dst)
subprocess.run(['cp', '-cR', str(src), str(dst)], check=True)
old = (src / 'index.html').read_text(); said = re.search(r'<head>\s*<script>(window\.RN_[^<]*)</script>', old)[1]; v = re.search(r'RN_V="(\w+)"', said)[1]      # what the build told the page
have = next((src / 'b').iterdir()); files = {p.name: p.read_bytes().replace(b'url(fonts/', b'url(/fonts/') for p in web.iterdir() if p.suffix in ('.js', '.css') and p.name != 'coi-serviceworker.js'}
files['lite.js'] = files['lite.js'].replace(b'`out/${', b'`/out/${'); files['pipes.json'] = (have / 'pipes.json').read_bytes()
b = 'b/' + hashlib.md5(b''.join(n.encode() + d for n, d in sorted(files.items()))).hexdigest()[:10]
shutil.rmtree(dst / 'b'); (dst / b).mkdir(parents=True)
for n, d in files.items(): (dst / b / n).write_bytes(d)
page = (web / 'index.html').read_text().replace('<head>', f'<head>\n<script>{said}</script>', 1).replace('href="manifest.json"', 'href="app.webmanifest"')
page = page.replace('"out/maxpayne.js"', f'"out/{v}/maxpayne.js"').replace("mpFetch('out/maxpayne.wasm'", f"mpFetch('out/{v}/maxpayne.wasm'").replace("mpFetch('out/lite/maxpayne.wasm'", f"mpFetch('out/{v}/lite/maxpayne.wasm'")
page = re.sub(r'(<script src|<link rel="stylesheet" href|<link rel="preload" as="script" href)="([\w.-]+)"', lambda m: f'{m[1]}="{b}/{m[2]}"', page)
(dst / 'index.html').write_text(page)
for p in dst.glob('index.html.*'): p.unlink()
print(dst, b, 'engine', v)
