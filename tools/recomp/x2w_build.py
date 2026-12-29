#!/usr/bin/env python3
"""Direct Rust x86-32 -> binary WebAssembly (.o) + minimal C-fallback build driver for Max Payne.

Brought back from Mafia II (mafia2-wasm/tools/recomp/x2w_rs_build.py):
  0. Stage patched copies of all 10 PEs (applying patches.py:PATCHES) + build cross-DLL IAT map & x87 pin manifest.
  1. Run `x2w_rs batch --manifest ... --mode obj --base 0x02000000 --inline --intrinsics --superopt` (~0.5 s for all 10 PEs):
     emits 10 relocatable WASM .o files (~99% of functions) + fallbacks.json (~500 fallback functions).
  2. Lift ONLY those ~500 fallback functions via lift.py into build/x2w/gen/ + emit build/x2w/gen/table.c.
  3. Compile host/*.c (-O3) and tiny C fallback shards (-O2) with emcc (content-cached via clang direct driver).
  4. Link all 10 x2w .o + fallback .o + host .o with `emcc -O1 -pthread -Wl,--threads=N` (~2-3 s) + `x2w_rs fold`
     (exact + parametric ICF, minimal LEB128, zero return_call JSC regression) -> web/out/maxpayne.{js,wasm}.
"""
from __future__ import annotations

import concurrent.futures
import glob
import hashlib
import json
import multiprocessing as mp
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import patches
from lift import Lifter, Unsupported

# Max Payne e2_d3d8_driver_mfc.dll chop-mode x87 helpers + all 23 direct callers (MP-X87-RC-01, x87_rc_sites.py).
# Staying on lift.py C preserves exact host/rt.h frc_* chop-mode rounding with zero overhead elsewhere.
CHOP_X87_CONLY = (
    0x1043a793, 0x1043ecc6,
    0x1043b3f2, 0x1043ef7d, 0x1043f03e, 0x1043f137, 0x1043f20e, 0x1043f2e5,
    0x1043f3bc, 0x1043f4af, 0x1043f5a8, 0x1043f679, 0x1043f6fb, 0x1043f7f4,
    0x1043f8cb, 0x1043fa82, 0x1043fb20, 0x1043fbf0, 0x1043fcb8, 0x1043fd68,
    0x1043fe47, 0x1043ff2e, 0x1044003f, 0x104400f0, 0x104412ab,
)

# Verified x87 stack contracts (ST pops, ST pushes) the compiler cannot derive from the code.
X87_PINS: dict[int, tuple[int, int]] = {
    # MSVCP60.DLL: 0-x87 indirect-call thunks returning ST0 to float callers
    0x1090b62f: (0, 1),
    0x1090c793: (0, 1),
}

# msvcrt exports that return a double in st0. Its math is hand-written asm: `jmp [ebx]` into per-function handler tables, entries in
# the middle of another function, operands left in st across calls. Compiled directly it lost operands and results with no error
# (_CIpow returned its exponent: a constant gamma ramp, every frame white, 2026-12-15), so crt_math() keeps all of it in lift.py C and pins what
# its callers see. tools/recomp/dt_math.py checks every one against Unicorn.
CRT_CDECL = ("acos asin atan atan2 ceil cos cosh exp floor fmod frexp ldexp log log10 modf pow sin sinh sqrt tan tanh _hypot _cabs "
             "_copysign _chgsign _logb _nextafter _scalb _j0 _j1 _jn _y0 _y1 _yn atof strtod wcstod difftime").split()
CRT_ST = {"acos": 1, "asin": 1, "atan": 1, "atan2": 2, "cos": 1, "cosh": 1, "exp": 1, "fmod": 2, "log": 1, "log10": 1, "pow": 2,
          "sin": 1, "sinh": 1, "sqrt": 1, "tan": 1, "tanh": 1}      # _CI<name>: operands in st


