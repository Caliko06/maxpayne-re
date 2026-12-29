#!/usr/bin/env python3
"""Upload a --cdn package (tools/build_public.py --cdn) to a Cloudflare R2 bucket, or print its blueprint.
Usage: tools/upload_r2.py <bucket> [--dist build/public-cdn] [--only page,engine] [--dry-run] [--owner-go]
       tools/upload_r2.py <bucket> --verify-live https://maxpayne.cc [--dist build/public-cdn] [--compare-dist]
The pass list is the blueprint: every file in the package lands in exactly one pass, and the dry run fails if one does not
(the shell filters this replaces dropped out/maxpayne.js and launcher/chapters.json: rclone's * stops at a slash).
Run live upload ONLY with the OWNER's go (AGENTS.md): needs BOTH MP_OWNER_GO=1 and --owner-go. Needs rclone with a remote named "r2" (s3, provider Cloudflare, the
R2 token, endpoint https://<account id>.r2.cloudflarestorage.com). Port of RE-NFSU tools/upload_r2.sh.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

from build_public import SCALAR_MODULES, WASM_MODULES

ROOT = Path(__file__).resolve().parents[1]
DAY = 'Cache-Control: public, max-age=86400'
NO = 'Cache-Control: no-cache'
YEAR = 'Cache-Control: public, max-age=31536000, immutable'


PAGE_REQUIRED = ('index.html', 'crash.js', 'coi-serviceworker.js', 'opfs.js', 'hop.html', 'hop_sw.js')
# The wasm is two files (tools/recomp/x2w_rs split): what boot needs, and the cold functions the page streams after it.
# out/lite/maxpayne.wasm: the one-module engine for browsers without SharedArrayBuffer (RN_LITE=1).
BASE_ENGINE = tuple('out/' + name for name in WASM_MODULES)
SCALAR_ENGINE = tuple('out/' + name for name in SCALAR_MODULES)
ENGINE = SCALAR_ENGINE + BASE_ENGINE
# The one rule: YEAR only where the name changes with the bytes, DAY only for the original 2001 game files, NO for every other name.
# Upload order: the page after everything it names, since it names the rest (a name asked for before it exists leaves a 404 at the edge).
ORDER = ('game', 'gamez', 'packs', 'assets', 'img', 'engine', 'scripts', 'page', 'stale')
VALID_PASSES = set(ORDER)
# {package file: the keys it answers}: the names pages asked for before out/<RN_V>/ (tools/build_public.py STALE_WASM). After the page:
# they send an old page to the new one.
STALE = {'stale/maxpayne.js': ('out/maxpayne.js', 'out/lite/maxpayne.js'), 'stale/maxpayne.wasm': ('out/maxpayne.wasm', 'out/lite/maxpayne.wasm')}


def with_named(only):
    """The page never goes up without the folders it names."""
    return only | {'engine', 'scripts', 'stale'} if 'page' in only else only


def classify(rel):
    """(pass, why) for one package-relative path; pass None means it never leaves this Mac."""
    name, suffix = rel.rsplit('/', 1)[-1], Path(rel).suffix.lower()
    if name.startswith('.'):
        return None, 'macOS metadata (.DS_Store)'
    if rel in STALE:
        return 'stale', ''
    if rel == '_headers':
        return None, 'Cloudflare Pages syntax; R2 ignores it (the same three headers are zone rules, docs/hosting.md)'
    if re.fullmatch(r'out/(scalar/)?(lite/)?maxpayne[\w.]*', rel):
        return None, 'the page asks for the same files in out/<RN_V>/'
    if re.fullmatch(r'out/[0-9a-f]{10}/.*\.wasm\.br', rel):
        return None, 'its bytes are uploaded under the .wasm name'
    if re.fullmatch(r'out/[0-9a-f]{10}/.*\.wasm', rel):
        return 'engine', ''
    if re.fullmatch(r'(out|b)/[0-9a-f]{10}/.*\.(js|css|bin|json)', rel):
        return 'scripts', ''
    if rel == 'out/split.json':
        return None, 'report of the wasm split; the page never fetches it'
    if rel.startswith('game-z/'):
        return 'gamez', ''
    if rel.startswith('packs/') and suffix == '.br':
        return 'packs', ''
    if rel.startswith('img/') and suffix == '.br':
        return 'img', ''
    if suffix == '.gz':
        return None, 'Content-Encoding twin for tools/static_server.py; the page never requests it (the edge compresses)'
    if rel.startswith('game/'):
        return 'game', ''
    if rel == 'manifest.json':
        return None, 'internal build inventory; the page never fetches it'
    if suffix in ('.html', '.js', '.css', '.json', '.webmanifest', '.md', '.txt', '.xml') or rel == 'packs.tsv':
        return 'page', ''
    return 'assets', ''


def plan(dist):
    """{pass: [(rel, size)]} plus {rel: why} for what stays, and the paths that fell through."""
    passes, skipped, orphan = {}, {}, []
    for path in sorted(dist.rglob('*')):
        if not path.is_file():
            continue
        rel = path.relative_to(dist).as_posix()
        if rel == 'manifest.json':
            skipped[rel] = 'internal build inventory; the page never fetches it'
            continue
        which, why = classify(rel)
        if which is None:
            skipped[rel] = why
        elif which in VALID_PASSES:
            passes.setdefault(which, []).append((rel, path.stat().st_size))
        else:
            orphan.append(rel)
    if orphan:
        raise ValueError('no pass for: ' + ', '.join(orphan[:5]))
    # The page loads crash.js and registers coi-serviceworker.js by name (web/index.html): a package without them boots with no
    # crash reports and no COOP/COEP rescue, so it does not go up.
    page = {rel for rel, _ in passes.get('page', [])}
    missing = [rel for rel in PAGE_REQUIRED if rel not in page]
    if missing:
        raise ValueError('page pass lacks ' + ', '.join(missing) + ': rebuild with tools/build_public.py --cdn')
    if len(passes.get('stale', [])) != len(STALE):
        print('WARN no stale/ in this package (built before 2026-12-24): the answers for old pages already in the bucket stay', file=sys.stderr)
    return passes, skipped


def blueprint(dist, passes, skipped):
    total = sum(size for rows in passes.values() for _, size in rows)
    print(f'{dist}: {sum(len(r) for r in passes.values())} objects, {total / 1e9:.2f} GB, {len(skipped)} files stay local')
    print('| Pass | Objects | Bytes | Header | Sent when |')
    print('|---|---|---|---|---|')
    rules = {
        'game': ('game/**', DAY, 'changed (--checksum); first, so a boot works mid-upload'),
        'gamez': ('game-z/<sha256>.gz (gzip pieces of the compressible game files)', YEAR + ', Content-Encoding: gzip', 'new names only (content-addressed)'),
        'packs': ('packs/<level>-<profile>-<sha>/<k>.br (level packs, tools/level_pack.py)', YEAR + ', Content-Encoding: br, Content-Type: application/octet-stream', 'new names only (content-addressed)'),
        'assets': ('img, gamefile, fonts, launcher art, boot-*.bin…', NO, 'changed (--checksum); all with --resend'),
        'img': ('img/<name>.br = the Brotli bytes of each game image', NO + ', Content-Encoding: br, Content-Type: application/octet-stream', 'changed (--checksum); all with --resend'),
        'page': ('*.html, *.js, *.css, *.json (incl. launcher/*.json), *.webmanifest', NO, 'every time (--ignore-times): the header must reach unchanged bytes'),
        'engine': ('out/<RN_V>/**.wasm ← their .br', YEAR + ', Content-Encoding: br, Content-Type: application/wasm', 'every time, before the page'),
        'scripts': ('b/<hash>/*.{js,css,json}, out/<RN_V>/**.js', YEAR, 'every time, before the page'),
    }
    for which, (label, header, when) in rules.items():
        rows = passes.get(which, [])
        nbytes = sum(s for _, s in rows)
        if which == 'engine' and all((dist / (rel + '.br')).is_file() for rel, _ in rows):
            br_bytes = sum((dist / (rel + '.br')).stat().st_size for rel, _ in rows)
            size_str = f'{br_bytes / 1e6:.1f} MB br ({nbytes / 1e6:.1f} MB raw)'
        else:
            size_str = f'{nbytes / 1e6:.1f} MB'
        print(f'| {which}: {label} | {len(rows)} | {size_str} | {header} | {when} |')
    for which in ('game', 'assets', 'img', 'page'):
        rows = passes.get(which, [])
        print(f'{which} first three: ' + ', '.join(rel for rel, _ in rows[:3]))
    for why in sorted(set(skipped.values())):
        print(f'stays local ({sum(1 for w in skipped.values() if w == why)}): {why}')


def upload(bucket, dist, passes, only, resend=False):
    remote = f'r2:{bucket}'

    def rclone(*args):
        cmd = ['rclone', *args, '--s3-no-check-bucket', '--transfers', '16']
        print('$ ' + ' '.join(cmd[:3]) + ' …', flush=True)
        subprocess.run(cmd, check=True)

    def copy_pass(which, header, fresh):
        rows = passes.get(which, [])
        if not rows or which not in only:
            return
        with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as f:
            f.write('\n'.join(rel for rel, _ in rows) + '\n')
            listing = f.name
        rclone('copy', str(dist), remote, '--files-from-raw', listing, '--ignore-times' if fresh else '--checksum',
               '--header-upload', header, '--progress')
        Path(listing).unlink()

    copy_pass('game', DAY, fresh=False)      # 2.1 GB first: an upload cut short still boots and reaches the first level
    # game-z/: the pieces are named by their bytes, so a name never changes meaning (immutable); stored gzip, decoded by the
    # browser like nfsu.cc's data-chunks. Before the page pass, which carries the game-z.json that points at them.
    if 'gamez' in only and passes.get('gamez'):
        with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as f:
            f.write('\n'.join(rel for rel, _ in passes['gamez']) + '\n')
            listing = f.name
        rclone('copy', str(dist), remote, '--files-from-raw', listing, '--size-only', '--header-upload', YEAR,
               '--header-upload', 'Content-Encoding: gzip', '--header-upload', 'Content-Type: application/octet-stream', '--progress')
        Path(listing).unlink()
    # packs/<id>/<k>.br: level packs (tools/level_pack.py), named by their bytes like game-z, stored brotli, decoded by the
    # browser. Before the page pass, which carries the packs.tsv that points at them; index.tsv goes up with the assets.
    if 'packs' in only and passes.get('packs'):
        with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as f:
            f.write('\n'.join(rel for rel, _ in passes['packs']) + '\n')
            listing = f.name
        rclone('copy', str(dist), remote, '--files-from-raw', listing, '--size-only', '--header-upload', YEAR,
               '--header-upload', 'Content-Encoding: br', '--header-upload', 'Content-Type: application/octet-stream', '--progress')
        Path(listing).unlink()
    copy_pass('assets', NO, fresh=resend)
    # img/*.br: the page asks for them by that name (img-files.json row[2]) and the browser decodes them: the edge sends .exe/.dll
    # with no compression, so the raw names alone cost 8.2 MB of a first visit. A new name, so no edge copy goes stale.
    rows = passes.get('img', [])
    if rows and 'img' in only:
        with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as f:
            f.write('\n'.join(rel for rel, _ in rows) + '\n')
            listing = f.name
        rclone('copy', str(dist), remote, '--files-from-raw', listing, '--ignore-times' if resend else '--checksum', '--header-upload', NO,
               '--header-upload', 'Content-Encoding: br', '--header-upload', 'Content-Type: application/octet-stream', '--progress')
        Path(listing).unlink()
    # out/<RN_V>/<name>.wasm.br -> .wasm: fetched once whole by web/index.html and web/split_loader.js and handed to
    # compileStreaming, which needs application/wasm. The deferred half goes first: the primary one asks for it. A client with no br gets bytes it cannot read (the same
    # bet RE-NFSU made with gzip on speed.wasm); every browser that runs this build sends br.
    # rclone S3/R2 only accepts standard HTTP headers in --header-upload (custom keys like X-Raw-Length fail).
    for rel, _ in passes.get('engine', []) if 'engine' in only else []:
        rclone('copyto', str(dist / (rel + '.br')), f'{remote}/{rel}', '--ignore-times',
               '--header-upload', YEAR, '--header-upload', 'Content-Encoding: br',
               '--header-upload', 'Content-Type: application/wasm')
    copy_pass('scripts', YEAR, fresh=True)
    copy_pass('page', NO, fresh=True)
    for rel, _ in passes.get('stale', []) if 'stale' in only else []:
        for key in STALE[rel]:
            rclone('copyto', str(dist / rel), f'{remote}/{key}', '--ignore-times', '--header-upload', NO,
                   '--header-upload', 'Content-Type: ' + ('application/wasm' if key.endswith('.wasm') else 'text/javascript'))


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def engine_version(dist):
    """window.RN_V as tools/build_public.py writes it: the hash of the engine files."""
    from build_public import engine_version as of
    return of(dist / 'out')


def check_scalar_package(dist, v):
    """Every scalar twin named by the page must be present in its immutable folder."""
    files = [scalar for base, scalar in zip(BASE_ENGINE, SCALAR_ENGINE) if (dist / base).is_file()]
    files = [path for wasm in files for path in (wasm, wasm + '.br')]
    if (dist / 'out/maxpayne.warm.bin').is_file():
        files.append('out/maxpayne.warm.bin')
    issues = []
    for rel in files:
        root = dist / rel
        published = dist / rel.replace('out/', f'out/{v}/', 1)
        if not root.is_file() or not published.is_file() or sha256_file(root) != sha256_file(published):
            issues.append(f'missing or mismatched {rel} in out/{v}/')
    return issues


def check_dist_sync(dist, only, dry_run):
    """Ensure the built --cdn package matches current web/ and web/out/ artifacts when page or engine are targeted."""
    issues = []
    br_dist = dist / 'out/maxpayne.wasm.br'
    if ('engine' in only or 'page' in only):
        if not br_dist.is_file():
            issues.append(f'missing {br_dist}')
        else:
            for rel in BASE_ENGINE:
                d, w = dist / (rel + '.br'), ROOT / 'web' / (rel + '.br')
                if d.is_file() != w.is_file() or d.is_file() and sha256_file(d) != sha256_file(w):
                    issues.append(f'dist/{rel}.br differs from web/{rel}.br')
            v = engine_version(dist)
            idx_text = (dist / 'index.html').read_text() if (dist / 'index.html').is_file() else ''
            if 'RN_RAW_SCALAR' in idx_text:
                issues += check_scalar_package(dist, v)
            if f'window.RN_V="{v}"' not in idx_text:
                issues.append(f'dist/index.html lacks window.RN_V="{v}" matching dist/out/maxpayne.wasm.br')
    if 'page' in only:
        from build_public import minify
        with tempfile.TemporaryDirectory() as tmp:   # the package holds web/ minified: compare with web/ put through the same step
            names = ('crash.js', 'opfs.js', 'coi-serviceworker.js')
            fresh = [Path(shutil.copy(ROOT / 'web' / name, tmp)) for name in names]
            minify(fresh, 'sync')
            issues += [f'dist/{f.name} differs from web/{f.name}' for f in fresh if not (dist / f.name).is_file() or sha256_file(dist / f.name) != sha256_file(f)]
    if issues:
        msg = '; '.join(issues) + ' (rebuild with python3 tools/build_public.py --cdn)'
        if dry_run:
            print(f'WARN dist out of sync: {msg}', file=sys.stderr)
        else:
            sys.exit(f'ERROR dist out of sync: {msg}')


def http_req(url, headers=None, method='GET', data=None, timeout=15):
    req = urllib.request.Request(url, data=data, method=method, headers={'User-Agent': 'MaxPayne-Verify/1.0', **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read(), ''
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read(), ''
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return 0, {}, b'', str(e)


# What must pass before anything goes up: each one exists because its bug reached players once. Seconds.
GATE = (('python3', 'tools/check_contracts.py'), ('python3', 'tools/test_cache_rules.py'), ('node', 'tools/video_options_test.mjs'),
        ('node', 'tools/crash/test_worker.mjs'), ('node', 'tools/stop_screen_test.mjs'))


def tail_calls(wasm):
    """How many wasm tail calls a module has, read from its code by emscripten's own llvm-objdump (None: no such tool here)."""
    emcc = shutil.which('emcc')
    home = Path(emcc).resolve().parent if emcc else Path('/nowhere')
    tool = next((t for t in (home.parent / 'libexec/llvm/bin/llvm-objdump', home.parent / 'bin/llvm-objdump', home / 'llvm/bin/llvm-objdump') if t.is_file()), None)
    if not tool:
        return None
    p = subprocess.Popen([str(tool), '-d', '--no-show-raw-insn', str(wasm)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    n = sum(b'return_call' in line for line in p.stdout)
    return n if p.wait() == 0 else None


def check_old_browsers(dist, only, dry_run):
    """Chrome before 112 and Safari 16-17 refuse a module with one tail call. The 2026-12-24 23:08Z upload had 56,241: built with an x2w_rs
    older than its source, whose own check was as old. So the package's bytes are read here, by another tool. Lite needs JSPI: not checked."""
    if 'engine' not in only:
        return
    files = [dist / rel for rel in ENGINE if 'lite' not in rel and (dist / rel).is_file()]
    with concurrent.futures.ThreadPoolExecutor(2) as ex:
        bad = [f'{f.name}: {"no llvm-objdump to check it with" if n is None else str(n) + " tail calls"}' for f, n in zip(files, ex.map(tail_calls, files)) if n != 0]
    print('FAIL tail calls: ' + '; '.join(bad) if bad else 'ok   no tail calls in the main engine', flush=True)
    if bad and not dry_run:
        sys.exit('gate: nothing uploaded, old browsers would refuse the engine (stale build/cargo-target/release/x2w_rs?)')


def engine_is_live(dist, base=None, get=http_req):
    """'' when every engine file of the package is, byte for byte, the one the site serves now to the players; else what differs.
    A page-only upload then needs no proof of what the engine was built from: it sends no new engine."""
    base = (base or os.environ.get('MP_LIVE') or 'https://maxpayne.cc').rstrip('/')
    st, _, body, err = get(base + '/')
    m = re.search(r'window\.RN_V="([0-9a-f]{10})"', body.decode('utf-8', 'replace')) if st == 200 else None
    if not m:
        return f'{base} gave no engine version ({err or st})'
    v = m[1]
    if v != engine_version(dist):
        return f'the package has engine {engine_version(dist)}, the site {v}'
    expected = list(BASE_ENGINE)
    if (dist / 'out/scalar/maxpayne.wasm').is_file():
        expected += [scalar for rel, scalar in zip(BASE_ENGINE, SCALAR_ENGINE) if (dist / rel).is_file()]
    lack = [rel for rel in expected if not (dist / rel.replace('out/', f'out/{v}/', 1)).is_file()]
    if lack:
        return 'the package lacks ' + ', '.join(lack)
    files = [p for p in sorted((dist / 'out' / v).rglob('*')) if p.is_file() and p.suffix not in ('.br', '.gz')]

    def differs(path):                                      # a .wasm goes up as its .br twin (classify)
        rel, wasm = path.relative_to(dist).as_posix(), path.suffix == '.wasm'
        st, hdr, body, err = get(f'{base}/{rel}', {'Accept-Encoding': 'br' if wasm else 'identity'}, timeout=60)
        mine = Path(str(path) + '.br') if wasm else path
        return '' if st == 200 and mine.is_file() and body == mine.read_bytes() and (not wasm or hdr.get('content-encoding') == 'br') else f'{rel} ({err or st})'
    with concurrent.futures.ThreadPoolExecutor(6) as ex:
        bad = [d for d in ex.map(differs, files) if d]
    return 'not the file the site serves: ' + ', '.join(bad) if bad else ''


def gate(dist, only, dry_run):
    """Both uploaders call this (upload_api.py went up without any check until 2026-12-24). Runs side by side, names every failure."""
    check_dist_sync(dist, only, dry_run)
    check_old_browsers(dist, only, dry_run)
    strict = []
    if only & {'engine', 'page'}:                           # a new engine must match this checkout's sources; the one already live need not
        new = engine_is_live(dist)
        print(f'engine: not the live one, so it must match its sources ({new})' if new else "ok   engine: byte for byte the site's own", flush=True)
        if new and not dry_run:
            strict = ['--strict-fresh']
    runs = [(cmd, subprocess.Popen([sys.executable if cmd[0] == 'python3' else cmd[0], *cmd[1:], *(strict if 'contracts' in cmd[1] else [])], cwd=ROOT,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)) for cmd in GATE]
    failed = []
    for cmd, run in runs:
        out = run.communicate()[0]
        print(f"{'FAIL' if run.returncode else 'ok  '} {cmd[1]}", flush=True)
        if run.returncode:
            failed.append(cmd[1])
            print(out[-2000:])
    if failed:
        sys.exit('gate: nothing uploaded, failed: ' + ', '.join(failed))


def verify_live(base_url, dist=None, compare_dist=False):
    """Run read-only HTTP contract checks against a live public deployment."""
    base = base_url.rstrip('/')
    failures = []

    def check(label, ok, detail):
        print(f"{'OK  ' if ok else 'FAIL'} {label}: {detail}")
        if not ok:
            failures.append(f'{label}: {detail}')

    st, hdr, idx_body, err = http_req(base + '/')
    coop, coep, corp = hdr.get('cross-origin-opener-policy'), hdr.get('cross-origin-embedder-policy'), hdr.get('cross-origin-resource-policy')
    check('GET /', st == 200 and coop == 'same-origin' and coep == 'require-corp' and corp == 'same-origin' and len(idx_body) > 1000,
          err or f'status={st} coop={coop} coep={coep} corp={corp} bytes={len(idx_body)}')

    # A package built before the split has one wasm; with --compare-dist the package says which files must be live.
    m = re.search(r'window\.RN_V="([^"]+)"', idx_body.decode('utf-8', 'replace'))
    live_v = m.group(1) if m else ''
    live, rels = {}, [rel for rel in ENGINE if rel == ENGINE[-1] or (dist and (dist / rel).is_file())]
    for rel in rels:
        url = rel.replace('out/', f'out/{live_v}/', 1)
        st, hdr, live[rel], err = http_req(f'{base}/{url}', {'Accept-Encoding': 'br'})
        ce, ct = hdr.get('content-encoding'), hdr.get('content-type', '')
        check(f'GET /{url} (br)', st == 200 and ce == 'br' and hdr.get('cache-control') == YEAR.split(': ', 1)[1] and ct.startswith('application/wasm') and len(live[rel]) > 1000000,
              err or f'status={st} encoding={ce} type={ct} bytes={len(live[rel])}')

    from build_public import STALE_JS, STALE_WASM
    for rel, keys in STALE.items():
        for key in keys:
            st, hdr, body, err = http_req(f'{base}/{key}?v=old')
            check(f'GET /{key} (old pages)', st == 200 and body == (STALE_WASM if key.endswith('.wasm') else STALE_JS), err or f'status={st} bytes={len(body)}')

    st, hdr, body, err = http_req(base + '/game/x_data.ras', {'Range': 'bytes=0-1023'})
    cr = hdr.get('content-range', '')
    check('Range /game/x_data.ras', st == 206 and cr.startswith('bytes 0-1023/') and len(body) == 1024,
          err or f'status={st} content-range={cr} bytes={len(body)}')

    for path in ('/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/coi-serviceworker.js', '/crash.js', '/notice.html', '/hop.html', '/hop_sw.js'):
        st, _, body, err = http_req(base + path)
        check(f'GET {path}', st == 200 and len(body) > 0, err or f'status={st} bytes={len(body)}')

    st, _, _, err = http_req(base + '/crash')
    check('GET /crash', st == 405, err or f'status={st} (expected 405)')

    # Read-only Worker POST validation check: malformed JSON must return 400 without writing to R2.
    st, _, _, err = http_req(base + '/crash', {'Content-Type': 'application/json'}, method='POST', data=b'{')
    check('POST /crash bad-json', st == 400, err or f'status={st} (expected 400)')

    if compare_dist and dist:
        br = dist / 'out/maxpayne.wasm.br'
        if not br.is_file():
            check('compare-dist', False, f'missing {br}')
        else:
            dist_v = engine_version(dist)
            for rel in rels:
                live_sha, dist_sha = hashlib.sha256(live[rel]).hexdigest(), sha256_file(dist / (rel + '.br'))
                check(f'compare-dist {rel} sha256', live_sha == dist_sha, f'live={live_sha[:12]} dist={dist_sha[:12]}')
            check('compare-dist RN_V', live_v == dist_v, f'live={live_v or "?"} dist={dist_v}')

    if failures:
        sys.exit('verify-live failed: ' + '; '.join(failures))
    print('PASS verify-live')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bucket')
    parser.add_argument('--dist', type=Path, default=ROOT / 'build/public-cdn')
    parser.add_argument('--dry-run', action='store_true', help='print the blueprint, upload nothing')
    parser.add_argument('--owner-go', action='store_true', help='confirm explicit OWNER approval alongside MP_OWNER_GO=1')
    parser.add_argument('--verify-live', default='', help='read-only live check against https://domain (uploads nothing)')
    parser.add_argument('--compare-dist', action='store_true', help='with --verify-live, assert live wasm sha256 and RN_V match --dist')
    # --only page,engine: a page or engine change re-sends 15 MB, not the 2.3 GB game pass (each go names what goes up).
    parser.add_argument('--only', default=','.join(ORDER), help='comma list of passes to send')
    parser.add_argument('--resend', action='store_true', help='send unchanged assets and img too: an object keeps the header it was sent with')
    args = parser.parse_args()
    if args.verify_live:
        verify_live(args.verify_live, dist=args.dist.resolve(), compare_dist=args.compare_dist)
        return
    only = with_named({x.strip() for x in args.only.split(',') if x.strip()})
    bad = sorted(only - VALID_PASSES)
    if not only or bad:
        print(f"upload_r2.py: invalid --only pass(es): {bad or ['empty']} (valid: {sorted(VALID_PASSES)})", file=sys.stderr)
        sys.exit(2)
    if not args.dry_run and (os.environ.get('MP_OWNER_GO') != '1' or not args.owner_go):
        print("upload_r2.py: refused. Needs the OWNER's go: MP_OWNER_GO=1 python3 tools/upload_r2.py <bucket> --owner-go ...", file=sys.stderr)
        sys.exit(2)
    dist = args.dist.resolve()
    manifest = dist / 'manifest.json'
    if not manifest.is_file():
        sys.exit(f'no {manifest}: run python3 tools/build_public.py --cdn')
    fmt = json.loads(manifest.read_text())['format']
    if fmt != 'mp-cdn-1':
        sys.exit(f'{manifest} is {fmt}: an object store needs --cdn (the page Range-reads /game/<path>, web/opfs.js files())')
    if not (dist / 'game').is_dir():
        sys.exit(f'no {dist}/game: rebuild with --cdn')
    passes, skipped = plan(dist)
    blueprint(dist, passes, skipped)
    gate(dist, only, args.dry_run)
    if args.dry_run:
        print('dry run: nothing uploaded')
        return
    upload(args.bucket, dist, passes, only, args.resend)


if __name__ == '__main__':
    main()
