#!/usr/bin/env python3
"""Executable cross-slice contract gate (zero network, zero browser).

Checks consistency across:
  1. host/host.h, tools/recomp/build.py, web/index.html (PROFILES / WASM_MIN_MB), web/out/maxpayne.wasm
  2. web/crash.js, web/index.html, web/opfs.js, tools/crash/worker.js, tools/analytics/{pull,phases}.py
  3. Asset-skip parity across web/opfs.js, host/files.c, tools/build_public.py
  4. Publish/deploy owner gates and required public assets
  5. HANDOFF/gitignore hygiene and syntax (JS/MJS files and inline scripts as node --check parses them, Python compile())
  6. opsec: no home paths, private IPs, tokens/keys or words of the gitignored private/opsec-words.txt in tracked files
  7. docs: every repo path cited in AGENTS.md, README.md, docs/*.md, rea/map/README.md exists

Usage: python3 tools/check_contracts.py [--strict-fresh] [--only opsec,docs,...] [--root <git dir>]
The pre-commit hook (tools/githooks) runs --only opsec,docs; tools/publish_snapshot.sh runs --only opsec on the snapshot.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import ast
import html.parser
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import warnings

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools/analytics"))

ERRORS = []
WARNINGS = []


def fail(loc, msg):
    ERRORS.append(f"FAIL {loc}: {msg}")


def warn(loc, msg):
    WARNINGS.append(f"WARN {loc}: {msg}")


def find_line(lines, pattern, start=0):
    rx = re.compile(pattern) if isinstance(pattern, str) else pattern
    for idx in range(start, len(lines)):
        m = rx.search(lines[idx])
        if m:
            return idx + 1, m
    return None, None


def extract_braced_block(text, start_pattern):
    """Return (lineno_1based, block_text_including_outer_braces) for an assignment `{ ... }`."""
    m = re.search(start_pattern, text)
    if not m:
        return None, None
    lineno = text[:m.start()].count("\n") + 1
    brace_pos = text.find("{", m.start())
    if brace_pos < 0:
        return lineno, None
    depth = 0
    in_str = None
    esc = False
    i = brace_pos
    while i < len(text):
        ch = text[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == in_str:
                in_str = None
        else:
            if ch in ("'", '"', "`"):
                in_str = ch
            elif ch == "/" and i + 1 < len(text) and text[i + 1] == "/":
                nl = text.find("\n", i)
                i = len(text) if nl < 0 else nl
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return lineno, text[brace_pos : i + 1]
        i += 1
    return lineno, None


# One node process serves every check that needs JS (started on first use: --only opsec,docs starts none). Each probe runs
# in its own worker thread, a fresh realm like `node -e` (own globals, own require cache), so probes that patch
# globalThis never see each other; syntax checks parse with vm the way `node --check` does.
NODE_DRIVER = r"""
const vm = require('vm'), fs = require('fs'), path = require('path'), { Worker } = require('worker_threads');
const reply = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const CJS_ARGS = ['exports', 'require', 'module', '__filename', '__dirname'];
// node --check: .mjs (or .js under a package.json "type": "module") parses as a module; any other .js parses as a
// CommonJS body and, when that fails on ESM syntax with no explicit "type", again as a module (Node 22 module detection).
const pkgType = (file) => {
  for (let d = path.dirname(file); ; d = path.dirname(d)) {
    try { return JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).type || ''; } catch (e) { if (e.code !== 'ENOENT') return ''; }
    if (path.dirname(d) === d) return '';
  }
};
const where = (e) => (e.stack || '').split('\n')[0];
const parse = ({ file, code, kind }) => {
  if (code == null) code = fs.readFileSync(file, 'utf8');
  const type = kind || (file.endsWith('.mjs') ? 'module' : file.endsWith('.cjs') ? 'commonjs' : pkgType(file));
  const asModule = () => { new vm.SourceTextModule(code, { identifier: file }); };
  try {
    if (type === 'module') asModule(); else vm.compileFunction(code, CJS_ARGS, { filename: file });
    return null;
  } catch (e) {
    if (type !== '') return `${where(e)}\n${e}`;
    try { asModule(); return null; } catch (_) { return `${where(e)}\n${e}`; }
  }
};
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const job = JSON.parse(line);
  if (job.syntax) return reply({ id: job.id, errors: job.syntax.map(parse) });
  const w = new Worker(job.code, { eval: true, stdout: true, stderr: true });
  let out = '', err = '', rc = 0, left = 3;      // reply once the worker exited and both of its pipes drained
  const done = () => { if (--left === 0) reply({ id: job.id, rc, out, err }); };
  w.stdout.on('data', (d) => { out += d; }).on('end', done);
  w.stderr.on('data', (d) => { err += d; }).on('end', done);
  w.on('error', (e) => { err += (e && e.stack) || String(e); });       // uncaught: exit code 1, as `node -e`
  w.on('exit', (code) => { rc = code; done(); });
});
"""


class NodeHost:
    """Lazily started `node` process; thread-safe, requests run concurrently and return in any order."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.pending = {}
        self.next_id = 0

    def _start(self):
        self.proc = subprocess.Popen(["node", "--experimental-vm-modules", "--no-warnings", "-e", NODE_DRIVER],
                                     cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            msg = json.loads(line)
            self.pending.pop(msg["id"]).set_result(msg)
        err = self.proc.stderr.read().strip()
        with self.lock:
            for fut in self.pending.values():
                fut.set_exception(RuntimeError(f"node driver exited {self.proc.wait()}: {err[:400]}"))
            self.pending.clear()

    def submit(self, **job):
        from concurrent.futures import Future
        fut = Future()
        with self.lock:
            if self.proc is None:
                self._start()
            job["id"] = self.next_id = self.next_id + 1
            self.pending[job["id"]] = fut
            self.proc.stdin.write(json.dumps(job) + "\n")
            self.proc.stdin.flush()
        return fut

    def run(self, code):
        """`node -e code` in its own realm; the future yields {rc, out, err}."""
        return self.submit(code=code)

    def close(self):
        if self.proc:
            self.proc.stdin.close()
            self.proc.wait()


NODE = NodeHost()


def node_out(fut, what):
    r = fut.result()
    if r["rc"] != 0:
        raise RuntimeError(f"node probe {what} failed (exit {r['rc']}): {r['err'].strip()[:800]}")
    return r["out"]


def eval_js_object(expr, prelude=""):
    return NODE.run(f"{prelude}\nprocess.stdout.write(JSON.stringify(({expr})));")


def eval_js_keys(expr, prelude=""):
    return NODE.run(f"{prelude}\nprocess.stdout.write(JSON.stringify(Object.keys({expr})));")


def parse_wasm_memory(wasm_path):
    """Return list of (source, flags, min_pages, max_pages) from import and memory sections."""
    data = wasm_path.read_bytes()
    if len(data) < 8 or data[:4] != b"\x00asm":
        raise ValueError(f"{wasm_path} is not a valid WASM binary")
    pos = 8
    n = len(data)

    def uleb():
        nonlocal pos
        val = shift = 0
        while pos < n:
            b = data[pos]
            pos += 1
            val |= (b & 0x7F) << shift
            if not (b & 0x80):
                return val
            shift += 7
        raise ValueError("truncated LEB128")

    def skip_limits():
        flags = uleb()
        mn = uleb()
        mx = uleb() if (flags & 1) else None
        return flags, mn, mx

    found = []
    while pos < n:
        sec_id = data[pos]
        pos += 1
        sec_sz = uleb()
        sec_end = pos + sec_sz
        if sec_id == 2:  # import
            cnt = uleb()
            for _ in range(cnt):
                ml = uleb()
                pos += ml
                nl = uleb()
                pos += nl
                kind = data[pos]
                pos += 1
                if kind == 0:  # func
                    uleb()
                elif kind == 1:  # table
                    pos += 1
                    skip_limits()
                elif kind == 2:  # memory
                    flags, mn, mx = skip_limits()
                    found.append(("import", flags, mn, mx))
                elif kind == 3:  # global
                    pos += 2
                else:
                    raise ValueError(f"unknown import kind {kind}")
        elif sec_id == 5:  # memory
            cnt = uleb()
            for _ in range(cnt):
                flags, mn, mx = skip_limits()
                found.append(("defined", flags, mn, mx))
        if sec_id >= 5:
            break
        pos = sec_end
    return found


def check_memory_contract(strict_fresh):
    host_h = ROOT / "host/host.h"
    host_lines = host_h.read_text().splitlines()
    lo_ln, lo_m = find_line(host_lines, r"#define\s+HEAP_LO\s+0x([0-9a-fA-F]+)u?")
    hb_ln, hb_m = find_line(host_lines, r"#define\s+HOST_BASE\s+0x([0-9a-fA-F]+)u?")
    if not lo_m or not hb_m:
        return fail("host/host.h:1", "missing HEAP_LO or HOST_BASE definition")
    heap_lo_mb = int(lo_m.group(1), 16) >> 20
    host_base_mb = int(hb_m.group(1), 16) >> 20

    build_py = ROOT / "tools/recomp/build.py"
    build_lines = build_py.read_text().splitlines()
    im_ln, im_m = find_line(build_lines, r'"-sINITIAL_MEMORY=(\d+)MB"')
    mm_ln, mm_m = find_line(build_lines, r'"-sMAXIMUM_MEMORY=(\d+)MB"')
    if not im_m or not mm_m:
        return fail("tools/recomp/build.py:1", "missing INITIAL_MEMORY or MAXIMUM_MEMORY link flag")
    build_init_mb = int(im_m.group(1))
    build_max_mb = int(mm_m.group(1))

    index_html = ROOT / "web/index.html"
    idx_text = index_html.read_text()
    idx_lines = idx_text.splitlines()
    wm_ln, wm_m = find_line(idx_lines, r"const\s+WASM_MIN_MB\s*=\s*(\d+)\s*;")
    if not wm_m:
        return fail("web/index.html:1", "missing WASM_MIN_MB")
    wasm_min_mb = int(wm_m.group(1))

    prof_ln, prof_blk = extract_braced_block(idx_text, r"const\s+PROFILES\s*=")
    if not prof_blk:
        return fail("web/index.html:1", "missing const PROFILES = { ... }")
    profiles = json.loads(node_out(eval_js_object(prof_blk), "PROFILES"))
    if not profiles:
        return fail(f"web/index.html:{prof_ln}", "PROFILES parsed empty")

    min_prof_mb = min(p["mb"] for p in profiles.values())
    max_prof_mb = max(p["mb"] for p in profiles.values())
    if not (build_init_mb <= wasm_min_mb <= min_prof_mb):
        fail(
            f"web/index.html:{wm_ln}",
            f"need INITIAL_MEMORY({build_init_mb}) <= WASM_MIN_MB({wasm_min_mb}) <= min(PROFILES.mb)({min_prof_mb})",
        )
    if max_prof_mb > build_max_mb:
        fail(
            f"web/index.html:{prof_ln}",
            f"max(PROFILES.mb)={max_prof_mb} exceeds MAXIMUM_MEMORY={build_max_mb} (tools/recomp/build.py:{mm_ln})",
        )

    for name, cfg in profiles.items():
        nxt = cfg.get("next", "")
        if nxt:
            if nxt not in profiles:
                fail(f"web/index.html:{prof_ln}", f"PROFILES.{name}.next={nxt!r} not in PROFILES")
            elif profiles[nxt]["mb"] > cfg["mb"]:
                fail(
                    f"web/index.html:{prof_ln}",
                    f"PROFILES.{name}.next ({nxt}: {profiles[nxt]['mb']} MB) > {name} ({cfg['mb']} MB)",
                )
        # Acyclic chain check
        seen = set()
        cur = name
        while cur:
            if cur in seen:
                fail(f"web/index.html:{prof_ln}", f"cycle in PROFILES.next starting at {name}")
                break
            seen.add(cur)
            cur = profiles.get(cur, {}).get("next", "")

        env = cfg.get("env") or {}
        guest_mb = int(env.get("RN_GUEST_MB", 1280))
        if not (heap_lo_mb < guest_mb <= host_base_mb):
            fail(
                f"web/index.html:{prof_ln}",
                f"PROFILES.{name} guest_mb={guest_mb} outside ({heap_lo_mb}, {host_base_mb}] (host/host.h:{lo_ln},{hb_ln})",
            )
        if guest_mb + 96 > cfg["mb"]:
            fail(
                f"web/index.html:{prof_ln}",
                f"PROFILES.{name} guest_mb({guest_mb}) + 96 MiB > page mb({cfg['mb']})",
            )

    wasm_path = ROOT / "web/out/maxpayne.wasm"
    if not wasm_path.exists():
        msg = "web/out/maxpayne.wasm missing (build on Air via tools/air.sh build-web)"
        (fail if strict_fresh else warn)("web/out/maxpayne.wasm:1", msg)
    else:
        mems = parse_wasm_memory(wasm_path)
        if len(mems) != 1:
            fail("web/out/maxpayne.wasm:1", f"expected 1 WASM memory entry, got {mems}")
        else:
            src, flags, min_pages, max_pages = mems[0]
            min_mb = (min_pages * 64) // 1024
            max_mb = (max_pages * 64) // 1024 if max_pages is not None else None
            if flags != 3:
                fail("web/out/maxpayne.wasm:1", f"memory {src} flags={flags}, expected 3 (shared+max)")
            if min_mb != build_init_mb:
                fail(
                    "web/out/maxpayne.wasm:1",
                    f"compiled initial memory={min_mb} MiB != build.py:{im_ln} {build_init_mb} MiB",
                )
            if max_mb != build_max_mb:
                fail(
                    "web/out/maxpayne.wasm:1",
                    f"compiled max memory={max_mb} MiB != build.py:{mm_ln} {build_max_mb} MiB",
                )

        # Freshness by content: tools/recomp/build.py stamp_web() wrote the sha256 of every input of the build and of its
        # outputs; every file must still match, and nothing new may match its globs (mtimes lie after rsync and git).
        stamp_path = ROOT / "web/out/maxpayne.inputs.json"
        if not stamp_path.exists():
            (fail if strict_fresh else warn)("web/out/maxpayne.inputs.json:1", "missing: rebuild with tools/air.sh build-web --pull")
        else:
            import glob as _glob
            import hashlib
            stamp = json.loads(stamp_path.read_text())
            sha = lambda p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() if (ROOT / p).exists() else None
            now = {f for g in stamp["globs"] for f in _glob.glob(g, root_dir=ROOT)}
            files = sorted(now | set(stamp["inputs"]) | set(stamp["outputs"]))
            with ThreadPoolExecutor(8) as hp:    # ~140 MB: hashlib drops the GIL, so the hashes run side by side
                sums = dict(zip(files, hp.map(sha, files)))
            sha = sums.__getitem__
            stale = sorted(f for f in now | set(stamp["inputs"]) if sha(f) != stamp["inputs"].get(f))
            if stale:
                (fail if strict_fresh else warn)("web/out/maxpayne.wasm:1", f"{len(stale)} build inputs differ from the build's stamp: {', '.join(stale[:4])}")
            deferred = "web/out/maxpayne.deferred.wasm"
            if (ROOT / deferred).exists() and deferred not in stamp["outputs"]:
                fail(f"{deferred}:1", "left over from another build: this one wrote no deferred half")
            for out in ("web/out/maxpayne.js", "web/out/maxpayne.wasm", "web/out/maxpayne.wasm.br",
                        *((deferred, deferred + ".br") if deferred in stamp["outputs"] else ())):
                if out not in stamp["outputs"]:
                    if out.endswith(".br"):
                        # Compressed after the build (2026-12-24): good when it decodes to the very wasm the build stamped.
                        if (ROOT / out).exists():
                            raw = subprocess.run(["brotli", "-dc", str(ROOT / out)], capture_output=True).stdout
                            if hashlib.sha256(raw).hexdigest() != stamp["outputs"].get(out[:-3]):
                                fail(f"{out}:1", "does not decode to the wasm this build wrote")
                            continue
                        (fail if strict_fresh else warn)(f"{out}:1", "dev build (RN_BR=0): no .br; RN_BR=11 for the build the OWNER plays")
                elif sha(out) != stamp["outputs"][out]:
                    fail(f"{out}:1", "is not the file this build wrote (partial pull or a newer local copy)")


def check_telemetry_contract():
    worker_path = ROOT / "tools/crash/worker.js"
    worker_text = worker_path.read_text()
    ff_ln, ff_blk = extract_braced_block(worker_text, r"const\s+FUNNEL_FIELDS\s*=")
    cf_ln, cf_blk = extract_braced_block(worker_text, r"const\s+CRASH_FIELDS\s*=")
    if not ff_blk or not cf_blk:
        return fail("tools/crash/worker.js:1", "missing FUNNEL_FIELDS or CRASH_FIELDS")
    helper_defs = "const str=()=>0, num=0, bool=0, lines=0, any=0, nnum=0, nbool=0;"
    funnel_job = eval_js_keys(ff_blk, helper_defs)
    crash_job = eval_js_keys(cf_blk, helper_defs)

    # Execute web/crash.js in a minimal browser mock to capture real runtime emitted keys
    crash_js = ROOT / "web/crash.js"
    probe_js = f"""
const sent = [];
const listeners = {{}};
const store = new Map();
globalThis.window = globalThis;
globalThis.MP_DEVICE = 'desktop';
globalThis.MP_PROFILE = 'full';
globalThis.RN_PUBLIC = 1;
globalThis.RN_V = 'testv';
globalThis.innerWidth = 1280;
globalThis.innerHeight = 720;
globalThis.devicePixelRatio = 1;
globalThis.location = {{ search: '' }};
globalThis.matchMedia = () => ({{ matches: false }});
Object.defineProperty(globalThis, 'localStorage', {{
  configurable: true,
  value: {{ getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) }},
}});
Object.defineProperty(globalThis, 'navigator', {{
  configurable: true,
  value: {{
    userAgent: 'Mozilla/5.0 Chrome/131.0',
    deviceMemory: 8,
    hardwareConcurrency: 8,
    serviceWorker: {{ controller: {{}} }},
    sendBeacon: (_url, blob) => {{ sent.push(JSON.parse(blob.text)); return true; }},
  }},
}});
globalThis.Blob = class {{ constructor(parts) {{ this.text = parts[0]; }} }};
globalThis.document = {{
  visibilityState: 'visible',
  addEventListener: (k, fn) => {{ (listeners[k] ||= []).push(fn); }},
}};
globalThis.addEventListener = () => {{}};
require({json.dumps(str(crash_js))});
MPCrash.setMeta({{ log: ['boot'] }});
MPCrash.funnel('open');
document.visibilityState = 'hidden';
for (const fn of (listeners.visibilitychange || [])) fn();
const hiddenEvt = sent[sent.length - 1];
MPCrash.funnel('run', 'first-frame');
MPCrash.crash('STOP test', {{ phase: 'boot', filename: 'index.html', lineno: 1 }});
const openKeys = Object.keys(sent[0]);
const crashKeys = Object.keys(sent[sent.length - 1]);
process.stdout.write(JSON.stringify({{ count: sent.length, openKeys, crashKeys, hiddenReason: hiddenEvt?.reason, hiddenSoftEv: hiddenEvt?.ev }}));
"""
    probe = json.loads(node_out(NODE.run(probe_js), "web/crash.js"))
    funnel_fields = set(json.loads(node_out(funnel_job, "FUNNEL_FIELDS")))
    crash_fields = set(json.loads(node_out(crash_job, "CRASH_FIELDS")))

    for k in probe["openKeys"]:
        if k not in ("format", "ev") and k not in funnel_fields:
            fail(f"tools/crash/worker.js:{ff_ln}", f"FUNNEL_FIELDS drops web/crash.js key {k!r}")
    for k in probe["crashKeys"]:
        if k != "format" and k not in crash_fields:
            fail(f"tools/crash/worker.js:{cf_ln}", f"CRASH_FIELDS drops web/crash.js key {k!r}")

    # Collect every static MPCrash.setMeta({...}) and MPCrash.mark('...') across web/*.js and web/index.html
    def split_top_entries(obj_body):
        entries, cur, depth, in_str, esc = [], [], 0, None, False
        for ch in obj_body[1:-1]:
            if in_str:
                cur.append(ch)
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == in_str:
                    in_str = None
                continue
            if ch in ("'", '"', "`"):
                in_str = ch
                cur.append(ch)
            elif ch in "([{":
                depth += 1
                cur.append(ch)
            elif ch in ")]}":
                depth = max(0, depth - 1)
                cur.append(ch)
            elif ch == "," and depth == 0:
                s = "".join(cur).strip()
                if s:
                    entries.append(s)
                cur = []
            else:
                cur.append(ch)
        s = "".join(cur).strip()
        if s:
            entries.append(s)
        return entries

    meta_files = [ROOT / "web/index.html"] + sorted((ROOT / "web").glob("*.js"))
    meta_keys = []
    for p in meta_files:
        text = p.read_text()
        pos = 0
        while True:
            ln, obj_src = extract_braced_block(text[pos:], r"MPCrash\??\.setMeta\(\s*")
            if not obj_src:
                break
            abs_pos = text.find(obj_src, pos)
            abs_ln = text[:abs_pos].count("\n") + 1
            pos = abs_pos + len(obj_src)
            for item in split_top_entries(obj_src):
                km = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\s*(?::|$)", item)
                if km and km.group(1) != "log":
                    meta_keys.append((f"{p.relative_to(ROOT)}:{abs_ln}", km.group(1)))
        for m in re.finditer(r"MPCrash\??\.mark\(\s*['\"]([A-Za-z0-9_]+)['\"]", text):
            ln = text[:m.start()].count("\n") + 1
            meta_keys.append((f"{p.relative_to(ROOT)}:{ln}", m.group(1) + "_ms"))

    for loc, key in meta_keys:
        if key not in funnel_fields:
            fail(f"tools/crash/worker.js:{ff_ln}", f"FUNNEL_FIELDS drops {loc} key {key!r}")
        if key not in crash_fields:
            fail(f"tools/crash/worker.js:{cf_ln}", f"CRASH_FIELDS drops {loc} key {key!r}")

    # pull.py DIMS & soft-hidden reason contract
    import pull  # noqa: E402

    pull_lines = (ROOT / "tools/analytics/pull.py").read_text().splitlines()
    dims_ln, _ = find_line(pull_lines, r"^DIMS\s*=")
    for dim in pull.DIMS:
        if dim not in funnel_fields:
            fail(f"tools/analytics/pull.py:{dims_ln}", f"DIMS item {dim!r} missing from worker.js FUNNEL_FIELDS")

    hidden_ev = {"ev": probe["hiddenSoftEv"], "reason": probe["hiddenReason"]}
    if not pull.is_soft_hidden(hidden_ev):
        fail(
            "tools/analytics/pull.py:268",
            f"pull.is_soft_hidden({hidden_ev}) returned False (web/crash.js emits reason={probe['hiddenReason']!r})",
        )
    if not pull.is_soft_hidden({"ev": "left", "reason": "hidden:tab"}):
        fail("tools/analytics/pull.py:268", "pull.is_soft_hidden rejected legacy 'hidden:tab'")
    if pull.is_soft_hidden({"ev": "left", "reason": "pagehide"}):
        fail("tools/analytics/pull.py:268", "pull.is_soft_hidden falsely matched 'pagehide'")

    phases_text = (ROOT / "tools/analytics/phases.py").read_text()
    if "is_soft_hidden" not in phases_text:
        fail("tools/analytics/phases.py:36", "phases.py must reuse pull.is_soft_hidden")

    # Verify uncaught JS error / rejection handlers in web/index.html emit telemetry
    idx_text = (ROOT / "web/index.html").read_text()
    idx_lines = idx_text.splitlines()
    for evt in ("'error'", "'unhandledrejection'"):
        ln, blocks = None, []   # the page may listen twice (a refused <script> is asked for again): one of them must report
        for m in re.finditer(rf"addEventListener\(\s*{evt}\s*,", idx_text):
            blocks.append(extract_braced_block(idx_text[m.start():], r"addEventListener")[1] or "")
            ln = idx_text[:m.start()].count("\n") + 1
        if not any("MPCrash.crash" in b and "MPCrash.funnel" in b for b in blocks):
            fail(f"web/index.html:{ln or 1}", f"addEventListener({evt}) missing MPCrash.crash / MPCrash.funnel")
    # Also verify wasm failure updates bootmsg / launcher inside the instantiateWasm catch block (not in comments).
    wasm_catch_ln, _ = find_line(idx_lines, r"instantiateWasm")
    m_catch = re.search(r"instantiateWasm:[\s\S]*?\.catch\(\s*e\s*=>\s*(\{[\s\S]*?\})\s*\)", idx_text)
    if not m_catch or "STOP wasm load:" not in m_catch.group(1) or "bootmsg.textContent = m" not in m_catch.group(1) or "launcher?.fail" not in m_catch.group(1):
        fail(f"web/index.html:{wasm_catch_ln or 1}", "instantiateWasm catch missing UI/launcher stop update")


def strip_c_comments(text):
    out, i, n = [], 0, len(text)
    in_str = None
    esc = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == in_str:
                in_str = None
            i += 1
        elif ch in ('"', "'"):
            in_str = ch
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "/":
            nl = text.find("\n", i)
            i = n if nl < 0 else nl
        elif ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def check_asset_skip_parity():
    opfs_text = (ROOT / "web/opfs.js").read_text()
    m_skip = re.search(r"(const hdPack =[\s\S]*?const skipAsset =[\s\S]*?;)\s*\n", opfs_text)
    if not m_skip:
        fail("web/opfs.js:1", "could not locate hdPack/skipAsset implementation")
    else:
        probe_skip = f"""
globalThis.window = globalThis;
const scenarios = [
  ['full', ''],
  ['phone', ''],
  ['compact', ''],
  ['ultralite', ''],
  ['ultralite', '?nomusic=1'],
];
const paths = ['data/database/tex.jpg', 'movies/intro.mpg', 'x_music.ras', 'x_data.ras'];
const res = {{}};
for (const [prof, search] of scenarios) {{
  window.MP_PROFILE = prof;
  window.MP_DEVICE = prof === 'full' ? 'desktop' : 'phone';
  globalThis.location = {{ search }};
  {m_skip.group(1)}
  res[prof + search] = Object.fromEntries(paths.map(p => [p, !!skipAsset(p)]));
}}
process.stdout.write(JSON.stringify(res));
"""
        got = json.loads(node_out(NODE.run(probe_skip), "web/opfs.js skipAsset"))
        want = {
            "full": {"data/database/tex.jpg": False, "movies/intro.mpg": False, "x_music.ras": False, "x_data.ras": False},
            "phone": {"data/database/tex.jpg": True, "movies/intro.mpg": False, "x_music.ras": False, "x_data.ras": False},
            "compact": {"data/database/tex.jpg": True, "movies/intro.mpg": True, "x_music.ras": False, "x_data.ras": False},
            "ultralite": {"data/database/tex.jpg": True, "movies/intro.mpg": True, "x_music.ras": False, "x_data.ras": False},
            "ultralite?nomusic=1": {"data/database/tex.jpg": True, "movies/intro.mpg": True, "x_music.ras": True, "x_data.ras": False},
        }
        if got != want:
            fail("web/opfs.js:109", f"skipAsset behavior drifted: got {got} != want {want}")

    files_clean = strip_c_comments((ROOT / "host/files.c").read_text())
    om_ln, om_blk = extract_braced_block(files_clean, r"static\s+int\s+omitted\s*\([^)]*\)\s*")
    if not om_blk:
        fail("host/files.c:64", "missing omitted() implementation after comment stripping")
    else:
        for req in ("no_hd", '"data/database"', "no_music", '"x_music.ras"', "no_movies", '"movies"'):
            if req not in om_blk:
                fail(f"host/files.c:{om_ln}", f"omitted() missing {req}")
    if 'flag_on("RN_NOHD")' not in files_clean or 'flag_on("RN_NOMOVIES")' not in files_clean or 'flag_on("RN_NOMUSIC")' not in files_clean:
        fail("host/files.c:47", "files_set_root missing RN_NOHD / RN_NOMOVIES / RN_NOMUSIC wiring")

    sys.path.insert(0, str(ROOT / "tools"))
    import build_public  # noqa: E402
    if not build_public.COMPACT_SKIP.match("data/database/tex.jpg") or not build_public.COMPACT_SKIP.match("movies/intro.mpg") or build_public.COMPACT_SKIP.match("x_data.ras"):
        fail("tools/build_public.py:77", "COMPACT_SKIP regex failed path matrix")


def check_publish_gates():
    deploy_sh = ROOT / "tools/crash/deploy.sh"
    upload_py = ROOT / "tools/upload_r2.py"
    clean_env = {**os.environ, "MP_OWNER_GO": ""}
    gates = [
        ("deploy no-go", [str(deploy_sh)], clean_env),
        ("deploy flag-only", [str(deploy_sh), "--owner-go"], clean_env),
        ("upload no-go", [sys.executable, str(upload_py), "maxpayne"], clean_env),
        ("upload flag-only", [sys.executable, str(upload_py), "maxpayne", "--owner-go"], clean_env),
        ("upload env-only", [sys.executable, str(upload_py), "maxpayne"], {**os.environ, "MP_OWNER_GO": "1"}),
        ("upload invalid --only", [sys.executable, str(upload_py), "maxpayne", "--only", "page,engin", "--dry-run"], clean_env),
    ]
    procs = [(label, subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)) for label, cmd, env in gates]
    for label, r in procs:
        err = r.communicate()[1]
        if r.returncode != 2:
            fail("tools/upload_r2.py:1", f"behavioral gate {label!r} returned {r.returncode}, expected 2 (stderr={err.strip()!r})")

    ut = upload_py.read_text()
    m = re.search(r"PAGE_REQUIRED\s*=\s*(\([^\)]+\))", ut)
    if not m:
        fail("tools/upload_r2.py:1", "missing PAGE_REQUIRED tuple")
    else:
        req = set(ast.literal_eval(m.group(1)))
        need = {"index.html", "crash.js", "coi-serviceworker.js", "opfs.js"}
        if not need.issubset(req):
            fail("tools/upload_r2.py:22", f"PAGE_REQUIRED missing {sorted(need - req)}")

    for asset in ("web/favicon.ico", "web/icon-180.png", "web/notice.html", "web/coi-serviceworker.js", "web/crash.js", "web/hop.html", "web/hop_sw.js"):
        p = ROOT / asset
        if not p.is_file() or p.stat().st_size == 0:
            fail(f"{asset}:1", "required public asset missing or empty")


