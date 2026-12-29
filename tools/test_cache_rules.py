#!/usr/bin/env python3
"""The cache rule, without a network: builds a tiny package with the real tools/build_public.py and records what both uploaders
would send. A year only on names that change with their bytes, a day only on the original game files,
no-cache on every other name, the page last, and the page asks only for versioned scripts and engine.
Usage: python3 tools/test_cache_rules.py [built --cdn package]   """
import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import types

import build_public
import upload_api
import upload_r2 as up

VERSIONED = re.compile(r'(b/[0-9a-f]{10}|out/[0-9a-f]{10}|game-z)/|packs/.*\.br$')

WASM = b'\0asm\1\0\0\0'   # an empty module: the package step reads the engine (tools/recomp/scalar_wasm.mjs)
PACK_INDEX = b'p 1 x'   # one segment; the id is what level_pack.check() reads from the bytes
PACK = 'p-' + hashlib.sha256(PACK_INDEX + hashlib.sha256(b'x').digest()).hexdigest()[:16]


def want(key):
    return (up.YEAR if VERSIONED.match(key) else up.DAY if key.startswith('game/') else up.NO).split(': ', 1)[1]


def package(t, js=b'js'):
    """web/ as it is, a made-up engine and game."""
    if not (t / 'web').exists():
        (t / 'web').mkdir()
        for p in (build_public.ROOT / 'web').iterdir():
            if p.name != 'out':
                (t / 'web' / p.name).symlink_to(p)
    for rel, data in (('web/out/maxpayne.js', js), ('web/out/maxpayne.wasm', WASM), ('web/out/maxpayne.deferred.wasm', WASM),
                      ('web/out/lite/maxpayne.js', b'lite'), ('web/out/lite/maxpayne.wasm', WASM), ('build/img/MaxPayne.exe', b'pe'),
                      ('build/packs/packs.tsv', b'a\tb\t' + PACK.encode()), (f'build/packs/{PACK}/0.br', b'x'), (f'build/packs/{PACK}/index.tsv', PACK_INDEX),
                      ('game/x_data.ras', bytes(2 << 20))):
        (t / rel).parent.mkdir(parents=True, exist_ok=True)
        (t / rel).write_bytes(data)
    build_public.ROOT = t
    sys.modules['launcher_assets'] = types.SimpleNamespace(GameFiles=lambda _: types.SimpleNamespace(find=lambda rel: (rel, False), raw=str.encode))
    build_public.build(t / 'game', t / 'dist', cdn=True)
    return t / 'dist'


def check(dist):
    passes, _ = up.plan(dist)
    bad, runs = [], {'upload_api': [(k, dict(h)['Cache-Control']) for _, k, _, h, _ in upload_api.rows_of(dist, passes, up.VALID_PASSES)]}
    sent = runs['upload_r2'] = []

    def fake(cmd, **_):
        cc = next(a.split(': ', 1)[1] for a in cmd if a.startswith('Cache-Control: '))
        keys = Path(cmd[cmd.index('--files-from-raw') + 1]).read_text().split('\n')[:-1] if cmd[1] == 'copy' else [cmd[3].split('/', 1)[1]]
        sent.extend((k, cc) for k in keys)
    real, subprocess.run = subprocess.run, fake
    try:
        up.upload('test', dist, passes, up.VALID_PASSES)
    finally:
        subprocess.run = real
    for name, rows in runs.items():
        bad += [f'{name} {k}: {cc!r}, expected {want(k)!r}' for k, cc in rows if cc != want(k)]
        keys = [k for k, _ in rows]
        if max(i for i, k in enumerate(keys) if VERSIONED.match(k)) > keys.index('index.html'):
            bad.append(f'{name}: index.html goes up before a file it names')
    if {k for k, _ in runs['upload_api']} != {k for k, _ in sent}:
        bad.append('upload_api and upload_r2 send different objects')
    for name, rows in runs.items():   # a page of an older build still asks for these: never a real engine (tools/build_public.py STALE_WASM)
        last = [k for k, _ in rows][-4:]
        if set(last) != {k for keys in up.STALE.values() for k in keys}:
            bad.append(f'{name}: the old engine names do not go up last: {last}')
    if not up.with_named({'page'}) >= {'page', 'engine', 'scripts', 'stale'}:
        bad.append('--only page leaves out the folders the page names')
    page = (dist / 'index.html').read_text()
    for ref in re.findall(r'<script src="([^"]+)"|<link rel="stylesheet" href="([^"]+)"', page):
        ref = ref[0] or ref[1]
        if '${' in ref:      # the page's own retry writes a script tag from a template (index.html, 'page script again'): no file is named there
            continue
        if not VERSIONED.match(ref) or not (dist / ref).is_file():
            bad.append(f'index.html asks for {ref}: not versioned, or not in the package')
    return bad, len(sent)


def check_live(dist):
    """upload_r2.engine_is_live against a made-up site: only the very same engine may skip the check of its sources."""
    site, page = {}, (dist / 'index.html').read_bytes()
    for p in (dist / 'out').rglob('*'):
        if p.is_file() and p.suffix not in ('.br', '.gz'):
            site['/' + p.relative_to(dist).as_posix()] = Path(f'{p}.br').read_bytes() if p.suffix == '.wasm' else p.read_bytes()

    def ask(files, page=page, enc='br'):
        def get(url, headers=None, **_):
            path = url.removeprefix('https://x')
            body = page if path == '/' else files.get(path)
            return (200, {'content-encoding': enc} if path.endswith('.wasm') else {}, body, '') if body is not None else (404, {}, b'', '')
        return up.engine_is_live(dist, 'https://x', get)
    v = up.engine_version(dist)
    bad = [f'the live engine is refused: {ask(site)}'] if ask(site) else []
    names = [k for k in site if k.startswith(f'/out/{v}/')]
    if len(names) < 5:
        bad.append(f'only {len(names)} engine files compared')
    bad += [f'{k}: a changed byte passes' for k in names if not ask({**site, k: site[k] + b'!'})]
    bad += [f'{k}: missing on the site passes' for k in names if not ask({n: d for n, d in site.items() if n != k})]
    bad += [f'{why} passes' for why, ok in (('another engine version', ask(site, page.replace(v.encode(), b'0' * 10))), ('a site with no version', ask(site, b'')),
                                            ('no network', up.engine_is_live(dist, 'https://x', lambda *a, **k: (0, {}, b'', 'down'))), ('a wasm not sent as br', ask(site, enc='gzip'))) if not ok]
    return bad


if len(sys.argv) > 1:
    bad, n = check(Path(sys.argv[1]).resolve())
else:
    with tempfile.TemporaryDirectory() as t:
        t = Path(t).resolve()
        bad, n = check(package(t))
        bad += check_live(t / 'dist')
        v = re.search(r'RN_V="(\w+)"', (t / 'dist/index.html').read_text())[0]
        if v in (package(t, b'js2') / 'index.html').read_text():
            bad.append('a new engine js keeps the old address')
print('\n'.join('FAIL ' + b for b in bad) or f'cache rules PASS: {n} objects, both uploaders')
sys.exit(bool(bad))
