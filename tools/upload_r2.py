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
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
DAY = 'Cache-Control: public, max-age=86400'
NO = 'Cache-Control: no-cache'
YEAR = 'Cache-Control: public, max-age=31536000, immutable'


PAGE_REQUIRED = ('index.html', 'crash.js', 'coi-serviceworker.js', 'opfs.js')
VALID_PASSES = {'game', 'gamez', 'packs', 'assets', 'img', 'page', 'engine'}


def classify(rel):
    """(pass, why) for one package-relative path; pass None means it never leaves this Mac."""
    name, suffix = rel.rsplit('/', 1)[-1], Path(rel).suffix.lower()
    if name.startswith('.'):
        return None, 'macOS metadata (.DS_Store)'
    if rel == '_headers':
        return None, 'Cloudflare Pages syntax; R2 ignores it (the same three headers are zone rules, docs/hosting.md)'
    if rel == 'out/maxpayne.wasm.br':
        return None, 'its bytes are uploaded as out/maxpayne.wasm'
    if rel == 'out/maxpayne.wasm':
        return 'engine', ''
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
    if suffix in ('.html', '.js', '.css', '.json', '.webmanifest') or rel in ('robots.txt', 'sitemap.xml', 'packs.tsv'):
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
        'assets': ('img, gamefile, fonts, launcher art, boot-*.bin…', DAY, 'changed (--checksum)'),
        'img': ('img/<name>.br = the Brotli bytes of each game image', DAY + ', Content-Encoding: br, Content-Type: application/octet-stream', 'changed (--checksum)'),
        'page': ('*.html, *.js, *.css, *.json (incl. launcher/*.json), *.webmanifest', NO, 'every time (--ignore-times): the header must reach unchanged bytes'),
        'engine': ('out/maxpayne.wasm ← out/maxpayne.wasm.br', NO + ', Content-Encoding: br, Content-Type: application/wasm', 'every time'),
    }
    for which, (label, header, when) in rules.items():
        rows = passes.get(which, [])
        nbytes = sum(s for _, s in rows)
        if which == 'engine' and (dist / 'out/maxpayne.wasm.br').is_file():
            br_bytes = (dist / 'out/maxpayne.wasm.br').stat().st_size
            size_str = f'{br_bytes / 1e6:.1f} MB br ({nbytes / 1e6:.1f} MB raw)'
        else:
            size_str = f'{nbytes / 1e6:.1f} MB'
        print(f'| {which}: {label} | {len(rows)} | {size_str} | {header} | {when} |')
    for which in ('game', 'assets', 'img', 'page'):
        rows = passes.get(which, [])
        print(f'{which} first three: ' + ', '.join(rel for rel, _ in rows[:3]))
    for why in sorted(set(skipped.values())):
        print(f'stays local ({sum(1 for w in skipped.values() if w == why)}): {why}')