def crt_math(pe_path: Path, entries: set[int]) -> tuple[set[int], dict[int, tuple[int, int]]]:
    """msvcrt: (entries to keep in C, export signatures). The math block and every other entry with x87 code in it."""
    import capstone
    import pefile
    pe = pefile.PE(str(pe_path), fast_load=True)
    pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXPORT"]])
    base, img = pe.OPTIONAL_HEADER.ImageBase, bytes(pe.get_memory_mapped_image())
    va = {s.name.decode(): base + s.address for s in pe.DIRECTORY_ENTRY_EXPORT.symbols if s.name}
    pins = {va[n]: (0, 1) for n in CRT_CDECL if n in va} | {va["_CI" + n]: (k, 1) for n, k in CRT_ST.items()}
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_32)
    es, keep = sorted(entries), set(pins)
    for e, nxt in zip(es, [*es[1:], es[-1] + 512]):
        if any(m[0] == "f" for _, _, m, _ in md.disasm_lite(img[e - base:min(nxt, e + 4096) - base], e)):
            keep.add(e)
    lo, hi = min(va["_CI" + n] for n in CRT_ST), max(va[n] for n in ("ceil", "floor", "frexp", "ldexp", "modf"))
    return (keep | {e for e in es if lo <= e <= hi + 0x1400}) & entries, pins


INCLUDE_RE = re.compile(rb'^[ \t]*#[ \t]*include[ \t]*"([^"]+)"', re.M)


def find_x2w_bin() -> Path:
    cands = []
    if env := os.environ.get("RN_X2W_RS"):
        cands.append(Path(env))
    cands.extend([
        ROOT / "build/cargo-target/release/x2w_rs",
        ROOT / "tools/recomp/x2w_rs/bin/x2w_rs",
        ROOT / "tools/recomp/x2w_rs/target/release/x2w_rs",
    ])
    for c in cands:
        if c.is_file() and os.access(c, os.X_OK):
            return c
    if shutil.which("cargo"):
        target_dir = ROOT / "build/cargo-target"
        subprocess.run(
            ["cargo", "build", "--release", "--manifest-path", str(ROOT / "tools/recomp/x2w_rs/Cargo.toml")],
            env={**os.environ, "CARGO_TARGET_DIR": str(target_dir)},
            check=True,
        )
        b = target_dir / "release/x2w_rs"
        if b.is_file():
            return b
    raise SystemExit("x2w_rs binary not found (build on host with cargo or set RN_X2W_RS)")


def patch_pe_file(src: Path, dst: Path, base: int) -> int:
    """Copy PE `src` to `dst`, applying any active patches.py:PATCHES that fall inside raw PE sections."""
    import pefile
    raw = bytearray(src.read_bytes())
    pe = pefile.PE(data=bytes(raw), fast_load=True)
    img_sz = pe.OPTIONAL_HEADER.SizeOfImage
    applied = 0
    for p in patches.active():
        addr = p["addr"]
        if not (base <= addr < base + img_sz):
            continue
        rva = addr - base
        old = bytes.fromhex(p["old"])
        new = bytes.fromhex(p["new"])
        foff = None
        for sec in pe.sections:
            v0 = sec.VirtualAddress
            if v0 <= rva < v0 + sec.SizeOfRawData:
                foff = sec.PointerToRawData + (rva - v0)
                break
        if foff is None:
            # In .bss past raw data: runtime loader applies via rn_patch_*
            if old.strip(b"\0"):
                raise SystemExit(f"PATCH {addr:#x}: .bss starts as zero")
            continue
        if bytes(raw[foff:foff + len(old)]) != old:
            raise SystemExit(f"PATCH {addr:#x} in {src.name}: original bytes mismatch")
        raw[foff:foff + len(new)] = new
        applied += 1
    dst.parent.mkdir(parents=True, exist_ok=True)
    if not dst.is_file() or dst.read_bytes() != raw:
        dst.write_bytes(raw)
    return applied


def build_guest_iat_maps(man: dict, staged: dict[str, Path], fn_sets: dict[str, set[int]]) -> dict[str, dict[int, int]]:
    """Resolve every guest-to-guest DLL import slot (IAT VA -> target guest function VA).

    Host API imports (kernel32, user32, d3d8, dsound, dinput8, ...) and data/forwarded exports are excluded.
    """
    import pefile

    # 1. Index exports of all guest DLLs in census/images.json
    exports_name: dict[tuple[str, str], int] = {}
    exports_ord: dict[tuple[str, int], int] = {}
    for name, info in man["images"].items():
        if not info.get("dll"):
            continue
        pe = pefile.PE(str(staged[name]), fast_load=False)
        base = int(info["base"], 16)
        exp = getattr(pe, "DIRECTORY_ENTRY_EXPORT", None)
        if not exp:
            continue
        fset = fn_sets[name]
        for sym in exp.symbols:
            if sym.forwarder is not None:
                continue
            va = base + sym.address
            if va not in fset:
                continue  # skip data exports / vtables / non-function symbols
            exports_ord[(name.lower(), sym.ordinal)] = va
            if sym.name:
                exports_name[(name.lower(), sym.name.decode("ascii", "ignore"))] = va

    # 2. Walk every image's import directory
    out: dict[str, dict[int, int]] = {}
    for name, info in man["images"].items():
        pe = pefile.PE(str(staged[name]), fast_load=False)
        imps = getattr(pe, "DIRECTORY_ENTRY_IMPORT", None)
        if not imps:
            continue
        m: dict[int, int] = {}
        for desc in imps:
            dll = desc.dll.decode("ascii", "ignore").lower()
            for imp in desc.imports:
                if not imp.address:
                    continue
                tgt = None
                if imp.import_by_ordinal:
                    tgt = exports_ord.get((dll, imp.ordinal))
                elif imp.name:
                    tgt = exports_name.get((dll, imp.name.decode("ascii", "ignore")))
                if tgt is not None:
                    m[imp.address] = tgt
        out[name] = m
    return out


