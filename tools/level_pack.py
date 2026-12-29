#!/usr/bin/env python3
"""Level packs: the exact bytes the engine reads from GM_Init(<level>) until the player has control, recorded once per level and
profile (hd = desktop, light = RN_NOHD, a phone), in first-read order, as brotli segments the page fetches in one stream
(host/files.c pk_start / pk_read serve the engine's reads from them; any other byte falls back to the block cache).

  record  <out dir> <level|all> <hd|light> [--secs 150] [--port 5470]   one headless run per level with RN_FILELOG (tools/level_pack.mjs)
  build   <out dir> <hd|light> <log>...                                 packs from those logs (a level in several logs: union, first log first)
  boot    <out dir> <hd|light> <log>...                                 the boot pack: reads from engine start to the first GM_Init
                                                                        (files the page fetches whole, web/prefetch.json, left out)
  fetch   <out dir> <https://site>                                      the packs a site serves, as stored (brotli), each checked
  overlap <log a> <log b>                                               how stable a level's read set is between two runs

Out dir: packs.tsv ("level \t profile \t id") and <id>/index.tsv + <id>/<k>.br, the id a hash of the content (new names only).
tools/serve.py serves it at /packs* (RN_PACKS=<dir>); tools/build_public.py copies it into the package. Game-derived: never in git.
"""
import sys, os, re, json, hashlib, subprocess, time, argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SEG = 4 << 20          # decoded bytes per segment: one request of ~2 MB brotli on the wire, the phone holds a few at a time
READ = re.compile(r'^\s*(\d+) \| fread (game/\S.*?) off (\d+) n (\d+)$')
START = re.compile(r"RN_JUMP: '[^']*gm_init\((\w+)\);' .*: sent")
NEXT = re.compile(r"files: pack (\w+) |level prefetch (\w+):")


def check(d):
    """The id a pack's bytes give; a pack is good when it equals its folder name (decoded or cut bytes give another one)."""
    text = (d / 'index.tsv').read_bytes()
    h = hashlib.sha256(text)
    for k in range(int(text.split(b' ', 2)[1])): h.update(hashlib.sha256((d / f'{k}.br').read_bytes()).digest())
    return h.hexdigest()[:16] == d.name.rsplit('-', 1)[1]


def fetch(out, site):
    """Accept-Encoding: br, and urllib never decodes: without it the edge sends the segments decompressed (2026-12-24)."""
    import urllib.request
    from concurrent.futures import ThreadPoolExecutor
    def get(rel):
        q = urllib.request.Request(f'{site.rstrip("/")}/{rel}', headers={'User-Agent': 'curl/8', **({'Accept-Encoding': 'br'} if rel.endswith('.br') else {})})
        with urllib.request.urlopen(q, timeout=120) as r: return r.read()
    def one(pid):
        d = out / pid; d.mkdir(parents=True, exist_ok=True)
        idx = get(f'packs/{pid}/index.tsv'); (d / 'index.tsv').write_bytes(idx)
        for k in range(int(idx.split(b' ', 2)[1])): (d / f'{k}.br').write_bytes(get(f'packs/{pid}/{k}.br'))
        if not check(d):                                  # the edge may hold a decoded copy: the same compressor gives the same bytes back
            import brotli
            for f in d.glob('*.br'):
                try: brotli.decompress(f.read_bytes())
                except brotli.error: f.write_bytes(brotli.compress(f.read_bytes(), quality=9, lgwin=24))
        return pid, check(d)
    table = get('packs.tsv').decode()
    with ThreadPoolExecutor(8) as pool: res = list(pool.map(one, [l.split('\t')[2] for l in table.splitlines()]))
    bad = [p for p, ok in res if not ok]
    if bad: sys.exit('fetch: bytes do not match the id: ' + ' '.join(bad))
    (out / 'packs.tsv').write_text(table)
    print(f'{len(res)} packs, every id matches its bytes')


def windows(log):
    """{level: [(path, off, n), ...]} for each level asked in the log, from its GM_Init until control (or the next GM_Init)."""
    out, cur = {}, None
    for line in open(log, errors='replace'):
        m = START.search(line)
        if m:
            cur = m[1].lower(); out.setdefault(cur, []); continue
        if ' # end control' in line or ' # end NO CONTROL' in line:
            cur = None; continue
        if cur and ' fread game/' in line:
            m = READ.match(line.rstrip('\n'))
            if m: out[cur].append((m[2], int(m[3]), int(m[4])))
    return out


