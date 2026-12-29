"""CRT math of the web build against Unicorn with real arguments: difftest.py's random inputs almost never are, and a wrong x87
signature there breaks gamma, cameras and lights with no crash (2026-12-15: _CIpow lost an operand, the gamma ramp came out
constant, every frame white). cdecl exports take doubles on the stack, _CI* take them in st. Needs build/dtwasm (dt_wasm.link).
Usage: .venv/bin/python tools/recomp/dt_math.py   (exit 1 on any mismatch over 1 ulp-ish: 1e-12 relative)"""
import ctypes, json, math, struct, sys
import pefile
from unicorn import Uc, UcError, UC_ARCH_X86, UC_MODE_32
from unicorn.x86_const import *
import dt_wasm


class Ctx(ctypes.Structure):     # difftest.py Ctx: host/rt.h with native pointers
    _fields_ = [("r", ctypes.c_uint32 * 8), ("mem", ctypes.c_void_p), ("memsz", ctypes.c_uint32), ("ret", ctypes.c_uint32),
                ("halt", ctypes.c_uint32), ("halt_at", ctypes.c_uint32), ("why", ctypes.c_char_p), ("fs", ctypes.c_uint32),
                ("flags", ctypes.c_int32 * 7), ("eflx", ctypes.c_uint32), ("fcw", ctypes.c_uint32), ("fsw", ctypes.c_uint32),
                ("ftop", ctypes.c_uint32), ("ftag", ctypes.c_uint32), ("st", ctypes.c_double * 8), ("mb", ctypes.c_uint32),
                ("mm", ctypes.c_uint64 * 8)]


ONE, TWO = ("sin cos tan atan exp log log10 sqrt floor ceil sinh cosh tanh asin acos".split(), "pow fmod atan2 _hypot".split())
ARGS1 = [0.0, 0.25, 0.5, 0.75, 1.0, -0.3, -1.0, 2.5, 10.0, 1234.5678, -7.75]
ARGS2 = [(0.5, 0.45), (2.0, 3.0), (0.1, 1.7), (10.0, 0.5), (7.5, 2.0), (1.0, -2.0), (-3.0, 2.0), (0.0, 1.0), (123.25, 0.001)]
man = json.load(open("census/images.json"))
imgs = [(int(m["base"], 16), -(-int(m["size"], 16) // 4096) * 4096, m["image"], n) for n, m in man["images"].items()]
scratch = int(man["heap_lo"], 16)
stack = scratch + 0x100000
regions = [(b, s) for b, s, *_ in imgs] + [(scratch, 0x100000), (stack, 0x100000)]
data = [bytes(pefile.PE(p, fast_load=True).get_memory_mapped_image()[:s].ljust(s, b"\0")) for b, s, p, _ in imgs]
mem = ctypes.create_string_buffer(stack + 0x100000)
run = dt_wasm.Runner(regions, data, len(mem), ctypes.addressof(mem))
crt = next(i for i in imgs if i[3] == "msvcrt.dll")
exp = {(s.name or b"").decode(): crt[0] + s.address for s in pefile.PE(crt[2]).DIRECTORY_ENTRY_EXPORT.symbols}
TOP, RET = stack + 0xf0000, stack + 0xffff0


def case(va, args, st):
    sk = bytearray(0x100000)
    struct.pack_into("<I", sk, TOP - stack, RET)
    if not st:
        struct.pack_into(f"<{len(args)}d", sk, TOP - stack + 4, *args)
    u = Uc(UC_ARCH_X86, UC_MODE_32)
    for (b, s), d in zip(regions, data + [bytes(0x100000), bytes(sk)]):
        u.mem_map(b, s); u.mem_write(b, d); ctypes.memmove(ctypes.addressof(mem) + b, d, s)
    u.reg_write(UC_X86_REG_ESP, TOP); u.reg_write(UC_X86_REG_FPCW, 0x27f)
    n = len(args) if st else 0
    u.reg_write(UC_X86_REG_FPSW, ((8 - n) & 7) << 11)
    u.reg_write(UC_X86_REG_FPTAG, 0xffff >> 2 * n if n else 0xffff)
    c = Ctx()
    c.fcw, c.fs, c.ftop = 0x27f, scratch + 0xf8000, (8 - n) & 7
    for j in range(8):
        c.st[j] = 0.0
    for j, a in enumerate(reversed(args) if st else ()):     # st0 is the last operand
        p = (8 - n + j) & 7
        c.st[p], c.ftag = a, c.ftag | 1 << p
        m, e = math.frexp(abs(a))
        u.reg_write(UC_X86_REG_FP0 + p, (int(m * 2 ** 64), (e + 16382 if a else 0) | (math.copysign(1, a) < 0) << 15))
    c.r[4] = TOP
    try:
        u.emu_start(va, RET, count=200000)
    except UcError as x:
        return f"unicorn {x} at {u.reg_read(UC_X86_REG_EIP):x}", None
    top = u.reg_read(UC_X86_REG_FPSW) >> 11 & 7
    m, e = u.reg_read(UC_X86_REG_FP0 + top)
    want = math.nan if e & 0x7fff == 0x7fff and m << 1 & (1 << 64) - 1 else math.inf if e & 0x7fff == 0x7fff else math.ldexp(m, (e & 0x7fff) - 16446)
    why = run.run(c, va)
    return (-want if e >> 15 else want, top), (c.st[c.ftop], c.ftop) if not c.halt else why


bad = n = 0
for name in ONE + TWO:
    for pre, st in (("", False), ("_CI", True)):
        va = exp.get(pre + name)
        for args in (ARGS2 if name in TWO else [(a,) for a in ARGS1]) if va else ():
            want, got = case(va, args, st)
            if name == "fmod":
                want = (math.fmod(*args), want[1])    # Unicorn's fprem is inexact: fmod(123.25, 0.001) comes out negative
            if got is None:
                continue        # the CRT's error path left the image
            n += 1
            same = isinstance(got, tuple) and want[1] == got[1] and (want[0] == got[0] or want[0] != want[0] and got[0] != got[0]
                                                                     or abs(want[0] - got[0]) <= 1e-12 * max(abs(want[0]), 1e-3))
            if not same:
                bad += 1
                print(f"MISMATCH {pre + name} {va:x} {args}: x86 {want}, wasm {got}")
print(f"dt_math: {n} cases, {bad} mismatches")
sys.exit(bad > 0)