def check_scalar_engine():
    from build_public import engine_version
    from upload_r2 import BASE_ENGINE, SCALAR_ENGINE, check_scalar_package, classify
    import tempfile

    test = ROOT / "tools/recomp/test_scalar_wasm.mjs"
    result = subprocess.run(["node", str(test)], capture_output=True, text=True, timeout=30)
    if result.returncode:
        fail(str(test.relative_to(ROOT)), result.stderr.strip())
    with tempfile.TemporaryDirectory() as tmp:
        dist = Path(tmp)
        warm = "out/maxpayne.warm.bin"
        for rel in (*BASE_ENGINE, *SCALAR_ENGINE, *(f"{rel}.br" for rel in SCALAR_ENGINE), warm):
            path = dist / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(rel)
        v = engine_version(dist / "out")
        for rel in (*SCALAR_ENGINE, *(f"{rel}.br" for rel in SCALAR_ENGINE), warm):
            key = rel.replace("out/", f"out/{v}/", 1)
            dest = dist / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes((dist / rel).read_bytes())
            expected = "scripts" if rel == warm else "engine" if rel.endswith(".wasm") else None
            if classify(rel)[0] is not None or classify(key)[0] != expected:
                fail("tools/upload_r2.py", f"bad publication route for {rel} / {key}")
        if issues := check_scalar_package(dist, v):
            fail("tools/upload_r2.py", "; ".join(issues))
        for rel in (*(f"{rel}.br" for rel in SCALAR_ENGINE), warm):
            path = dist / rel
            before = path.read_bytes()
            path.write_bytes(before + b"changed")
            if engine_version(dist / "out") == v or not check_scalar_package(dist, v):
                fail("tools/build_public.py", f"changing {rel} did not invalidate the engine folder")
            path.write_bytes(before)


