#!/usr/bin/env python3
"""RN_PACK=1 build.py web: the same build with the DLLs packed right after the exe (0x8e0000..0xc70000, not 0x10000000..0x10a12000).

Wasm memory is committed from 0 up, so DLLs at 256 MB cost every device the 247 MB hole below them. Sources, census tables, docs
and names keep their addresses: this writes a derived tree, build/pack/, where every DLL address in what the build reads is
moved, and builds there. The tree is complete (tools/serve.py, tools/memmap.mjs and tools/build_public.py run from inside it, and
it has its own build/img: host/main.c map_image refuses an image whose base is not the table's).
What moves: 0x10xxxxxx literals and f_/x2w_ names inside a DLL, column 1 of census/fn/*_functions.tsv, HEAP_LO. 0x10000000 itself
stays (WS_VISIBLE). A DLL address inside a hex byte string stops the build: relocated bytes need a person to look.
Usage: python3 tools/recomp/pack.py [<game dir>]   (stage only; default game dir ~/Games/maxpayne-cc)
"""
import glob, json, os, re, shutil, subprocess, sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
OUT = os.path.join(ROOT, "build/pack")
TREES = ["host", "tools", "census", "web"]
TEXT = ["host/*.c", "host/*.h", "tools/recomp/*.py", "census/split_defer.txt"]
LIT = re.compile(r"(?<![0-9A-Za-z_])0[xX]10[0-9a-fA-F]{6}(?![0-9a-fA-F])")
NAME = re.compile(r"(?<![0-9A-Za-z])((?:f|x2w)_)(10[0-9a-f]{6})(?![0-9a-f])")
BYTES = re.compile(r'"((?:[0-9a-fA-F]{2}){4,})"')


def layout():
    """[(old base, old end, delta)] of every DLL and the first free 64 KB after the last one."""
    man = json.load(open(f"{ROOT}/census/images.json"))["images"]
    at, out = 0, []
    for n, v in man.items():
        base, size = int(v["base"], 16), int(v["size"], 16)
        if v["dll"]:
            out.append((base, base + size, at - base))
        else:
            at = base
        at = (at + size + 0xffff) & ~0xffff
    return out, at


def stage(game):
    ranges, heap_lo = layout()

    def move(v):
        return next((v + d for lo, hi, d in ranges if lo <= v <= hi and v != 0x10000000), v)

    def lit(m):
        v = int(m[0], 16)
        return m[0] if move(v) == v else f"{move(v):#x}"

    os.makedirs(OUT, exist_ok=True)
    for t in TREES:
        subprocess.run(["rsync", "-a", "--delete", "--checksum", "--exclude", "/out/", "--exclude", "__pycache__/", f"{ROOT}/{t}/", f"{OUT}/{t}/"], check=True)
    for d in ("build/gen", "build/obj_cache", "build/launcher"):
        os.makedirs(f"{OUT}/{d}", exist_ok=True)
    for link in ("node_modules", ".venv"):
        if os.path.exists(f"{ROOT}/{link}") and not os.path.lexists(f"{OUT}/{link}"):
            os.symlink(f"{ROOT}/{link}", f"{OUT}/{link}")
    if os.path.isdir(f"{ROOT}/build/launcher"):
        shutil.copytree(f"{ROOT}/build/launcher", f"{OUT}/build/launcher", dirs_exist_ok=True)
    moved = 0
    for p in sorted(q for g in TEXT for q in glob.glob(f"{OUT}/{g}")):
        if os.path.basename(p) in ("pack.py", "images.py"):
            continue
        s = open(p).read()
        for m in BYTES.finditer(s):
            b = bytes.fromhex(m[1])
            for k in range(len(b) - 3):
                v = int.from_bytes(b[k:k + 4], "little")
                if move(v) != v:
                    sys.exit(f"pack: {p}: DLL address {v:#x} inside the byte string {m[1][:40]}")
        t, a = LIT.subn(lit, s)
        t, b = NAME.subn(lambda m: f"{m[1]}{move(int(m[2], 16)):x}", t)
        if p.endswith("host/host.h"):
            t, n = re.subn(r"(#define HEAP_LO\s+)0x11000000u", rf"\g<1>{heap_lo:#010x}u", t)
            assert n == 1, "host.h HEAP_LO"
        moved += a + b
        open(p, "w").write(t)
    for p in glob.glob(f"{OUT}/census/fn/*_functions.tsv"):
        t, n = re.subn(r"^10[0-9a-f]{6}(?=\s)", lambda m: f"{move(int(m[0], 16)):x}", open(p).read(), flags=re.M)
        moved += n
        open(p, "w").write(t)
    # images.py takes the bases from here; x2w_build.py hands the moves to x2w_rs (its table of C runtime functions is by address).
    json.dump({"ranges": ranges, "heap_lo": heap_lo}, open(f"{OUT}/census/pack.json", "w"))
    subprocess.run([sys.executable, "tools/recomp/images.py", game], cwd=OUT, check=True, stdout=subprocess.DEVNULL)
    print(f"pack: {moved} addresses moved, images end at {heap_lo:#x}, tree {OUT}")


def build(argv):
    stage(os.environ.get("RN_GAME") or os.path.expanduser("~/Games/maxpayne-cc"))
    env = {k: v for k, v in os.environ.items() if k != "RN_PACK"}
    sys.exit(subprocess.run([sys.executable, "tools/recomp/build.py", *argv], cwd=OUT, env=env).returncode)


if __name__ == "__main__":
    stage(sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/Games/maxpayne-cc"))
