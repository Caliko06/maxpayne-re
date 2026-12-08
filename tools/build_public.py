#!/usr/bin/env python3
"""Static package. Reuses RE-NFSU build_public.py manifest and data_chunks.py gzip representations.
Usage: python3 tools/build_public.py [--game ~/Games/maxpayne] [--dist build/public] [--cdn] [--compact]
Two shapes: the default pieces (data-chunks/) feed tools/static_server.py, which reassembles /game/<path> itself.
--cdn writes the game tree raw at game/ instead: an object store has no reassembler, and host/files.c Range-reads
/game/<path> (web/index.html:168, web/opfs.js files()), which R2 answers with 206. tools/upload_r2.py needs --cdn.
--compact leaves the HD pack (data/database/, 1.1 GB) and movies/ out of the game tree (build/public-compact by default): the tree
every profile but full reads (web/opfs.js skipAsset), to inspect or test a small static package. It combines with --cdn.
Game bytes remain gitignored; either shape needs COOP/COEP (docs/hosting.md). web/coi-serviceworker.js stays at the root,
unversioned: the page registers it by that name and its scope is the folder it is served from.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading

ROOT = Path(__file__).resolve().parents[1]
BLOCK = 256 << 10  # host/files.c BLOCK: normal reads fetch exactly one piece, large reads assemble adjacent pieces.


def sha(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def write_json(path, obj):
    path.write_text(json.dumps(obj, separators=(',', ':')))


def brotli_file(src, dst):
    """q11, 16 MB window (the engine's setting); the brotli tool, else the python module (the Air has only that)."""
    if shutil.which('brotli'):
        subprocess.run(['brotli', '-q', '11', '-w', '24', '-f', '-o', str(dst), str(src)], check=True)
    else:
        import brotli
        Path(dst).write_bytes(brotli.compress(Path(src).read_bytes(), quality=11, lgwin=24))


ZPIECE = 1 << 20   # goes in game-z.json as "piece" (host/files.c web_read)
# The pieces the engine reads, by itself and in this order, before its first frame on every menu boot (archive headers and
# directories: a cold desktop run, 2026-12-07, 8 of the first 9 requests; x_music only with music): web/index.html fetches them
# into the HTTP cache while the engine starts, so the engine's synchronous reads find them there. [file, piece index].
BOOT_PIECES = [('x_data.ras', 0), ('x_english.ras', 0), ('x_music.ras', 0), ('x_english.ras', 385), ('x_english.ras', 386),
               ('x_data.ras', 143), ('x_english.ras', 392), ('x_english.ras', 393)]
ZKEEP = 0.85       # a file goes as pieces only if they are at most 85 % of its bytes (x_english.ras 98 %, x_level1.ras 93 % stay raw)


def gzip_pieces(dist, files):
    """Range answers are never compressed, so x_data.ras crossed the wire raw (100 MB of a phone's 160 MB load, 36-52 % as
    gzip). Port of nfsu.cc's data-chunks: compressible files also go as 1 MB gzip pieces named by their sha256, served with
    Content-Encoding: gzip (the browser decodes them) at game-z/<sha>.gz. Pieces are kept in build/game-z between builds."""
    store = ROOT / 'build/game-z'
    store.mkdir(parents=True, exist_ok=True)
    (dist / 'game-z').mkdir()

    def pack(row):
        rel, path = row
        names, zbytes = [], 0
        with path.open('rb') as f:
            while raw := f.read(ZPIECE):
                name = hashlib.sha256(raw).hexdigest()
                piece = store / (name + '.gz')
                if not piece.exists():
                    # Write to a unique temp file then atomically replace
                    tmp = piece.with_name(f"{piece.name}.{threading.get_ident()}.tmp")
                    tmp.write_bytes(gzip.compress(raw, compresslevel=9, mtime=0))
                    os.replace(tmp, piece)
                names.append(name)
                zbytes += piece.stat().st_size
        return rel, names, zbytes <= ZKEEP * path.stat().st_size

    out = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for rel, names, keep in pool.map(pack, [r for r in files if r[1].stat().st_size >= ZPIECE]):
            if keep:
                out['game/' + rel] = names
                for name in names:
                    target = dist / 'game-z' / (name + '.gz')
                    if not target.exists():
                        target.hardlink_to(store / (name + '.gz'))
    boot = [['game/' + f, out['game/' + f][i]] for f, i in BOOT_PIECES if 'game/' + f in out and i < len(out['game/' + f])]
    return {'piece': ZPIECE, 'files': out, 'boot': boot}


def boot_bundles(dist, game, source):
    """web/prefetch.json lists ~165 small game files the boot and first menu read whole: 165 requests (about 3 s through a 40 ms
    link). The package gets them as two files named by their hash, the HD pack's (104 files, only the full profile reads them,
    web/opfs.js skipAsset) and the rest, each with an index in prefetch.json "bundles": [{url, files: [[/game/path, offset, size]]}].
    The page cuts them into the same blobs the per-file path made; a package without "bundles" (tools/serve.py) keeps that path."""
    pre = json.loads(source.read_text())
    groups = {False: [], True: []}
    for p in pre['whole']:
        if (game / p[len('/game/'):]).is_file():
            groups[bool(re.match(r'/game/data/database/', p, re.I))].append(p)
    bundles = []
    for hd, paths in groups.items():
        if not paths:
            continue
        blob, rows = bytearray(), []
        for p in paths:
            data = (game / p[len('/game/'):]).read_bytes()
            rows.append([p, len(blob), len(data)])
            blob += data
        name = f'boot-{"hd-" if hd else ""}{hashlib.sha256(blob).hexdigest()[:12]}.bin'
        (dist / name).write_bytes(blob)
        bundles.append({'url': '/' + name, 'hd': hd, 'files': rows})
    write_json(dist / 'prefetch.json', {**pre, 'bundles': bundles})


COMPACT_SKIP = re.compile(r'^(data/database|movies)(/|$)', re.I)   # web/opfs.js hdPack + noMovies


def build(game, dist, cdn=False, compact=False):
    # The package is generated: a rerun replaces it (the previous one is only pieces of the same game data).
    if dist.exists():
        shutil.rmtree(dist)
    dist.mkdir(parents=True)
    web = ROOT / 'web'
    for path in sorted(web.iterdir()):
        if path.is_file() and not path.name.startswith('.') and path.name != 'manifest.json':
            shutil.copy2(path, dist / path.name)
    for alias in ('apple-touch-icon.png', 'apple-touch-icon-precomposed.png'):
        shutil.copy2(web / 'icon-180.png', dist / alias)
    shutil.copytree(web / 'fonts', dist / 'fonts')
    (dist / 'launcher').mkdir()
    shutil.copy2(web / 'launcher/chapters.json', dist / 'launcher/chapters.json')
    logo = web / 'launcher/art2/private/logo.webp'
    if logo.exists():
        target = dist / 'launcher/art2/private/logo.webp'
        target.parent.mkdir(parents=True)
        shutil.copy2(logo, target)
    # Build flag is local packaging configuration, not a separate launcher or a game patch.
    index = dist / 'index.html'
    index.write_text(index.read_text().replace('<head>', '<head>\n<script>window.RN_PUBLIC=1</script>', 1)
                     .replace('href="manifest.json"', 'href="app.webmanifest"'))
    shutil.copy2(web / 'manifest.json', dist / 'app.webmanifest')
    (dist / 'out').mkdir()
    for name in ('maxpayne.js', 'maxpayne.wasm'):
        shutil.copy2(web / 'out' / name, dist / 'out' / name)
    wasm = dist / 'out/maxpayne.wasm'
    br = web / 'out/maxpayne.wasm.br'
    if br.exists() and br.stat().st_mtime >= (web / 'out/maxpayne.wasm').stat().st_mtime:
        shutil.copy2(br, Path(str(wasm) + '.br'))
    else:
        subprocess.run(['brotli', '-q', '11', '-w', '24', '-f', '-k', str(wasm)], check=True)
    # The page asks for the glue and the wasm with the same ?v=<hash>: a browser that kept an older maxpayne.js (Cloudflare gave
    # max-age=14400 once) never pairs it with a newer wasm ("import function a:I must be callable", OWNER 2026-11-20).
    v = hashlib.md5(Path(str(wasm) + '.br').read_bytes()).hexdigest()[:10]
    # Every page script carries its own ?v=<hash> too: input.js and launcher.js cached for 4 h ran against a newer wasm and
    # page (menu cursor off, 2026-12-04), since Browser Cache TTL overrides no-cache.
    # window.RN_RAW: the engine's decoded size for the progress bar (an object store sends no X-Raw-Length, tools/serve.py does).
    page = index.read_text().replace('<script>window.RN_PUBLIC=1</script>', f'<script>window.RN_PUBLIC=1;window.RN_V="{v}";window.RN_RAW={wasm.stat().st_size}</script>', 1)
    assert f'window.RN_V="{v}"' in page
    for ref in ('src="out/maxpayne.js"', "mpFetch('out/maxpayne.wasm'"):
        assert ref in page, ref
    page = page.replace('src="out/maxpayne.js"', f'src="out/maxpayne.js?v={v}"').replace("mpFetch('out/maxpayne.wasm'", f"mpFetch('out/maxpayne.wasm?v={v}'")
    page = re.sub(r'<script src="([\w./-]+\.js)">', lambda m: f'<script src="{m[1]}?v={hashlib.md5((dist / m[1]).read_bytes()).hexdigest()[:10]}">', page)
    index.write_text(page)
    (dist / 'img').mkdir()
    images = []
    for path in sorted((ROOT / 'build/img').iterdir()):
        if path.is_file() and path.suffix.lower() in ('.exe', '.dll'):
            shutil.copy2(path, dist / 'img' / path.name)
            row = [path.name, path.stat().st_size]
            if cdn:
                # The edge sends .exe/.dll as they are (8.2 MB on the wire, 2026-12-07): the Brotli bytes go up under their own
                # name with Content-Encoding: br (tools/upload_r2.py 'img' pass, like out/maxpayne.wasm); the page reads row[2].
                br = dist / 'img' / (path.name + '.br')
                brotli_file(path, br)
                row.append('/img/' + br.name)
            images.append(row)
    write_json(dist / 'img-files.json', images)
    # Virtual data/menu/menu.txt is synthesized inside host/files.c from the user's x_data.ras (no edge-cached a_cheats.ras).
    files = [(p.relative_to(game).as_posix(), p) for p in sorted(game.rglob('*'))
             if p.is_file() and not p.name.startswith('.') and p.relative_to(game).as_posix() != 'a_cheats.ras']
    if compact:
        files = [row for row in files if not COMPACT_SKIP.match(row[0])]
    files.sort()
    if cdn:
        # An object store serves bytes, not an assembly of pieces: keep the tree the page asks for, /game/<rel>.
        for rel, path in files:
            target = dist / 'game' / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                target.hardlink_to(path)      # same volume: no second copy of 2.1 GB while the upload runs
            except OSError:
                shutil.copy2(path, target)
    else:
        pieces = dist / 'data-chunks'
        pieces.mkdir()

        def pack(row):
            rel, path = row
            chunks, source = [], hashlib.sha256()
            with path.open('rb') as f:
                while raw := f.read(BLOCK):
                    source.update(raw)
                    name = hashlib.sha256(raw).hexdigest()
                    piece = pieces / (name + '.gz')
                    if not piece.exists():
                        tmp = piece.with_name(f"{piece.name}.{threading.get_ident()}.tmp")
                        tmp.write_bytes(gzip.compress(raw, compresslevel=6, mtime=0))
                        os.replace(tmp, piece)
                    chunks.append(name)
            return 'game/' + rel, {'size': path.stat().st_size, 'sha256': source.hexdigest(), 'chunks': chunks}

        with ThreadPoolExecutor(max_workers=3) as pool:
            chunks = dict(pool.map(pack, files))
        write_json(dist / 'data-chunks.json', {'block': BLOCK, 'files': chunks})
    boot_bundles(dist, game, web / 'prefetch.json')
    write_json(dist / 'game-z.json', gzip_pieces(dist, files))
    packs = ROOT / 'build/packs'   # tools/level_pack.py: packs.tsv + packs/<id>/ (index.tsv, <k>.br), content-addressed names
    if (packs / 'packs.tsv').is_file():
        shutil.copy2(packs / 'packs.tsv', dist / 'packs.tsv')
        for line in (packs / 'packs.tsv').read_text().splitlines():
            pid = line.split('\t')[2]
            shutil.copytree(packs / pid, dist / 'packs' / pid)
    write_json(dist / 'game-files.json', [[rel, path.stat().st_size] for rel, path in files])
    write_json(dist / 'extra-files.json', [])
    write_json(dist / 'save-files.json', [])
    # Materialize only the launcher's referenced original assets; the server no longer needs an archive parser.
    import launcher_assets
    assets = launcher_assets.GameFiles(str(game))
    chapters = (web / 'launcher/chapters.json').read_text()
    paths = set(re.findall(r'"path":\s*"([^"]+)"', chapters))
    paths.update(['data/menu/bitmaps/Menu_bg_Mainmenu.tga.png', 'data/menu/bitmaps/cursor.pcx.png',
                  'data/menu/bitmaps/cursor_alpha.pcx.png'])
    audio = (web / 'launcher-audio.js').read_text().split('const FILES = {', 1)[1].split('};', 1)[0]
    for base, rel in re.findall(r"[\w]+:\s*([SM])\s*\+\s*'([^']+)'", audio):
        paths.add('data/database/' + ('sounds/' if base == 'S' else 'music/') + rel)
    for rel in sorted(paths):
        src, png = assets.find(rel)
        if src is None:
            raise ValueError('missing launcher asset: ' + rel)
        target = dist / 'gamefile' / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(assets.png(src) if png else assets.raw(src))
    # Precompress engine/images/text once. Game pieces already have an independent gzip representation, and the raw
    # game tree is read with Range, which a Content-Encoding sibling would not help (the page never asks for *.gz).
    for path in sorted(dist.rglob('*')):
        if path.is_file() and not path.is_relative_to(dist / 'game') and \
                path.suffix.lower() in ('.js', '.json', '.html', '.css', '.dll', '.exe', '.webmanifest'):
            Path(str(path) + '.gz').write_bytes(gzip.compress(path.read_bytes(), compresslevel=6, mtime=0))
    (dist / '_headers').write_text('/*\n  Cross-Origin-Opener-Policy: same-origin\n'
        '  Cross-Origin-Embedder-Policy: require-corp\n  Cross-Origin-Resource-Policy: same-origin\n'
        '/data-chunks/*\n  Content-Encoding: gzip\n  Content-Type: application/octet-stream\n'
        '/game-z/*\n  Content-Encoding: gzip\n  Content-Type: application/octet-stream\n')
    manifest = [[p.relative_to(dist).as_posix(), p.stat().st_size, sha(p)] for p in sorted(dist.rglob('*')) if p.is_file()]
    write_json(dist / 'manifest.json', {'format': 'mp-cdn-1' if cdn else 'mp-local-1', 'block': BLOCK,
        'sourceBytes': sum(p.stat().st_size for _, p in files), 'files': manifest, 'bytes': sum(r[1] for r in manifest),
        'credits': ['RE-NFSU tools/build_public.py and tools/data_chunks.py (4f461be)',
                    'WebGL 2: webgpu-js (MIT), adapted by RE-NFSU (12d05ab) and Max Payne']})
    print(f'{dist}: {len(manifest)} files, {sum(r[1] for r in manifest) / 1e6:.1f} MB; '
          f'{len(files)} source files, wasm br {Path(str(wasm) + ".br").stat().st_size / 1e6:.1f} MB')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--game', type=Path, default=Path.home() / 'Games/maxpayne')
    parser.add_argument('--dist', type=Path, default=None, help='output directory; defaults to build/public-cdn if --cdn, else build/public')
    parser.add_argument('--cdn', action='store_true', help='raw game/ tree for an object store (tools/upload_r2.py)')
    parser.add_argument('--compact', action='store_true', help='no data/database/ (HD pack) and no movies/; default dist build/public-compact')
    args = parser.parse_args()
    dist = args.dist.resolve() if args.dist else (ROOT / 'build/public-compact' if args.compact else
                                                  ROOT / 'build/public-cdn' if args.cdn else ROOT / 'build/public')
    build(args.game.resolve(), dist, args.cdn, args.compact)