_LIFT_NAME = None
_LIFT_OBJ = None
_LIFT_FUNCS = None


def _init_fb_worker(img_path: str, funcs: dict[int, str]):
    global _LIFT_OBJ, _LIFT_FUNCS
    _LIFT_FUNCS = funcs
    _LIFT_OBJ = Lifter(img_path, funcs)


def _lift_fb_one(e: int):
    try:
        return e, _LIFT_OBJ.lift(e, set(_LIFT_FUNCS)), None
    except Unsupported as x:
        return e, None, str(x)


def cached_compiler_info(cc: str, cache_dir: Path) -> tuple[bytes, list[str]]:
    cc_path = Path(shutil.which(cc) or cc).resolve()
    st = cc_path.stat()
    sig_path = cache_dir / "tool_sig.json"
    key = f"v2:{cc_path}:{st.st_size}:{st.st_mtime_ns}"
    if sig_path.is_file():
        try:
            ent = json.loads(sig_path.read_text()).get(key)
            if isinstance(ent, dict) and Path(ent["prefix"][0]).is_file():
                return ent["sig"].encode(), [str(x) for x in ent["prefix"]]
        except Exception:
            pass
    sig = subprocess.check_output([cc, "--version"]).decode("utf-8", "replace")
    prefix = [str(cc_path)]
    try:
        cflags = shlex.split(subprocess.check_output([cc, "--cflags"], text=True))
        probe = subprocess.run([cc, "-###", "-pthread", "-c", "/dev/null", "-o", "/dev/null"], capture_output=True, text=True)
        clang_bin = None
        for line in probe.stderr.splitlines():
            try:
                toks = shlex.split(line)
            except ValueError:
                continue
            if toks and "clang" in Path(toks[0]).name and Path(toks[0]).is_file():
                clang_bin = toks[0]
                break
        if clang_bin and cflags:
            prefix = [clang_bin, *cflags, "-D__EMSCRIPTEN_SHARED_MEMORY__=1"]
    except Exception:
        prefix = [str(cc_path)]
    cache_dir.mkdir(parents=True, exist_ok=True)
    data = json.loads(sig_path.read_text()) if sig_path.is_file() else {}
    data[key] = {"sig": sig, "prefix": prefix}
    sig_path.write_text(json.dumps(data))
    return sig.encode(), prefix


def collect_includes(src_bytes: bytes, base_dir: Path, inc_dirs: list[Path], cache: dict[Path, bytes]) -> list[tuple[str, bytes]]:
    found: dict[Path, tuple[str, bytes]] = {}
    stack = [(src_bytes, base_dir.resolve())]
    while stack:
        txt, cur = stack.pop()
        for raw in INCLUDE_RE.findall(txt):
            nm = raw.decode("utf-8", "replace")
            cand = (cur / nm).resolve()
            if not cand.is_file():
                for d in inc_dirs:
                    c2 = (d / nm).resolve()
                    if c2.is_file():
                        cand = c2
                        break
            if cand.is_file() and cand not in found:
                b = cache.get(cand)
                if b is None:
                    b = cand.read_bytes()
                    cache[cand] = b
                found[cand] = (cand.name, b)
                stack.append((b, cand.parent))
    return sorted(found.values(), key=lambda x: x[0])