def upload(bucket, dist, passes, only):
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
    copy_pass('assets', DAY, fresh=False)
    # img/*.br: the page asks for them by that name (img-files.json row[2]) and the browser decodes them: the edge sends .exe/.dll
    # with no compression, so the raw names alone cost 8.2 MB of a first visit. A new name, so no edge copy goes stale.
    rows = passes.get('img', [])
    if rows and 'img' in only:
        with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as f:
            f.write('\n'.join(rel for rel, _ in rows) + '\n')
            listing = f.name
        rclone('copy', str(dist), remote, '--files-from-raw', listing, '--checksum', '--header-upload', DAY,
               '--header-upload', 'Content-Encoding: br', '--header-upload', 'Content-Type: application/octet-stream', '--progress')
        Path(listing).unlink()
    copy_pass('page', NO, fresh=True)
    # out/maxpayne.wasm.br -> out/maxpayne.wasm: 125 MB raw, 14.8 MB brotli, fetched once whole by web/index.html:132 and
    # handed to instantiateStreaming, which needs application/wasm. A client with no br gets bytes it cannot read (the same
    # bet RE-NFSU made with gzip on speed.wasm); every browser that runs this build sends br.
    if 'engine' not in only:
        return
    # rclone S3/R2 only accepts standard HTTP headers in --header-upload (custom keys like X-Raw-Length fail).
    rclone('copyto', str(dist / 'out/maxpayne.wasm.br'), f'{remote}/out/maxpayne.wasm', '--ignore-times',
           '--header-upload', NO, '--header-upload', 'Content-Encoding: br',
           '--header-upload', 'Content-Type: application/wasm')


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_dist_sync(dist, only, dry_run):
    """Ensure the built --cdn package matches current web/ and web/out/ artifacts when page or engine are targeted."""
    issues = []
    br_dist = dist / 'out/maxpayne.wasm.br'
    br_web = ROOT / 'web/out/maxpayne.wasm.br'
    if ('engine' in only or 'page' in only):
        if not br_dist.is_file():
            issues.append(f'missing {br_dist}')
        else:
            if br_web.is_file() and sha256_file(br_dist) != sha256_file(br_web):
                issues.append('dist/out/maxpayne.wasm.br differs from web/out/maxpayne.wasm.br')
            v = hashlib.md5(br_dist.read_bytes()).hexdigest()[:10]
            idx_text = (dist / 'index.html').read_text() if (dist / 'index.html').is_file() else ''
            if f'window.RN_V="{v}"' not in idx_text:
                issues.append(f'dist/index.html lacks window.RN_V="{v}" matching dist/out/maxpayne.wasm.br')
    if 'page' in only:
        for name in ('crash.js', 'opfs.js', 'coi-serviceworker.js'):
            d, w = dist / name, ROOT / 'web' / name
            if not d.is_file() or not w.is_file() or sha256_file(d) != sha256_file(w):
                issues.append(f'dist/{name} differs from web/{name}')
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

    st, hdr, wasm_body, err = http_req(base + '/out/maxpayne.wasm', {'Accept-Encoding': 'br'})
    ce, ct = hdr.get('content-encoding'), hdr.get('content-type', '')
    check('GET /out/maxpayne.wasm (br)', st == 200 and ce == 'br' and ct.startswith('application/wasm') and len(wasm_body) > 1000000,
          err or f'status={st} encoding={ce} type={ct} bytes={len(wasm_body)}')

    st, hdr, body, err = http_req(base + '/game/x_data.ras', {'Range': 'bytes=0-1023'})
    cr = hdr.get('content-range', '')
    check('Range /game/x_data.ras', st == 206 and cr.startswith('bytes 0-1023/') and len(body) == 1024,
          err or f'status={st} content-range={cr} bytes={len(body)}')

    for path in ('/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/coi-serviceworker.js', '/crash.js', '/notice.html'):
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
            dist_sha = sha256_file(br)
            live_sha = hashlib.sha256(wasm_body).hexdigest()
            dist_v = hashlib.md5(br.read_bytes()).hexdigest()[:10]
            m = re.search(r'window\.RN_V="([^"]+)"', idx_body.decode('utf-8', 'replace'))
            live_v = m.group(1) if m else ''
            check('compare-dist wasm sha256', live_sha == dist_sha, f'live={live_sha[:12]} dist={dist_sha[:12]}')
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
    parser.add_argument('--only', default='game,gamez,packs,assets,img,page,engine', help='comma list of passes to send')
    args = parser.parse_args()
    if args.verify_live:
        verify_live(args.verify_live, dist=args.dist.resolve(), compare_dist=args.compare_dist)
        return
    only = {x.strip() for x in args.only.split(',') if x.strip()}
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
    check_dist_sync(dist, only, args.dry_run)
    contract_cmd = [sys.executable, str(ROOT / 'tools/check_contracts.py')]
    if not args.dry_run and ('engine' in only or 'page' in only):
        contract_cmd.append('--strict-fresh')
    subprocess.run(contract_cmd, check=True)
    if args.dry_run:
        print('dry run: nothing uploaded')
        return
    upload(args.bucket, dist, passes, only)


if __name__ == '__main__':
    main()
