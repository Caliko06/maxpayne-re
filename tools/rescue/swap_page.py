"""Put this checkout's page into an existing --cdn package, engine and game data untouched: seconds and 1 MB, where a package takes minutes.
For tests of page changes only (scripts go in unminified), never for an upload. python tools/rescue/swap_page.py <package>"""
import re
import shutil
import sys
from pathlib import Path

web, dist, b = Path(__file__).resolve().parents[2] / 'web', Path(sys.argv[1]), 'b/lane'
old = (dist / 'index.html').read_text()
v = re.search(r'RN_V="(\w+)"', old)[1]
head = re.search(r'window\.RN_PUBLIC=1[^<]*', old)[0]
shutil.rmtree(dist / b, ignore_errors=True)
(dist / b).mkdir(parents=True)
for p in web.iterdir():
    if p.suffix in ('.js', '.css') and p.name != 'coi-serviceworker.js':
        text = p.read_text().replace('url(fonts/', 'url(/fonts/')
        (dist / b / p.name).write_text(text.replace('`out/${', '`/out/${') if p.name == 'lite.js' else text)
page = (web / 'index.html').read_text().replace('<head>', f'<head>\n<script>{head}</script>', 1).replace('href="manifest.json"', 'href="app.webmanifest"')
for f in ('src="out/', 'href="out/', "mpFetch('out/"):
    page = page.replace(f + 'maxpayne', f + v + '/maxpayne').replace(f + 'lite/', f + v + '/lite/')
page = re.sub(r'(<script src|<link rel="stylesheet" href|<link rel="preload" as="script" href)="([\w.-]+)"', lambda m: f'{m[1]}="{b}/{m[2]}"', page)
(dist / 'index.html').write_text(page)
print(f'{dist}: page of this checkout over engine {v}')
