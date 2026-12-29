"""difftest.py backend for the web build: the x2w_rs objects and fallback C that build/x2w/objects.rsp links, folded as the
shipped module is, run in V8 (node) one case at a time. link() needs emcc and a finished `build.py web`."""
import ctypes, os, select, struct, subprocess, sys, threading

OUT = "build/dtwasm"


def link(nhost):
    """nhost: host/*.c objects (and image_tables.c) to leave out of objects.rsp; difftest_wasm.c stands in for them."""
    objs = open("build/x2w/objects.rsp").read().split()
    nx = sum("/x2w/obj/" in o for o in objs)
    objs = objs[:nx] + objs[nx + nhost + 1:]
    os.makedirs(OUT, exist_ok=True)
    js, wasm = f"{OUT}/dt.cjs", f"{OUT}/dt.wasm"
    feats = ["-pthread", "-matomics", "-msimd128", "-mtail-call", "-mmultivalue", "-mbulk-memory", "-mnontrapping-fptoint", "-msign-ext"]
    subprocess.run(["emcc", "-O1", "-w", *feats, "-fno-strict-aliasing", "-Ihost", "-o", js, *objs, "tools/recomp/difftest_wasm.c",
                    "host/cpu.c", "host/widescreen.c", "-sENVIRONMENT=node,worker", "-sMODULARIZE=1", "-sINITIAL_MEMORY=1024MB",
                    "-sSTACK_SIZE=16MB", "-sEXPORTED_RUNTIME_METHODS=HEAPU8", "-sEXIT_RUNTIME=0", "-Wl,--threads=8"], check=True)
    x2w = os.environ.get("RN_X2W_RS") or "build/cargo-target/release/x2w_rs"
    subprocess.run([x2w, "fold", "--in", wasm, "--out", wasm + ".f", "--report", f"{OUT}/fold.json", "--jobs", "8"], check=True)
    os.replace(wasm + ".f", wasm)


class Runner:
    """rn_call(ctx, entry) in V8. mem is difftest's host copy of guest memory: read for the input, patched with the result."""
    SECS = 20

    def __init__(self, regions, images, memsz, mem):
        self.regions, self.images, self.memsz, self.mem, self.p = regions, images, memsz, mem, None

    def start(self):
        self.p = subprocess.Popen(["node", "--stack-size=8000", "tools/recomp/difftest_wasm.mjs", os.path.abspath(f"{OUT}/dt.cjs")],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        self.put(struct.pack("<II", self.memsz, len(self.regions)))
        for k, (b, sz) in enumerate(self.regions):
            self.put(struct.pack("<II", b, sz) + (self.images[k] if k < len(self.images) else bytes(sz)))
        assert self.get(1, 120) == b"\1"

    def put(self, b):
        v = memoryview(b)
        while v:
            v = v[self.p.stdin.write(v[:1 << 20]):]

    def get(self, n, secs=SECS):
        out = bytearray()
        while len(out) < n:
            if not select.select([self.p.stdout], [], [], secs)[0]:
                raise TimeoutError
            b = self.p.stdout.read(n - len(out))
            if not b:
                raise EOFError
            out += b
        return bytes(out)

    def run(self, c, entry):
        """c: difftest.py Ctx (64-bit pointers). Fills it as lib.rn_call would; returns the stop text."""
        if self.p is None or self.p.poll() is not None:
            self.start()
        w = bytearray(256)                                   # host/rt.h Ctx with 32-bit pointers (offsets: host/cpu.c asserts)
        struct.pack_into("<8I", w, 0, *c.r)
        struct.pack_into("<I", w, 56, c.fs)
        struct.pack_into("<4I", w, 92, c.fcw, c.fsw, c.ftop, c.ftag)
        struct.pack_into("<8d", w, 112, *c.st)
        struct.pack_into("<8Q", w, 184, *c.mm)
        self.put(struct.pack("<II", entry, 2) + bytes(w))
        for b, sz in self.regions[-2:]:
            self.put(ctypes.string_at(self.mem + b, sz))
        try:
            nw, nd = struct.unpack("<II", self.get(8))
            why = self.get(nw).decode()
            w = self.get(256)
            pages = struct.unpack(f"<{nd}I", self.get(4 * nd))
            for a in pages:
                ctypes.memmove(self.mem + a, self.get(4096), 4096)
        except (TimeoutError, EOFError) as x:
            self.p.kill(); self.p.wait(); self.p = None
            c.halt = 1
            return "trap hang" if isinstance(x, TimeoutError) else "trap exit"
        c.r[:] = struct.unpack_from("<8I", w, 0)
        c.ret, c.halt, c.halt_at = struct.unpack_from("<3I", w, 40)
        c.fcw, c.fsw, c.ftop, c.ftag = struct.unpack_from("<4I", w, 92)
        ctypes.memmove(c.st, w[112:176], 64)
        ctypes.memmove(c.mm, w[184:248], 64)
        if why.startswith("trap"):
            c.halt = 1
        return why