class ScriptExtractor(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self._cur = None

    def handle_starttag(self, tag, attrs):
        if tag.lower() == "script":
            d = dict(attrs)
            if "src" not in d:
                self._cur = {"type": d.get("type", ""), "line": self.getpos()[0], "buf": []}

    def handle_data(self, data):
        if self._cur is not None:
            self._cur["buf"].append(data)

    def handle_endtag(self, tag):
        if tag.lower() == "script" and self._cur is not None:
            self._cur["code"] = "".join(self._cur["buf"])
            self.scripts.append(self._cur)
            self._cur = None


def check_hygiene_and_syntax():
    handoff = ROOT / "HANDOFF.md"
    h_lines = handoff.read_text().splitlines()
    if len(h_lines) > 15:
        fail("HANDOFF.md:1", f"HANDOFF.md has {len(h_lines)} lines (limit <= 15)")
    ht = "\n".join(h_lines)
    if "DROPPED" not in ht or "Next:" not in ht:
        fail("HANDOFF.md:1", "HANDOFF.md must contain DROPPED and Next:")

    gi = (ROOT / ".gitignore").read_text().splitlines()
    for pat in (".wrangler/", "build/", "save/", "out/*"):
        if pat not in gi:
            fail(".gitignore:1", f"missing ignore rule {pat!r}")

    js_files = [
        ROOT / "web/crash.js",
        ROOT / "web/opfs.js",
        ROOT / "web/gpu.js",
        ROOT / "web/launcher-options.js",
        ROOT / "web/audio.js",
        ROOT / "web/input.js",
        ROOT / "web/coi-serviceworker.js",
        ROOT / "web/coop.js",
        ROOT / "web/hint.js",
        ROOT / "tools/crash/worker.js",
        ROOT / "tools/coop_relay.mjs",
        ROOT / "tools/coop/worker.js",
        ROOT / "tools/check_coop.mjs",
        ROOT / "tools/coop_e2e.mjs",
        ROOT / "tools/coop_menu_e2e.mjs",
        ROOT / "tools/sweep.mjs",
        ROOT / "tools/test_compact_e2e.mjs",
        ROOT / "tools/crash/test_worker.mjs",
    ]
    # Every JS file and inline script parses in the one node process, as `node --check` would (NODE_DRIVER parse()).
    jobs = [(f"{p.relative_to(ROOT)}:1", "node --check failed", {"file": str(p)}) for p in js_files]
    parser = ScriptExtractor()
    parser.feed((ROOT / "web/index.html").read_text())
    for idx, sc in enumerate(parser.scripts):
        if sc["type"] == "application/ld+json":
            try:
                json.loads(sc["code"])
            except Exception as exc:
                fail(f"web/index.html:{sc['line']}", f"invalid ld+json script: {exc}")
        elif sc["type"] in ("", "text/javascript", "module"):
            # as before, when it went through a temp .js / .mjs file: a classic script gets Node's .js treatment
            jobs.append((f"web/index.html:{sc['line']}", f"inline script #{idx} node --check failed",
                         {"file": f"web/index.html#script{idx}", "code": sc["code"], "kind": "module" if sc["type"] == "module" else ""}))
    syntax = NODE.submit(syntax=[j for _, _, j in jobs])

    py_files = [
        ROOT / "tools/analytics/pull.py",
        ROOT / "tools/analytics/phases.py",
        ROOT / "tools/analytics/compare.py",
        ROOT / "tools/analytics/cf_traffic.py",
        ROOT / "tools/build_public.py",
        ROOT / "tools/upload_r2.py",
        ROOT / "tools/check_contracts.py",
        # local tooling the page and the cold start depend on: a syntax error here is otherwise only found by running it
        ROOT / "tools/serve.py", ROOT / "tools/ras.py", ROOT / "tools/static_server.py",
        ROOT / "tools/launcher_assets.py", ROOT / "tools/loadout_table.py",
    ]
    with warnings.catch_warnings():       # py_compile printed SyntaxWarnings to a stderr nobody read; keep them quiet
        warnings.simplefilter("ignore", SyntaxWarning)
        for p in py_files:                # what py_compile ran, without a process and without writing .pyc files
            try:
                compile(p.read_bytes(), str(p), "exec", dont_inherit=True)
            except (SyntaxError, ValueError) as exc:
                fail(f"{p.relative_to(ROOT)}:{getattr(exc, 'lineno', None) or 1}", f"py_compile: {type(exc).__name__}: {exc}")
            except OSError as exc:
                fail(f"{p.relative_to(ROOT)}:1", f"py_compile: {exc}")

    for (loc, what, _), err in zip(jobs, syntax.result()["errors"]):
        if err:
            fail(loc, f"{what}: {err}")


def check_thread_pool_contract():
    # web/index.html rnPool preloads one worker per pthread the host can run: 3 (proxied main, mixer, the game's guest
    # thread) + the async check helper unless RN_NOASYNC + RN_NPRE prefetch workers (else host/files.c NPRE). Every
    # pthread_create in a web build must be counted (rn_threads_live(1, ..) right before it, RN_THREADLOG) and belong to
    # a role that formula covers; a new thread fails here until the formula and this table learn it.
    roles = {"host/threads.c": "guest", "host/dsound.c": "mixer", "host/fast.c": "ij_helper", "host/files.c": "prefetch", "host/jtex.c": "jtex"}
    for f in sorted((ROOT / "host").glob("*.c")):
        rel = f"host/{f.name}"
        lines = f.read_text().split("\n")
        depth_native = []
        for i, ln in enumerate(lines):
            t = ln.strip()
            if t.startswith("#if"):
                depth_native.append(t.startswith("#ifndef __EMSCRIPTEN__"))
            elif t.startswith("#endif") and depth_native:
                depth_native.pop()
            elif t.startswith("#else") and depth_native:
                depth_native[-1] = not depth_native[-1] if depth_native[-1] else False
            if not re.search(r"\bpthread_create\(", ln) or t.startswith("//"):   # not host/coro.c rn_co_pthread_create (lite build: no pool)
                continue
            if any(depth_native):
                continue                      # native only (host/main.c watchdog)
            if rel not in roles:
                fail(f"{rel}:{i + 1}", "pthread_create in a web build with no role in web/index.html rnPool (add it there and here)")
            elif "rn_threads_live(1" not in "\n".join(lines[max(0, i - 6):i + 1]):
                fail(f"{rel}:{i + 1}", f"{roles[rel]} pthread_create not counted by rn_threads_live(1, ..) before it")
    npre = re.search(r"#define NPRE (\d+)", (ROOT / "host/files.c").read_text())
    idx_lines = (ROOT / "web/index.html").read_text().split("\n")
    ln, m = find_line(idx_lines, r"const npre = env\.RN_NPRE \? parseInt\(env\.RN_NPRE, 10\) \|\| 0 : env\.RN_COMPACT === '1' \? 1 : (\d+);")
    if m and not find_line(idx_lines, r"const rnPool = \('RN_JTEX' in env \? 2 : 0\) \+ 3 \+ \('RN_NOASYNC' in env \|\| 'RN_FASTCHECK' in env \? 0 : 1\) \+ Math\.min\(" + m.group(1) + r", Math\.max\(1, npre\)\);")[0]:
        m = None
    if not m:
        fail("web/index.html", "rnPool formula missing or changed (2 with RN_JTEX + 3 + async helper + RN_NPRE prefetch clamped 1..NPRE)")
    elif not npre or m.group(1) != npre.group(1):
        fail(f"web/index.html:{ln}", f"rnPool prefetch default/clamp {m.group(1)} != host/files.c NPRE {npre and npre.group(1)}")
    if not find_line(idx_lines, r"^    rnPool,$")[0]:
        fail("web/index.html", "MaxPayne({ rnPool, .. }) must pass the formula above to the module")
    # The witness: a worker made past the pool (Emscripten does it silently in a release build) logs 'threads: pool exceeded',
    # a gateStop line. It recognizes pthread workers by the name Emscripten gives them; an Emscripten upgrade that renames
    # them would blind it, so the shipped loader is checked too.
    wl, _ = find_line((ROOT / "web/workers.js").read_text().splitlines(), r"opts\?\.name === 'em-pthread' && \+\+pthreads > pool\) line\(`threads: pool exceeded")
    if not wl or not find_line(idx_lines, r"MPWorkers\(profile\.memory, rnPool, line\)")[0]:
        fail("web/workers.js", "pool witness missing (window.Worker counting em-pthread workers against the pool web/index.html asked for)")
    js = ROOT / "web/out/maxpayne.js"
    if js.exists() and not re.search(r'new Worker\([\s\S]{0,160}["\']?name["\']?\s*:\s*["\']em-pthread["\']', js.read_text()):
        fail("web/out/maxpayne.js", "pthread workers are no longer named em-pthread: the web/workers.js pool witness is blind")
    probe = f"import({json.dumps((ROOT / 'tools/webgate.mjs').as_uri())}).then(m => process.stdout.write(String(m.gateStop.test('threads: pool exceeded, worker 6 past rnPool 5') && !m.gateStop.test('ignored JS error (not this page): RuntimeError'))))"
    if NODE.run(probe).result()["out"] != "true":
        fail("tools/webgate.mjs", "gateStop must fail on the pool witness line and skip 'ignored ...' lines")
    bl, _ = find_line((ROOT / "tools/recomp/build.py").read_text().split("\n"), r"-sPTHREAD_POOL_SIZE=Module\.rnPool")
    if not bl:
        fail("tools/recomp/build.py", "PTHREAD_POOL_SIZE must read Module.rnPool (web/index.html)")
    fast = (ROOT / "host/fast.c").read_text()
    if 'getenv("RN_NOASYNC")' not in fast or 'getenv("RN_FASTCHECK")' not in fast:
        fail("host/fast.c", "the async check helper must honor RN_NOASYNC and RN_FASTCHECK (rnPool subtracts them)")


def check_edition_and_mobile_contracts():
    # 1. host/win32.c RN_QUALITY invariant: never lower Texture Color Depth from 32-bit (1) or Sound Channels from 12 (2).
    win_clean = strip_c_comments((ROOT / "host/win32.c").read_text())
    ft_ln, ft_blk = extract_braced_block(win_clean, r"static\s+void\s+force_engine_tier\s*\(\s*void\s*\)\s*")
    if not ft_blk:
        fail("host/win32.c:1407", "missing force_engine_tier() implementation")
    else:
        for req in ('getenv("RN_QUALITY")', 'getenv("RN_AUTOAIM")', '"Character Shadows"', '"Texture Color Depth"', '"Sound Channels"', '"AutoAim Toggle"', '"Other Settings Version"'):
            if req not in ft_blk:
                fail(f"host/win32.c:{ft_ln}", f"force_engine_tier() missing {req}")
        if "tex32 = 1u" not in ft_blk or "ch12 = 2u" not in ft_blk:
            fail(f"host/win32.c:{ft_ln}", "force_engine_tier() must preserve 32-bit textures (evict_levels) and 12 sound channels")

    # 2. web/launcher-options.js: 4 editions on desktop, 3 non-HD editions on mobile/tablet, Medium 60fps unlock, Ultra Lite VRAM cut.
    lo_js = ROOT / "web/launcher-options.js"
    probe_lo = f"""
const run = (dev) => {{
  globalThis.window = globalThis;
  globalThis.MP_DEVICE = dev;
  globalThis.MPControls = {{ init: () => [] }};
  delete require.cache[require.resolve({json.dumps(str(lo_js))})];
  require({json.dumps(str(lo_js))});
  const ed = globalThis.MPLaunch.OPTIONS.find(o => o.id === 'perfil').values.map(v => v.v);
  const L = globalThis.MPLaunch;
  const u = L.apply({{ mode: 'new', opts: {{ perfil: 'ultralite' }} }});
  const l = L.apply({{ mode: 'new', opts: {{ perfil: 'compact', sinmusica: '1', autoaim: '1' }} }});
  const m = L.apply({{ mode: 'new', opts: {{ perfil: 'medium', fps: '60' }} }});
  const f = L.apply({{ mode: 'new', opts: {{ perfil: 'full' }} }});
  const a = L.apply({{ mode: 'new', opts: {{}} }});
  // The renderer gets the cut of the edition that boots: Ultra Lite picked, Ultra Lite by Auto or the crash-ratchet (no pick),
  // Medium 60 fps, and a refused Medium that boots Lite.
  const v = {{ u: L.video('ultralite', u.video), ua: L.video('ultralite', a.video), m: L.video('medium', m.video),
    mRefused: L.video('compact', m.video), l: L.video('compact', l.video) }};
  return {{ ed, u, l, m, f, v }};
}};
process.stdout.write(JSON.stringify({{ phone: run('phone'), desktop: run('desktop') }}));
"""
    got = json.loads(node_out(NODE.run(probe_lo), "web/launcher-options.js"))
    if "full" in got["phone"]["ed"] or got["phone"]["f"]["profile"] is not None:
        fail("web/launcher-options.js:49", "phone edition list or apply() leaked Full HD pack onto non-desktop")
    if got["phone"]["ed"] != ["", "ultralite", "compact", "medium"]:
        fail("web/launcher-options.js:49", f"unexpected phone editions: {got['phone']['ed']}")
    if got["desktop"]["ed"] != ["", "ultralite", "compact", "medium", "full"]:
        fail("web/launcher-options.js:49", f"unexpected desktop editions: {got['desktop']['ed']}")
    v = got["phone"]["v"]
    for k in ("u", "ua"):
        if v[k]["hidpi"] is not False or v[k]["up"] != "bilinear":
            fail("web/launcher-options.js video()", f"phone Ultra Lite ({k}) must disable HiDPI and the RCAS pass: {v[k]}")
    if v["m"]["fps"] != 60 or v["mRefused"]["fps"] != 30 or v["l"]["fps"] != 30:
        fail("web/launcher-options.js video()", f"Medium 60 fps opt-in, refused Medium or Lite 30 fps broken: {v}")
    if got["desktop"]["v"].get("ua") is not None:          # JSON drops undefined
        fail("web/launcher-options.js video()", "untouched desktop options must keep the untouched renderer (undefined)")
    if not got["phone"]["l"]["nomusic"] or got["phone"]["l"]["env"].get("RN_NOMUSIC") != "1" or got["phone"]["l"]["env"].get("RN_AUTOAIM") != "1":
        fail("web/launcher-options.js:225", "nomusic or RN_AUTOAIM wiring broken in apply()")

    # 3. web/gpu.js: WGSL bgra swizzle fallback must exist for devices lacking unorm8x4-bgra.
    gpu_text = (ROOT / "web/gpu.js").read_text()
    if "bgraMask" not in gpu_text or ".bgra)" not in gpu_text:
        fail("web/gpu.js:405", "missing WGSL bgra swizzle fallback for unorm8x4-bgra")


def check_coop_contract():
    coop_c = ROOT / "host/coop.c"
    coop_script = ROOT / "tools/check_coop.mjs"
    if not coop_c.exists():
        return
    if not coop_script.exists():
        fail("tools/check_coop.mjs", "missing co-op contract verifier while host/coop.c is present")
        return
    r = subprocess.run(["node", str(coop_script)], cwd=ROOT, capture_output=True, text=True)
    if r.returncode != 0:
        fail("tools/check_coop.mjs", (r.stderr or r.stdout or "failed").strip()[:400])


# PCRE (git grep -P), case-insensitive. The IP guards are lookarounds, not (^|[^0-9.]) groups: a leading group that
# matches almost any byte stops PCRE from skipping ahead by first byte, and the scan took 1.1 s instead of 0.1 s.
# Per line they match the same lines: a line edge is never [0-9.].
OPSEC_RE = (r"/Users/[A-Za-z]|/home/[a-z]"                                    # a home path names its user
            r"|(?<![0-9.])(?:100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])|192\.168)\.[0-9]{1,3}\.[0-9]{1,3}(?![0-9.])"  # tailnet / LAN IPs
            r"|gh[pousr]_[A-Za-z0-9]{20}|github_pat_|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|xox[bp]-")


def check_render_and_ffp_invariants():
    """Mechanical guards for Sprint 22 regressions: menu flicker, discarded TBDR MSAA unstale, Uber-FFP WGSL/alpha, iOS audio unlock."""
    gpu = (ROOT / "web/gpu.js").read_text()
    if "const hudSplitOn = params.get('hudsplit') === '1';" not in gpu:
        fail("web/gpu.js:166", "hudSplitOn must remain opt-in (?hudsplit=1): default-on causes full-screen black-frame menu/splash flicker")
    if "(rt.ms && !rt.msDiscarded)" not in gpu:
        fail("web/gpu.js:1629", "openPass() rt.stale guard must keep unstale(rt) when rt.msDiscarded is true (TBDR memoryless MSAA)")
    mid = (ROOT / "web/midframe.js").read_text()
    if "if (k === 44) { k = 47; continue; }" not in mid:
        fail("web/midframe.js:286", "midframe CPU interpolation must skip Uber-VS u32 vc[11] flags (bytes 44..47)")
    ffp = (ROOT / "host/ffp.c").read_text()
    if re.search(r"\b(?:var|let)\s+set\b", ffp):
        fail("host/ffp.c", "WGSL reserved identifier 'set' declared in Uber-FFP template (breaks Tint/WebGPU shader parse)")
    d3d = (ROOT / "host/d3d8.c").read_text()
    if "uint32_t aa2 = st->aop == 1 ? 1u : st->aa2;" not in d3d:
        fail("host/d3d8.c", "Uber-PS D3DTOP_DISABLE (aop == 1) must force aa2 = 1 (D3DTA_CURRENT)")
    aud = (ROOT / "web/audio.js").read_text()
    if "audioSession" not in aud or "'playback'" not in aud:
        fail("web/audio.js", "missing iOS navigator.audioSession.type = 'playback' silent-switch unlock")


def check_menu_languages():
    """The translations of the game's own menu: every key in every language, letters the font has (tools/menu_lang.py)."""
    sys.path.insert(0, str(ROOT / "tools"))
    import menu_lang
    for p in menu_lang.problems():
        fail("tools/menu_lang.py", p)


def check_opsec(root):
    words = ROOT / "private/opsec-words.txt"   # gitignored: the maintainer's real name, emails, hosts (never committed)
    if not words.exists():   # a worktree: the list lives only in the main checkout (190 'missing' warnings in Dec 2026 worktree runs)
        common = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "--git-common-dir"], capture_output=True, text=True).stdout.strip()
        if common:
            words = (ROOT / common).resolve().parent / "private/opsec-words.txt"
    pats, allow = [OPSEC_RE], []
    if words.exists():
        lines = [w.strip() for w in words.read_text().splitlines() if w.strip() and not w.startswith("#")]
        # '!text' = allowed on purpose (an OWNER-approved credit): blanked out of a hit line, which fails only if a block word is left
        allow = [w[1:] for w in lines if w.startswith("!")]
        pats.append("|".join(re.escape(w) for w in lines if not w.startswith("!")))
    # One git grep per pattern, side by side: git scans line by line once a grep has several -e patterns, and PCRE skips
    # ahead worst on one alternation of everything (0.17 s here vs 0.09 s for the two halves together).
    procs = [subprocess.Popen(["git", "-C", str(root), "grep", "-znIiP", p, "--", ".", ":!tools/check_contracts.py"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for p in pats if p]
    hits = {}
    for pr in procs:
        out, err = pr.communicate()
        if pr.returncode not in (0, 1):   # 1 = no match; anything else means the scan never ran and PASS would be a lie
            fail(f"{root}:1", f"opsec scan did not run (git grep exited {pr.returncode}): {err.strip()[:200]}")
        for line in out.splitlines():
            loc, num, text = line.split("\0", 2)
            rest = text
            for a in allow:
                rest = re.sub(re.escape(a), " ", rest, flags=re.I)
            if allow and not any(re.search(p, rest, re.I) for p in pats if p):
                continue
            hits[(loc, int(num))] = text
    for (loc, num), text in sorted(hits.items())[:20]:
        fail(f"{loc}:{num}", f"opsec: personal or secret data in a tracked file: {text.strip()[:100]}")
    if not words.exists():
        warn("private/opsec-words.txt:1", "missing: names and emails are not checked (one word per line, gitignored)")


DOC_PATH = re.compile(r"(?<![\w/.~-])((?:tools|host|web|census|rea|docs)/[A-Za-z0-9_./-]+)")


def _doc_path_ok(p):
    # exists, or gitignored (machine setup, build output), or written by tracked code (generated census/build files)
    if (ROOT / p).exists():
        return True
    if subprocess.run(["git", "-C", str(ROOT), "check-ignore", "-q", "--no-index", p]).returncode == 0:
        return True
    return subprocess.run(["git", "-C", str(ROOT), "grep", "-qF", p, "--", "tools", "host"]).returncode == 0


def check_docs():
    docs = [ROOT / "AGENTS.md", ROOT / "README.md", ROOT / "rea/map/README.md", *sorted((ROOT / "docs").glob("*.md"))]
    for d in docs:
        for n, line in enumerate(d.read_text().splitlines(), 1):
            for m in DOC_PATH.finditer(line):
                p = m.group(1).rstrip(".,:;)")
                if not _doc_path_ok(p):
                    fail(f"{d.relative_to(ROOT)}:{n}", f"docs: cites {p}, which does not exist")


CHECKS = {
    "memory": None, "telemetry": check_telemetry_contract, "assets": check_asset_skip_parity,
    "editions": check_edition_and_mobile_contracts, "coop": check_coop_contract, "pool": check_thread_pool_contract,
    "publish": check_publish_gates, "scalar": check_scalar_engine, "hygiene": check_hygiene_and_syntax, "opsec": None, "docs": check_docs,
    "menulang": check_menu_languages, "render": check_render_and_ffp_invariants,
}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--strict-fresh", action="store_true", help="fail if web/out/maxpayne.wasm(.br) is missing or older than host/recomp sources")
    ap.add_argument("--only", default=",".join(CHECKS), help="comma list of: " + ",".join(CHECKS))
    ap.add_argument("--root", type=Path, default=ROOT, help="git checkout the opsec check reads (default: this repo)")
    args = ap.parse_args()

    names = [n.strip() for n in args.only.split(",") if n.strip()]
    for name in names:
        if name not in CHECKS:            # a typo used to die with a bare KeyError and no list of what exists
            ap.error(f"unknown check {name!r}; choose from {', '.join(CHECKS)}")
    run = {"memory": lambda: check_memory_contract(args.strict_fresh), "opsec": lambda: check_opsec(args.root)}
    # checks are independent and mostly wait on node/git subprocesses: run them side by side
    with ThreadPoolExecutor(len(names) or 1) as pool:
        for f in [pool.submit(run.get(n, CHECKS[n])) for n in names]:
            f.result()
    NODE.close()

    for w in WARNINGS:
        print(w, file=sys.stderr)
    if ERRORS:
        for e in ERRORS:
            print(e, file=sys.stderr)
        sys.exit(1)
    print(f"PASS contracts ({len(WARNINGS)} warnings)")


if __name__ == "__main__":
    main()