def boot_window(log):
    """{'boot': reads} from the log's first line until its first GM_Init: the boot, the menu and the chapter pick."""
    reads = []
    for line in open(log, errors='replace'):
        if START.search(line) or ' # end ' in line: break
        if ' fread game/' in line:
            m = READ.match(line.rstrip('\n'))
            if m: reads.append((m[2], int(m[3]), int(m[4])))
    whole = {p.lstrip('/') for p in json.loads((ROOT / 'web/prefetch.json').read_text()).get('whole', [])}
    return {'boot': [r for r in reads if r[0] not in whole]}


def sizes(game):
    s = {}
    for p in Path(game).rglob('*'):
        if p.is_file(): s['game/' + str(p.relative_to(game)).replace(os.sep, '/')] = p.stat().st_size
    return s


def extents(reads, size):
    """First-read order, each byte once, neighbours of one file merged."""
    seen, ext = {}, []
    for path, off, n in reads:
        end = min(off + n, size.get(path, off + n))
        if end <= off: continue
        iv = seen.setdefault(path, [])
        a = off
        for lo, hi in sorted(iv):           # the part of [off, end) not read before, in order
            if hi <= a or lo >= end: continue
            if lo > a: ext.append([path, a, lo - a])
            a = max(a, hi)
        if a < end: ext.append([path, a, end - a])
        iv.append((off, end))
        if len(iv) > 64:                     # keep the interval list short
            iv.sort(); m = [list(iv[0])]
            for lo, hi in iv[1:]:
                if lo <= m[-1][1]: m[-1][1] = max(m[-1][1], hi)
                else: m.append([lo, hi])
            seen[path] = [tuple(x) for x in m]
    out = []
    for e in ext:
        if out and out[-1][0] == e[0] and out[-1][1] + out[-1][2] == e[1]: out[-1][2] += e[2]
        else: out.append(e)
    return out


def build(out, prof, logs, game, window=None):
    import brotli
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    size = sizes(game)
    reads = {}
    for log in logs:
        for lv, r in (window or windows)(log).items(): reads.setdefault(lv, []).extend(r)
    table = out / 'packs.tsv'
    rows = {tuple(l.split('\t')[:2]): l for l in table.read_text().splitlines() if l} if table.exists() else {}
    for lv, r in sorted(reads.items()):
        if not r: continue
        t0 = time.time()
        ext = extents(r, size)
        files = sorted({e[0] for e in ext}, key=[e[0] for e in ext].index)
        fh = {p: open(Path(game) / p[5:], 'rb') for p in files}
        blob = bytearray()
        for p, a, n in ext:
            fh[p].seek(a); blob += fh[p].read(n)
        for f in fh.values(): f.close()
        segs = [bytes(blob[k:k + SEG]) for k in range(0, len(blob), SEG)]
        index = f'seg {len(segs)} {SEG}\n' + ''.join(f'file {p}\n' for p in files) + ''.join(f'e {files.index(p)} {a} {n}\n' for p, a, n in ext)
        comp = [brotli.compress(s, quality=9, lgwin=24) for s in segs]
        h = hashlib.sha256(index.encode())
        for c in comp: h.update(hashlib.sha256(c).digest())
        pid = f'{lv}-{prof}-{h.hexdigest()[:16]}'
        d = out / pid; d.mkdir(exist_ok=True)
        (d / 'index.tsv').write_text(index)
        for k, c in enumerate(comp): (d / f'{k}.br').write_bytes(c)
        rows[(lv, prof)] = f'{lv}\t{prof}\t{pid}'
        print(f'{lv} {prof}: {len(r)} reads -> {len(ext)} extents, {len(blob) / 1e6:.1f} MB read, {sum(map(len, comp)) / 1e6:.1f} MB brotli in {len(segs)} segments ({time.time() - t0:.0f} s) -> {pid}', flush=True)
    table.write_text(''.join(rows[k] + '\n' for k in sorted(rows)))


