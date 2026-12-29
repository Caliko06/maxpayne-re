#!/usr/bin/env python3
"""tools/upload_r2.py's upload through the Cloudflare API and the local wrangler login, for when R2 refuses the S3 keys rclone uses.
Usage: tools/upload_api.py <bucket> [--dist build/public-cdn] [--only page,engine] [--dry-run] [--owner-go]
Same plan, pass order and headers as upload_r2.py (it imports them). An object whose size and MD5 already match the bucket is
skipped, except in the page, engine and scripts passes, which go every time so the header reaches unchanged bytes (--resend: assets and img too).
Run live ONLY with the OWNER's go (AGENTS.md): needs BOTH MP_OWNER_GO=1 and --owner-go. Needs `npx wrangler login` done once.
"""
import argparse
import concurrent.futures
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import upload_r2 as up

API = 'https://api.cloudflare.com/client/v4/accounts/{acct}/r2/buckets/{bucket}/objects'
# .tsv goes as text/plain: the edge does not compress text/tab-separated-values (level_hint.tsv: 580 KB on the wire, 19 KB in br).
TYPES = {'.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
         '.tsv': 'text/plain', '.md': 'text/markdown', '.wasm': 'application/wasm', '.woff2': 'font/woff2'}


def login():
    """(token, account id): the wrangler OAuth token, refreshed when it is about to expire (it lives about an hour)."""
    conf = Path.home() / 'Library/Preferences/.wrangler/config/default.toml'
    if not conf.exists():
        sys.exit('upload_api: no wrangler login; run `npx wrangler login`')
    exp = re.search(r'expiration_time\s*=\s*"([^"]+)"', conf.read_text())
    if exp and time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(time.time() + 600)) > exp.group(1)[:19]:
        subprocess.run(['npx', '--yes', 'wrangler@4', 'whoami'], capture_output=True, env={**os.environ, 'CLOUDFLARE_API_TOKEN': ''})
    tok = re.search(r'oauth_token\s*=\s*"([^"]+)"', conf.read_text())
    if not tok:
        sys.exit('upload_api: wrangler config has no oauth_token; run `npx wrangler login`')
    acct = os.environ.get('CLOUDFLARE_ACCOUNT_ID', '')
    env = Path.home() / '.config/cloudflare/credentials.env'
    if not acct and env.exists():
        acct = next((l.split('=', 1)[1].strip() for l in env.read_text().splitlines() if l.startswith('CLOUDFLARE_ACCOUNT_ID=')), '')
    if not acct:
        sys.exit('upload_api: set CLOUDFLARE_ACCOUNT_ID')
    return tok.group(1), acct


def call(url, token, method='GET', data=None, headers=()):
    h = {'Authorization': 'Bearer ' + token, **dict(headers)}
    for attempt in range(8):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=h, method=method), timeout=300) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code not in (429, 500, 502, 503, 504) or attempt == 7:
                raise RuntimeError(f'{method} {url.rsplit("/objects", 1)[-1][:80]}: HTTP {e.code} {e.read().decode(errors="replace")[:200]}')
        except OSError:
            if attempt == 7:
                raise
        time.sleep(min(2 ** attempt, 60))


def listing(base, token, prefix):
    """{key: (size, md5)} of the bucket under one prefix."""
    have, cursor = {}, ''
    while True:
        q = {'per_page': '1000', 'prefix': prefix, **({'cursor': cursor} if cursor else {})}
        j = json.loads(call(base + '?' + urllib.parse.urlencode(q), token))
        for o in j.get('result') or []:
            have[o['key']] = (o.get('size'), (o.get('etag') or '').strip('"'))
        info = j.get('result_info') or {}
        cursor = info.get('cursor') or ''
        if not cursor or not info.get('is_truncated'):
            return have