def build_web_x2w(host_srcs: list[str], fast_src: str, precompress_fn, stamp_fn, jobs: int = 0) -> None:
    os.chdir(ROOT)
    jobs = jobs or int(os.environ.get("RN_JOBS", os.cpu_count() or 4))
    t0 = time.monotonic()
    # RN_LITE=1: the engine for pages without SharedArrayBuffer (Android WebView: 86% of boot stops on 2026-12-07/08).
    # No pthreads: host/coro.c runs every thread as a JSPI coroutine in one worker. Output web/out/lite/, one module.
    lite = os.environ.get("RN_LITE") not in (None, "", "0")
    if lite:
        host_srcs = [*host_srcs, "host/coro.c"]
        shim = ROOT / "host/lite/shim.h"

    x2w_bin = find_x2w_bin()
    man = json.loads((ROOT / "census/images.json").read_text())
    x2w_dir = ROOT / "build/x2w"
    img_dir = x2w_dir / "img"
    obj_dir = x2w_dir / "obj"
    gen_dir = x2w_dir / "gen"
    cache_dir = ROOT / "build/obj_cache"
    for d in (img_dir, obj_dir, gen_dir, cache_dir, ROOT / "web/out"):
        d.mkdir(parents=True, exist_ok=True)

    # Ensure build/gen/image_tables.c, silent_music.inc, menu_patch.inc exist
    import build as legacy_build
    legacy_build.make_silent_music()
    legacy_build.make_menu_patch()
    if not (ROOT / "build/gen/image_tables.c").is_file():
        raise SystemExit("build/gen/image_tables.c missing — run tools/recomp/images.py first")

    # Stage 0: Patch staged PEs + resolve guest-to-guest IAT map + build x2w_rs manifest
    img_order = ["maxpayne.exe"] + [n for n in man["images"] if n != "maxpayne.exe"]
    staged: dict[str, Path] = {}
    fn_dicts: dict[str, dict[int, str]] = {}
    fn_sets: dict[str, set[int]] = {}
    patched_n = 0
    for name in img_order:
        info = man["images"][name]
        src_pe = ROOT / info["image"]
        dst_pe = img_dir / src_pe.name
        patched_n += patch_pe_file(src_pe, dst_pe, int(info["base"], 16))
        staged[name] = dst_pe
        tsv_p = ROOT / f"census/fn/{name}_functions.tsv"
        fd = {int(l.split()[0], 16): l.split()[1] for l in tsv_p.read_text().splitlines() if l.strip()}
        fn_dicts[name] = fd
        fn_sets[name] = set(fd.keys())

    iat_maps = build_guest_iat_maps(man, staged, fn_sets)
    tot_iat = sum(len(m) for m in iat_maps.values())

    crt_c, crt_pins = crt_math(staged["msvcrt.dll"], fn_sets["msvcrt.dll"])
    x87_pins = X87_PINS | crt_pins
    c_only = sorted(set(patches.HOST_FUNCS.keys()) | set(CHOP_X87_CONLY) | crt_c)
    mid_hooks = sorted(patches.MID_HOOKS.keys())

    manifest_lines = ["# Max Payne x2w_rs batch manifest (auto-generated)"]
    for name in img_order:
        stem = name.replace(".", "_")
        tsv_p = ROOT / f"census/fn/{name}_functions.tsv"
        manifest_lines.append(f"IMG\t{name}\t{stem}\t{staged[name]}\t{tsv_p}")
    for name in img_order:
        for iat_va, tgt_va in sorted(iat_maps.get(name, {}).items()):
            manifest_lines.append(f"IAT\t{name}\t0x{iat_va:x}\t0x{tgt_va:x}")
    for va, (nin, nout) in sorted(x87_pins.items()):
        manifest_lines.append(f"X87\t0x{va:x}\t{nin}\t{nout}")
    for va in c_only:
        manifest_lines.append(f"CONLY\t0x{va:x}")
    for va in mid_hooks:
        manifest_lines.append(f"MIDHOOK\t0x{va:x}")
    pack_json = ROOT / "census/pack.json"          # tools/recomp/pack.py: the DLLs were moved from the addresses x2w_rs knows
    if pack_json.is_file():
        for lo, hi, d in json.loads(pack_json.read_text())["ranges"]:
            manifest_lines.append(f"SHIFT\t0x{lo:x}\t0x{hi:x}\t{d}")
    manifest_text = "\n".join(manifest_lines) + "\n"
    manifest_path = x2w_dir / "manifest.tsv"
    if not manifest_path.is_file() or manifest_path.read_text() != manifest_text:
        manifest_path.write_text(manifest_text)
    print(f"[stage 0] staged 10 PEs ({patched_n} code patches, {tot_iat} devirtualized guest IAT slots, {len(c_only)} c_only, {len(x87_pins)} x87 pins) in {time.monotonic() - t0:.2f}s", flush=True)

    # Stage 1: Direct Rust x86 -> WASM .o compilation (cached by binary + manifest + PE hashes)
    t1 = time.monotonic()
    no_x87_nan = os.environ.get("RN_NO_X87_NAN", "1") != "0"
    guest_base = "0x02000000"
    s1_h = hashlib.sha256(b"x2w_s1_v3\0")
    s1_h.update(guest_base.encode() + b"\0")
    s1_h.update(b"1" if no_x87_nan else b"0")
    s1_h.update(x2w_bin.read_bytes())
    s1_h.update(manifest_text.encode())
    for name in img_order:
        s1_h.update(staged[name].read_bytes())
        s1_h.update((ROOT / f"census/fn/{name}_functions.tsv").read_bytes())
    s1_key = s1_h.hexdigest()
    s1_stamp = x2w_dir / "stage1.sha256"
    fb_json = x2w_dir / "fallbacks.json"
    x2w_objs = [obj_dir / f"{name.replace('.', '_')}.o" for name in img_order]

    if not (s1_stamp.is_file() and s1_stamp.read_text().strip() == s1_key and fb_json.is_file() and all(o.is_file() for o in x2w_objs)):
        subprocess.run([
            str(x2w_bin), "batch",
            "--manifest", str(manifest_path),
            "--mode", "obj",
            "--base", guest_base,
            "--inline", "--intrinsics", "--superopt",
            *(["--no-x87-nan"] if no_x87_nan else []),
            "--jobs", str(jobs),
            "--out-dir", str(obj_dir),
            "--fallbacks", str(fb_json),
            "--report", str(x2w_dir / "batch_report.json"),
        ], check=True)
        s1_stamp.write_text(s1_key)
        print(f"[stage 1] x2w_rs batch compiled 10 PEs in {time.monotonic() - t1:.2f}s", flush=True)
    else:
        print(f"[stage 1] x2w_rs batch CACHE HIT ({s1_key[:10]}) in {time.monotonic() - t1:.3f}s", flush=True)

    # Stage 2: Lift ONLY the ~500 fallback functions via lift.py + emit build/x2w/gen/table.c & funcs.h
    t2 = time.monotonic()
    fb_data = json.loads(fb_json.read_text())
    fb_h = hashlib.sha256(b"x2w_fb_v1\0")
    fb_h.update(s1_key.encode())
    for f in ("tools/recomp/lift.py", "tools/recomp/patches.py", "tools/recomp/x2w_build.py"):
        fb_h.update((ROOT / f).read_bytes())
    fb_key = fb_h.hexdigest()
    fb_stamp = gen_dir / "fb.sha256"

    all_entries: list[int] = []
    fb_set: set[int] = set()
    fb_by_img: list[tuple[str, str, list[int]]] = []
    for row in fb_data["images"]:
        nm = row["image"]
        stem = row["stem"]
        all_e = [int(x, 16) for x in row["all"]]
        fbs = [int(x, 16) for x in row["fallbacks"]]
        all_entries.extend(all_e)
        fb_set.update(fbs)
        if fbs:
            fb_by_img.append((nm, stem, fbs))
    all_entries = sorted(set(all_entries))

    fb_c_files: list[Path] = []
    if not (fb_stamp.is_file() and fb_stamp.read_text().strip() == fb_key and (gen_dir / "table.c").is_file()):
        # Write funcs.h declaring ALL entries (so fallback C can directly call x2w's f_<va>(Ctx*) wrappers!)
        funcs_h = '#pragma once\n#define RN_LIFTED\n#include "rt.h"\n' + "".join(f"void f_{e:x}(Ctx *c);\n" for e in all_entries)
        (gen_dir / "funcs.h").write_text(funcs_h)

        # Clean old fallback .c files
        for old in gen_dir.glob("fb_*.c"):
            old.unlink()

        tot_lifted = 0
        for nm, stem, fbs in fb_by_img:
            # lift.py calls patches.apply() itself, so pass the original unpatched PE from build/img/
            img_path = str(ROOT / man["images"][nm]["image"])
            fd = fn_dicts[nm]
            with mp.Pool(min(jobs, max(1, len(fbs) // 8 + 1)), initializer=_init_fb_worker, initargs=(img_path, fd)) as pool:
                res = pool.map(_lift_fb_one, sorted(fbs))
            parts = []
            for e, src, err in res:
                if err:
                    raise SystemExit(f"fallback lift failed on {nm} 0x{e:x}: {err}")
                parts.append(src)
            tot_lifted += len(parts)
            # Chunk at 120 functions per file for fast parallel compile
            for k in range(0, len(parts), 120):
                p = gen_dir / f"fb_{stem}_{k // 120:02d}.c"
                p.write_text('#include "funcs.h"\n' + "\n".join(parts[k:k + 120]) + "\n")
                fb_c_files.append(p)

        # table.c: rn_fn_addr has ALL entries; rn_fn_ptr has f_<va> ONLY for fallbacks, 0 for x2w_rs (filled by x2w_tabs_load)
        table_c = (
            '#include "funcs.h"\n'
            f"const uint32_t rn_fn_count = {len(all_entries)};\n"
            "const uint32_t rn_fn_addr[] = {" + ",".join(f"0x{e:x}" for e in all_entries) + "};\n"
            "void (*const rn_fn_ptr[])(Ctx *) = {" + ",".join(f"f_{e:x}" if e in fb_set else "0" for e in all_entries) + "};\n"
            + patches.c_table()
        )
        (gen_dir / "table.c").write_text(table_c)
        fb_stamp.write_text(fb_key)
        print(f"[stage 2] lifted {tot_lifted} fallback functions into {len(fb_c_files)} C files in {time.monotonic() - t2:.2f}s", flush=True)
    else:
        fb_c_files = sorted(gen_dir.glob("fb_*.c"))
        print(f"[stage 2] fallback C CACHE HIT ({len(fb_set)} fns in {len(fb_c_files)} files) in {time.monotonic() - t2:.3f}s", flush=True)

    # Stage 3: Compile host/*.c + image_tables.c + table.c + fb_*.c via content-addressed cache
    t3 = time.monotonic()
    cc = shutil.which("emcc")
    if not cc:
        raise SystemExit("emcc not found in PATH")
    comp_sig, compile_prefix = cached_compiler_info(cc, cache_dir)
    common_flags = [
        "-w", "-fno-strict-aliasing", *([] if lite else ["-pthread", "-matomics"]),
        "-msimd128", *(["-mtail-call"] if lite else []), "-mmultivalue",   # pthread engine: old browsers refuse tail calls (JSPI ones have them)
        "-mbulk-memory", "-mnontrapping-fptoint", "-msign-ext",
    ]
    # The shim's bytes are in the flags so an edit to it misses the object cache (collect_includes sees #include only).
    host_extra = ["-DRN_LITE", "-include", str(shim), f"-DRN_LITE_SHIM={hashlib.sha256(shim.read_bytes()).hexdigest()[:12]}"] if lite else []
    inc_host = str(ROOT / "host")
    inc_gen = str(ROOT / "build/gen")
    inc_xgen = str(gen_dir)
    inc_dirs = [ROOT / "host", ROOT / "build/gen", gen_dir]

    bytes_cache: dict[Path, bytes] = {}
    c_items: list[tuple[Path, list[str]]] = []
    for h in host_srcs:
        fl = ["-O3", *common_flags, *host_extra, f"-I{inc_host}", f"-I{inc_gen}"]
        if h == fast_src:
            fl.append("-ffp-contract=off")
        c_items.append((ROOT / h, fl))
    if lite:
        c_items.append((ROOT / "host/lite/x2w_regs.s", ["-mtail-call", "-mmultivalue", "-mbulk-memory"]))
    c_items.append((ROOT / "build/gen/image_tables.c", ["-O2", *common_flags, f"-I{inc_host}", f"-I{inc_gen}"]))
    c_items.append((gen_dir / "table.c", ["-O2", *common_flags, f"-I{inc_host}", f"-I{inc_xgen}"]))
    for fbc in fb_c_files:
        c_items.append((fbc, ["-O2", *common_flags, f"-I{inc_host}", f"-I{inc_xgen}"]))

    c_objs: list[Path] = []
    compile_tasks: list[tuple[list[str], Path, Path, list[str]]] = []
    hits = misses = 0
    for src, fl in c_items:
        sb = src.read_bytes()
        incs = collect_includes(sb, src.parent, inc_dirs, bytes_cache)
        kh = hashlib.sha256(b"mp_x2w_obj_v1\0")
        kh.update(comp_sig + b"\0")
        kh.update("\0".join(fl).encode() + b"\0")
        kh.update(src.name.encode() + b"\0" + sb + b"\0")
        for rel, data in incs:
            kh.update(rel.encode() + b"\0" + data + b"\0")
        key = kh.hexdigest()
        o = cache_dir / key[:2] / f"{key}.o"
        c_objs.append(o)
        if o.is_file() and o.stat().st_size > 0:
            hits += 1
        else:
            misses += 1
            compile_tasks.append((compile_prefix, src, o, fl))

    def _compile_one(task):
        pref, src, o, fl = task
        o.parent.mkdir(parents=True, exist_ok=True)
        tmp = o.with_name(f"{o.name}.{os.getpid()}.tmp")
        subprocess.run([*pref, *fl, "-c", str(src), "-o", str(tmp)], check=True)
        os.replace(tmp, o)
        return src.name

    if compile_tasks:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(jobs, len(compile_tasks))) as ex:
            list(ex.map(_compile_one, compile_tasks))
    print(f"[stage 3] C compile ({hits} hit / {misses} miss) in {time.monotonic() - t3:.2f}s", flush=True)

    # Stage 4: Link all 10 x2w .o + fallback .o + host .o -> web/out/maxpayne.{js,wasm} + x2w_rs fold
    t4 = time.monotonic()
    all_objs = x2w_objs + c_objs
    rsp = x2w_dir / "objects.rsp"
    rsp.write_text("\n".join(str(o) for o in all_objs) + "\n")
    out_dir = ROOT / ("web/out/lite" if lite else "web/out")
    out_dir.mkdir(parents=True, exist_ok=True)
    out_js = out_dir / "maxpayne.js"
    out_wasm = out_dir / "maxpayne.wasm"

    prof = os.environ.get("RN_PROF") not in (None, "", "0")
    trace_inst = os.environ.get("RN_TRACE_INST") not in (None, "", "0")
    defer_file = ROOT / "census/split_defer.txt"
    use_split = (not trace_inst) and (not lite) and defer_file.is_file() and os.environ.get("RN_SPLIT", "1") != "0"
    split_loader_js = ROOT / "web/split_loader.js"
    use_split_loader = (not lite) and split_loader_js.is_file() and os.environ.get("RN_SPLIT_LOADER", "1") != "0"
    need_names = prof or trace_inst or use_split

    link_cmd = [
        cc, "-O1", *([] if lite else ["-pthread", "-matomics"]), f"-Wl,--threads={jobs}",
        "-msimd128", *(["-mtail-call"] if lite else []), "-mmultivalue",
        "-mbulk-memory", "-mnontrapping-fptoint", "-msign-ext",
        f"@{rsp}", "-o", str(out_js),
        *(["--profiling-funcs"] if need_names else []),
        *(["--pre-js", str(split_loader_js)] if use_split_loader else []),
        "-sINITIAL_MEMORY=64MB", "-sALLOW_MEMORY_GROWTH=1", "-sMEMORY_GROWTH_LINEAR_STEP=16MB", "-sMAXIMUM_MEMORY=1920MB",
        "-sINCOMING_MODULE_JS_API=ENVIRONMENT,arguments,canvas,dynamicLibraries,elementPointerLock,instantiateWasm,locateFile,monitorRunDependencies,noExitRuntime,noInitialRun,onAbort,onExit,onRuntimeInitialized,postRun,preInit,preRun,print,printErr,setStatus,statusMessage,stderr,stdin,stdout,thisProgram,wasm,websocket,wasmMemory",
        *(["-sSTACK_SIZE=4MB", "-sIMPORTED_MEMORY=1", "-sJSPI", "-sJSPI_EXPORTS=rn_co_entry", "-Wl,--no-check-features"] if lite else
          ["-sSTACK_SIZE=4MB", "-sDEFAULT_PTHREAD_STACK_SIZE=2MB", "-sPROXY_TO_PTHREAD=1", "-sPTHREAD_POOL_SIZE=Module.rnPool||8"]),
        "-sEXIT_RUNTIME=1",
        "-sMODULARIZE=1", "-sEXPORT_NAME=MaxPayne",
        "-sEXPORTED_RUNTIME_METHODS=FS,ENV,HEAPU8,HEAP32,HEAPU32,HEAPF64" + (",callMain" if lite else ""),
        "-sEXPORTED_FUNCTIONS=" + ("_rn_co_entry,_emscripten_stack_set_limits,__emscripten_stack_restore," if lite else "") + "_main,_free,_rn_gpu_mailbox,_rn_input_ring,_rn_audio_ring,_rn_telem_addr,_rn_gamestate_addr,_rn_jump_box,_rn_moment_box,_rn_files_slot,_rn_sound_report,_rn_coop_box,_rn_coop_cam,_rn_coop_hud_data,_rn_menu_bridge,_rn_snap_buf,_rn_snap_stage,_rn_prefetch_buf,_rn_prefetch_go,_rn_fn_hits_ptr",
        "-sFORCE_FILESYSTEM=1", "-sENVIRONMENT=web,worker",
    ]
    subprocess.run(link_cmd, check=True)
    raw_sz = out_wasm.stat().st_size
    print(f"[stage 4] emcc/wasm-ld link in {time.monotonic() - t4:.2f}s | pre-fold = {raw_sz:,} B ({raw_sz/1048576:.2f} MiB)", flush=True)

    # Stage 5: Post-link x2w_rs fold (minimal LEB128 + exact & parametric ICF using `call`, zero JSC return_call trap)
    if os.environ.get("RN_FOLD", "1") != "0":
        t5 = time.monotonic()
        fold_tmp = x2w_dir / "maxpayne.fold.wasm"
        fold_rep = x2w_dir / "fold.json"
        subprocess.run([
            str(x2w_bin), "fold",
            "--in", str(out_wasm),
            "--out", str(fold_tmp),
            "--report", str(fold_rep),
            "--jobs", str(jobs),
            *(["--branch-hints"] if os.environ.get("RN_BRANCH_HINTS") not in (None, "", "0") else []),
        ], check=True)
        os.replace(fold_tmp, out_wasm)
        fold_sz = out_wasm.stat().st_size
        print(f"[stage 5] x2w_rs fold in {time.monotonic() - t5:.2f}s | folded maxpayne.wasm = {fold_sz:,} B ({fold_sz/1048576:.2f} MiB, {100*(fold_sz-raw_sz)/raw_sz:+.1f}%)", flush=True)

    # Optional Stage 5b: trace instrumentation (captures exact 100%-coverage hot function set for split_defer.txt)
    if trace_inst:
        t5b = time.monotonic()
        inst_tmp = x2w_dir / "maxpayne.trace.wasm"
        subprocess.run([str(x2w_bin), "trace-inst", "--in", str(out_wasm), "--out", str(inst_tmp)], check=True)
        os.replace(inst_tmp, out_wasm)
        os.replace(Path(f"{inst_tmp}.map.tsv"), ROOT / "web/out/maxpayne.wasm.map.tsv")
        print(f"[stage 5b] x2w_rs trace-inst in {time.monotonic() - t5b:.2f}s", flush=True)

    # Stage 6: Two-tier byte-level WASM split (1 placeholder import, zero re-encode bloat, strips name section)
    def_wasm = out_dir / "maxpayne.deferred.wasm"
    if use_split:
        t6 = time.monotonic()
        split_in = x2w_dir / "maxpayne.presplit.wasm"
        os.replace(out_wasm, split_in)
        subprocess.run([
            str(x2w_bin), "split",
            "--in", str(split_in),
            "--defer", str(defer_file),
            "--out-dir", str(ROOT / "web/out"),
            "--stem", "maxpayne",
        ], check=True)
        subprocess.run([sys.executable, str(ROOT / "tools/recomp/warm_slots.py"), str(split_in), str(ROOT / "census/warm_frame.txt"), str(out_dir / "maxpayne.warm.bin")], check=True)
        p_sz = out_wasm.stat().st_size
        s_sz = def_wasm.stat().st_size
        print(f"[stage 6] x2w_rs split in {time.monotonic() - t6:.2f}s | primary = {p_sz:,} B ({p_sz/1048576:.2f} MiB) | deferred = {s_sz:,} B ({s_sz/1048576:.2f} MiB)", flush=True)
    else:
        for stale in (def_wasm, Path(f"{def_wasm}.br"), out_dir / "split.json"):
            if stale.exists():
                stale.unlink()

    precompress_fn(str(out_wasm))
    if use_split and def_wasm.is_file():
        precompress_fn(str(def_wasm))
    if not lite:
        stamp_fn()      # web/out/maxpayne.inputs.json describes the pthread build only
    print(f"[done] total wall {time.monotonic() - t0:.2f}s", flush=True)


if __name__ == "__main__":
    import build as legacy_build
    build_web_x2w(legacy_build.HOST, legacy_build.FAST, legacy_build.precompress, legacy_build.stamp_web)