def cover(reads, size):
    iv = {}
    for p, a, n in extents(reads, size): iv.setdefault(p, []).append((a, a + n))
    return iv


def overlap(a, b, game):
    size = sizes(game)
    A, B = windows(a), windows(b)
    for lv in sorted(set(A) & set(B)):
        ia, ib = cover(A[lv], size), cover(B[lv], size)
        def tot(iv): return sum(hi - lo for v in iv.values() for lo, hi in v)
        both = 0
        for p in set(ia) & set(ib):
            for lo, hi in ia[p]:
                for lo2, hi2 in ib[p]:
                    both += max(0, min(hi, hi2) - max(lo, lo2))
        ta, tb = tot(ia), tot(ib)
        print(f'{lv}: run A {ta / 1e6:.1f} MB, run B {tb / 1e6:.1f} MB, both {both / 1e6:.1f} MB: B not in A {(tb - both) / 1e6:.2f} MB ({100 * (tb - both) / max(tb, 1):.1f}%)')


def levels():
    j = json.loads((ROOT / 'web/launcher/chapters.json').read_text())
    found = re.findall(r'"(part\d_level\d+b?)"', json.dumps(j))
    return list(dict.fromkeys(x.lower() for x in found))


def record(out, which, prof, secs, port, game):
    logs = Path(out) / 'logs'; logs.mkdir(parents=True, exist_ok=True)
    todo = levels() if which == 'all' else which.split(',')
    for lv in todo:
        for d in (ROOT / 'build').glob(f'chrome-gate-{port}*'):   # a fresh browser each run: a cached wasm from a build in progress
            subprocess.run(['rm', '-rf', str(d)])                     # once stopped every later run ("expected 4 bytes")
        save = Path.home() / f'Games/save-{port}'
        subprocess.run(['rm', '-rf', str(save)]); save.mkdir(parents=True)
        srv = subprocess.Popen([sys.executable, str(ROOT / 'tools/serve.py'), game, str(port)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            time.sleep(2)
            env = f'RN_FILELOG=1,RN_JUMPLOG=1,RN_JUMP=maxpayne_gamemode->gm_init({lv});|x_modeswitch->s_modeswitch(game);|!@skipcomic'
            q = f'nolauncher=1&env={env}'
            log = logs / f'{lv}-{prof}.log'
            t0 = time.time()
            with open(log, 'w') as f:
                subprocess.run(['node', str(ROOT / 'tools/level_pack.mjs'), f'http://127.0.0.1:{port}/?{q}', str(secs)], stdout=f, stderr=subprocess.STDOUT,
                               env={**os.environ, 'RN_TOUCH': '1' if prof == 'light' else '0'}, timeout=secs + 60)
            text = open(log, errors='replace').read().splitlines()
            tail = [l for l in text if ' # end ' in l]
            stop = [l.strip() for l in text if re.search(r'\| (STOP |pageerror)', l)]
            print(f'{lv} {prof}: {time.time() - t0:.0f} s {tail[-1].strip() if tail else "no end line"}' + (f' FAILED: {stop[0][:160]}' if stop else ''), flush=True)
            if stop: log.rename(log.with_suffix('.failed'))      # a broken run never feeds a pack
        finally:
            srv.kill(); srv.wait()
    build(out, prof, sorted(str(p) for p in logs.glob(f'*-{prof}.log')), game)


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cmd', choices=['record', 'build', 'boot', 'overlap', 'fetch'])
    ap.add_argument('args', nargs='+')
    ap.add_argument('--game', default=str(Path.home() / 'mp/game'))
    ap.add_argument('--secs', type=int, default=150)
    ap.add_argument('--port', type=int, default=5470)
    a = ap.parse_args()
    if a.cmd == 'build': build(a.args[0], a.args[1], a.args[2:], a.game)
    elif a.cmd == 'boot': build(a.args[0], a.args[1], a.args[2:], a.game, boot_window)
    elif a.cmd == 'overlap': overlap(a.args[0], a.args[1], a.game)
    elif a.cmd == 'fetch': fetch(Path(a.args[0]), a.args[1])
    else: record(a.args[0], a.args[1], a.args[2], a.secs, a.port, a.game)