def rows_of(dist, passes, only, resend=False):
    """[(pass, key, file, headers, always)] in upload_r2.py's order."""
    out = []

    def add(which, cache, extra=(), always=False):
        if which not in only:
            return
        for rel, _ in passes.get(which, []):
            ct = dict(extra).get('Content-Type') or TYPES.get(Path(rel).suffix.lower()) or mimetypes.guess_type(rel)[0] or 'application/octet-stream'
            out.append((which, rel, dist / rel, [cache.split(': ', 1), *[list(x) for x in extra if x[0] != 'Content-Type'], ['Content-Type', ct]], always))
    octet = ('Content-Type', 'application/octet-stream')
    add('game', up.DAY)
    add('gamez', up.YEAR, (('Content-Encoding', 'gzip'), octet))
    add('packs', up.YEAR, (('Content-Encoding', 'br'), octet))
    add('assets', up.NO, always=resend)
    add('img', up.NO, (('Content-Encoding', 'br'), octet), always=resend)
    if 'engine' in only:
        for rel, _ in passes.get('engine', []):
            out.append(('engine', rel, dist / (rel + '.br'), [up.YEAR.split(': ', 1), ['Content-Encoding', 'br'], ['Content-Type', 'application/wasm']], True))
    add('scripts', up.YEAR, always=True)
    add('page', up.NO, always=True)
    for rel, _ in passes.get('stale', []) if 'stale' in only else []:
        out += [('stale', key, dist / rel, [up.NO.split(': ', 1), ['Content-Type', TYPES[Path(rel).suffix]]], True) for key in up.STALE[rel]]
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument('bucket')
    p.add_argument('--dist', default=str(up.ROOT / 'build/public-cdn'))
    p.add_argument('--only', default=','.join(sorted(up.VALID_PASSES)))
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--owner-go', action='store_true')
    p.add_argument('--resend', action='store_true', help='send unchanged assets and img too: an object keeps the header it was sent with')
    a = p.parse_args()
    only = up.with_named(set(a.only.split(',')))
    if only - up.VALID_PASSES:
        sys.exit('upload_api: unknown pass in --only: ' + ', '.join(sorted(only - up.VALID_PASSES)))
    if not a.dry_run and (os.environ.get('MP_OWNER_GO') != '1' or not a.owner_go):
        sys.exit("upload_api: refused. Needs the OWNER's go: MP_OWNER_GO=1 python3 tools/upload_api.py <bucket> --owner-go ...")
    dist = Path(a.dist).resolve()
    passes, _ = up.plan(dist)
    up.gate(dist, only, a.dry_run)
    rows = rows_of(dist, passes, only, a.resend)
    token, acct = login()
    base = API.format(acct=acct, bucket=a.bucket)
    have = {}
    for prefix in sorted({key.split('/', 1)[0] + '/' if '/' in key else '' for which, key, *_ in rows if which not in ('page', 'engine', 'scripts', 'stale')}):
        have.update(listing(base, token, prefix))

    def same(key, f):
        if key not in have or have[key][0] != f.stat().st_size:
            return False
        if key.startswith(('game-z/', 'packs/')):       # named by their bytes
            return True
        return hashlib.md5(f.read_bytes()).hexdigest() == have[key][1]
    todo = [r for r in rows if r[4] or not same(r[1], r[2])]
    for which in up.ORDER:
        mine = [r for r in todo if r[0] == which]
        total = sum(1 for r in rows if r[0] == which)
        if total:
            print(f'{which}: {len(mine)} of {total} objects to send, {sum(r[2].stat().st_size for r in mine) / 1e6:.1f} MB')
            for r in mine[:6] if a.dry_run else []:
                print('   ', r[1], dict(r[3]))
    if a.dry_run:
        print('dry run: nothing sent')
        return

    def put(r):
        call(base + '/' + urllib.parse.quote(r[1], safe=''), token, 'PUT', r[2].read_bytes(), r[3])
        return r[1]
    for which in up.ORDER:      # the page last: it names the rest
        mine = [r for r in todo if r[0] == which]
        with concurrent.futures.ThreadPoolExecutor(1 if which == 'engine' else 4) as ex:
            for n, key in enumerate(ex.map(put, mine), 1):
                if n % 50 == 0 or n == len(mine):
                    print(f'{which}: {n}/{len(mine)} {key}', flush=True)
    print(f'sent {len(todo)} objects to {a.bucket}')


if __name__ == '__main__':
    main()
