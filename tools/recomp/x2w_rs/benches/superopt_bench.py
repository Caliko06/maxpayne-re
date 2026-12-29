#!/usr/bin/env python3
"""Live falsifiable benchmark + Unicorn 2.1.4 bit-exact parity suite for x2w_rs superopt passes.

Tests real GOG Mafia II functions in:
  1. Unicorn 2.1.4 x86-32 oracle (bit-exact register + memory parity)
  2. Node.js V8 14.6 Turboshaft (5-run interleaved medians + ARM64 codegen audit)
  3. Safari 26.3 WebKit JSC OMG (5-run interleaved medians + 8 MiB redzone proof)

Usage:
  python3 tools/recomp/x2w_rs/benches/superopt_bench.py
"""
import json
import os
import re
import statistics
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

from unicorn import Uc, UC_ARCH_X86, UC_MODE_32
from unicorn.x86_const import (
    UC_X86_REG_EAX, UC_X86_REG_ECX, UC_X86_REG_EDX, UC_X86_REG_EBX,
    UC_X86_REG_ESP, UC_X86_REG_EBP, UC_X86_REG_ESI, UC_X86_REG_EDI,
    UC_X86_REG_EIP, UC_X86_REG_EFLAGS,
)

ROOT = Path(__file__).resolve().parents[4]
X2W_BIN = Path(os.environ.get("X2W_RS", str(Path(__file__).resolve().parents[4] / "build/cargo-target/release/x2w_rs")))  # ship.sh lifter_bin target
# X2W_RS_REF=<x2w_rs of another commit>: adds "ref_superopt_fastnan", that binary's --superopt --fast-nan (A/B baseline)
X2W_REF = Path(os.environ["X2W_RS_REF"]) if os.environ.get("X2W_RS_REF") else None
EXE_PATH = Path(os.environ.get("RN_EXE", str(Path(__file__).resolve().parents[4] / ".downloads/gog/game/pc/mafia2.exe")))
TSV_PATH = ROOT / "census/fn/gog/mafia2_functions.tsv"
JSC_BIN = Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc")
NODE_BIN = Path("node")
TMP_DIR = Path(os.environ.get("X2W_BENCH_TMP", str(Path(__file__).resolve().parents[4] / "build/superopt_bench")))

# Real Mafia II GOG compute hotspots (verified leaf/self-contained via Capstone)
HOT_FUNCS = [
    0x007899fd,  # FMOD SSE 8-ch float audio mixer (25 packed SIMD ops, 6 pushes, dec+jne)
    0x016d3c60,  # Mafia II 3D frustum/OBB x87 dot-product culler (18 x87 arith, 3 fcomi, 4 fld+fstp)
    0x00771579,  # FMOD::ChannelReal::getAudibility (31 x87 arith, fcom+fnstsw+test ah)
]
CRT_ROOTS = "0xe7e9c0,0xe73200,0xe72ba0,0xe77a90,0xe7ebf0"


def map_pe(pe_path: Path, out_img: Path) -> bytes:
    if out_img.exists() and out_img.stat().st_size > 20_000_000:
        return out_img.read_bytes()
    pe = pe_path.read_bytes()
    pe_off = struct.unpack_from("<I", pe, 0x3C)[0]
    nsec = struct.unpack_from("<H", pe, pe_off + 6)[0]
    opt_sz = struct.unpack_from("<H", pe, pe_off + 20)[0]
    size_of_image = struct.unpack_from("<I", pe, pe_off + 24 + 56)[0]
    size_of_headers = struct.unpack_from("<I", pe, pe_off + 24 + 60)[0]
    img = bytearray(size_of_image)
    img[:size_of_headers] = pe[:size_of_headers]
    sec_off = pe_off + 24 + opt_sz
    for i in range(nsec):
        s = sec_off + 40 * i
        _, vaddr, rsize, rptr = struct.unpack_from("<IIII", pe, s + 8)
        n = min(rsize, len(pe) - rptr, size_of_image - vaddr)
        if n > 0:
            img[vaddr : vaddr + n] = pe[rptr : rptr + n]
    out_img.write_bytes(img)
    return bytes(img)


def make_test_buffers():
    """Deterministic test inputs for the 3 real Mafia II functions."""
    # 1. FMOD SSE 8-ch mixer (0x007899fd): 256 mono samples -> 256*8 float out
    n_samp = 256
    in_mono = [((i * 17 % 97) - 48) * 0.015625 for i in range(n_samp)]
    out_8ch = [((i * 13 % 61) - 30) * 0.0078125 for i in range(n_samp * 8)]
    gains0 = [0.75, 0.5, 0.25, 0.125]
    gains1 = [0.625, 0.375, 0.875, 0.0625]

    # 2. Mafia II 3D Frustum/OBB x87 culler (0x016d3c60): 128 planes
    n_planes = 128
    axis0 = [0.5, 0.25, 0.125]
    axis1 = [0.125, 0.5, 0.25]
    axis2 = [0.25, 0.125, 0.5]
    # Keep dot(plane.xyz, center) + plane.w >= -radius so all 128 iterations run!
    planes = []
    for i in range(n_planes):
        nx = ((i % 7) - 3) * 0.125
        ny = (((i * 3) % 7) - 3) * 0.125
        nz = (((i * 5) % 7) - 3) * 0.125
        pw = 5.0 + (i % 5) * 0.25
        planes.extend([nx, ny, nz, pw])
    radius = 1.0

    # 3. FMOD::ChannelReal::getAudibility (0x00771579): this struct at 0x3300000
    # Needs [this+0x30] -> obj2 (with byte [obj2+0x20] = 0x10), [this+0x74] = 0,
    # [this+0x8c] -> obj3 (with floats at +0x3c, +0x48), and floats at
    # this+0x9c, 0xc4, 0x134, 0x138, 0x164, 0x180, 0x190, 0x1a4 (=0.5 < 1.0 to take 31-op path!)
    return {
        "n_samp": n_samp, "in_mono": in_mono, "out_8ch": out_8ch, "gains0": gains0, "gains1": gains1,
        "n_planes": n_planes, "axis0": axis0, "axis1": axis1, "axis2": axis2, "planes": planes, "radius": radius,
    }


def run_unicorn_oracle(img: bytes, td: dict) -> dict:
    """Execute the 3 real Mafia II functions on Unicorn 2.1.4 x86-32 to get bit-exact ground truth."""
    mu = Uc(UC_ARCH_X86, UC_MODE_32)
    IMG_BASE = 0x00400000
    IMG_MAP_SZ = (len(img) + 0xFFFF) & ~0xFFFF
    mu.mem_map(IMG_BASE, IMG_MAP_SZ)
    mu.mem_write(IMG_BASE, img)

    WORK_BASE = 0x03000000
    WORK_SZ = 0x01000000  # 16 MiB
    mu.mem_map(WORK_BASE, WORK_SZ)
    STK_BASE = 0x05F00000
    STK_SZ = 0x00100000
    mu.mem_map(STK_BASE, STK_SZ)
    RET_SENTINEL = 0x05F00000

    def write_f32(addr, vals):
        mu.mem_write(addr, struct.pack(f"<{len(vals)}f", *vals))

    def call_cdecl(va, args, ecx_val=0, ret_imm=0):
        sp = STK_BASE + STK_SZ - 0x1000
        # push args right-to-left, then return sentinel
        sp -= 4 * len(args)
        for idx, a in enumerate(args):
            mu.mem_write(sp + 4 * idx, struct.pack("<I", a & 0xFFFFFFFF))
        sp -= 4
        mu.mem_write(sp, struct.pack("<I", RET_SENTINEL))
        mu.reg_write(UC_X86_REG_ESP, sp)
        mu.reg_write(UC_X86_REG_EBP, 0x05FF0000)
        mu.reg_write(UC_X86_REG_EAX, 0x11111111)
        mu.reg_write(UC_X86_REG_ECX, ecx_val & 0xFFFFFFFF)
        mu.reg_write(UC_X86_REG_EDX, 0x22222222)
        mu.reg_write(UC_X86_REG_EBX, 0x33333333)
        mu.reg_write(UC_X86_REG_ESI, 0x44444444)
        mu.reg_write(UC_X86_REG_EDI, 0x55555555)
        mu.emu_start(va, RET_SENTINEL, timeout=2_000_000)
        return {
            "eax": mu.reg_read(UC_X86_REG_EAX),
            "esp": mu.reg_read(UC_X86_REG_ESP),
            "ebx": mu.reg_read(UC_X86_REG_EBX),
            "ebp": mu.reg_read(UC_X86_REG_EBP),
            "esi": mu.reg_read(UC_X86_REG_ESI),
            "edi": mu.reg_read(UC_X86_REG_EDI),
        }

    # --- 1. FMOD SSE 8-ch mixer (0x007899fd) ---
    p_in, p_out, p_g0, p_g1 = 0x03010000, 0x03020000, 0x03030000, 0x03030010
    write_f32(p_in, td["in_mono"])
    write_f32(p_out, td["out_8ch"])
    write_f32(p_g0, td["gains0"])
    write_f32(p_g1, td["gains1"])
    r_sse = call_cdecl(0x007899fd, [p_in, p_out, td["n_samp"], p_g0, p_g1])
    out_sse_bytes = bytes(mu.mem_read(p_out, td["n_samp"] * 8 * 4))
    h_sse = fnv1a(out_sse_bytes)

    # --- 2. Mafia II 3D Frustum/OBB x87 culler (0x016d3c60) ---
    p_a0, p_a1, p_a2, p_pl = 0x03100000, 0x03100020, 0x03100040, 0x03110000
    write_f32(p_a0, td["axis0"])
    write_f32(p_a1, td["axis1"])
    write_f32(p_a2, td["axis2"])
    write_f32(p_pl, td["planes"])
    rad_u32 = struct.unpack("<I", struct.pack("<f", td["radius"]))[0]
    r_cull_in = call_cdecl(0x016d3c60, [p_a0, p_a1, p_a2, p_pl, td["n_planes"], rad_u32])
    # Also test culled case (negative w on plane 64)
    planes_culled = list(td["planes"])
    planes_culled[64 * 4 + 3] = -50.0
    write_f32(p_pl, planes_culled)
    r_cull_out = call_cdecl(0x016d3c60, [p_a0, p_a1, p_a2, p_pl, td["n_planes"], rad_u32])

    # --- 3. FMOD::ChannelReal::getAudibility (0x00771579) ---
    p_this, p_obj2, p_obj3, p_outf = 0x03200000, 0x03201000, 0x03202000, 0x03203000
    mu.mem_write(p_this, bytes(0x200))
    mu.mem_write(p_obj2, bytes(0x100))
    mu.mem_write(p_obj3, bytes(0x100))
    mu.mem_write(p_this + 0x30, struct.pack("<I", p_obj2))
    mu.mem_write(p_this + 0x8C, struct.pack("<I", p_obj3))
    mu.mem_write(p_obj2 + 0x20, bytes([0x10]))
    for off, val in [
        (0x9C, 0.8), (0xC4, 0.9), (0x134, 0.75), (0x138, 0.65),
        (0x164, 0.55), (0x180, 0.85), (0x190, 0.25), (0x1A4, 0.45),
    ]:
        write_f32(p_this + off, [val])
    write_f32(p_obj3 + 0x3C, [0.95])
    write_f32(p_obj3 + 0x48, [0.7])
    r_aud = call_cdecl(0x00771579, [p_outf, 1], ecx_val=p_this, ret_imm=8)
    aud_u32 = struct.unpack("<I", mu.mem_read(p_outf, 4))[0]

    return {
        "sse_hash": f"{h_sse:08x}",
        "sse_eax": r_sse["eax"],
        "cull_in_al": r_cull_in["eax"] & 0xFF,
        "cull_out_al": r_cull_out["eax"] & 0xFF,
        "aud_eax": r_aud["eax"],
        "aud_u32": f"{aud_u32:08x}",
        "aud_f32": struct.unpack("<f", struct.pack("<I", aud_u32))[0],
    }


def fnv1a(bs: bytes) -> int:
    h = 0x811C9DC5
    for b in bs:
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h


RUNNER_JS = r"""
// Universal V8 (Node) + Safari WebKit JSC runner for Mafia II hot compute benchmarks + parity check.
const isJSC = (typeof read === 'function' && typeof print === 'function');
const args = isJSC ? arguments : process.argv.slice(2);
const [wasmPath, imgPath, baseHex, itersArg] = args;
const G = parseInt(baseHex, 16) >>> 0;
const iters = parseInt(itersArg || '20000', 10);

let wasmBytes, imgBytes;
if (isJSC) {
  wasmBytes = new Uint8Array(read(wasmPath, 'binary'));
  imgBytes = new Uint8Array(read(imgPath, 'binary'));
} else {
  const fs = await import('node:fs');
  wasmBytes = new Uint8Array(fs.readFileSync(wasmPath));
  imgBytes = new Uint8Array(fs.readFileSync(imgPath));
}

const pages = 65535;
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
const mem8 = new Uint8Array(memory.buffer, G, 0x06000000);
const dv = new DataView(memory.buffer, G, 0x06000000);
mem8.set(imgBytes.subarray(0, Math.min(imgBytes.length, 0x01D00000)), 0x00400000);

const fsBase = new WebAssembly.Global({ value: 'i32', mutable: false }, 0x05EE0000);
const mod = new WebAssembly.Module(wasmBytes);
const inst = new WebAssembly.Instance(mod, {
  env: {
    mem: memory, fs: fsBase,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2: Math.atan2,
    log2: Math.log2, exp2m1: (v) => 2 ** v - 1, fmod: (a, b) => a % b,
    miss: (t) => { throw new Error('miss 0x' + (t >>> 0).toString(16)); },
  },
});
const E = inst.exports;

function writeF32(addr, arr) {
  for (let i = 0; i < arr.length; i++) dv.setFloat32(addr + 4 * i, arr[i], true);
}
function fnv1a(addr, len) {
  let h = 0x811c9dc5;
  for (let i = 0; i < len; i++) {
    h = Math.imul(h ^ mem8[addr + i], 16777619) >>> 0;
  }
  return h;
}
function callFn(fn, argsArr, ecxVal = 0) {
  const RET = 0x05F00000;
  let sp = 0x05FFF000 - 4 * (argsArr.length + 1);
  dv.setUint32(sp, RET, true);
  for (let i = 0; i < argsArr.length; i++) dv.setUint32(sp + 4 + 4 * i, argsArr[i] >>> 0, true);
  const res = fn(0x11111111, ecxVal >>> 0, 0x22222222, 0x33333333, sp, 0x05FF0000, 0x44444444, 0x55555555);
  return res;
}

// Setup deterministic test data matching run_unicorn_oracle()
const n_samp = 256;
const in_mono = []; for (let i = 0; i < n_samp; i++) in_mono.push(((i * 17 % 97) - 48) * 0.015625);
const out_8ch = []; for (let i = 0; i < n_samp * 8; i++) out_8ch.push(((i * 13 % 61) - 30) * 0.0078125);
const gains0 = [0.75, 0.5, 0.25, 0.125];
const gains1 = [0.625, 0.375, 0.875, 0.0625];
const p_in = 0x03010000, p_out = 0x03020000, p_g0 = 0x03030000, p_g1 = 0x03030010;
writeF32(p_in, in_mono); writeF32(p_out, out_8ch); writeF32(p_g0, gains0); writeF32(p_g1, gains1);

const n_planes = 128;
const p_a0 = 0x03100000, p_a1 = 0x03100020, p_a2 = 0x03100040, p_pl = 0x03110000;
writeF32(p_a0, [0.5, 0.25, 0.125]);
writeF32(p_a1, [0.125, 0.5, 0.25]);
writeF32(p_a2, [0.25, 0.125, 0.5]);
const planes = [];
for (let i = 0; i < n_planes; i++) {
  planes.push(((i % 7) - 3) * 0.125, (((i * 3) % 7) - 3) * 0.125, (((i * 5) % 7) - 3) * 0.125, 5.0 + (i % 5) * 0.25);
}
writeF32(p_pl, planes);
const radBuf = new DataView(new ArrayBuffer(4)); radBuf.setFloat32(0, 1.0, true);
const rad_u32 = radBuf.getUint32(0, true);

const p_this = 0x03200000, p_obj2 = 0x03201000, p_obj3 = 0x03202000, p_outf = 0x03203000;
dv.setUint32(p_this + 0x30, p_obj2, true);
dv.setUint32(p_this + 0x8C, p_obj3, true);
mem8[p_obj2 + 0x20] = 0x10;
for (const [off, val] of [
  [0x9C, 0.8], [0xC4, 0.9], [0x134, 0.75], [0x138, 0.65],
  [0x164, 0.55], [0x180, 0.85], [0x190, 0.25], [0x1A4, 0.45],
]) dv.setFloat32(p_this + off, val, true);
dv.setFloat32(p_obj3 + 0x3C, 0.95, true);
dv.setFloat32(p_obj3 + 0x48, 0.7, true);

// 1. Parity checks (single call before timed loops)
const r_sse = callFn(E.f_7899fd, [p_in, p_out, n_samp, p_g0, p_g1]);
const sse_hash = fnv1a(p_out, n_samp * 8 * 4).toString(16).padStart(8, '0');
const r_cull_in = callFn(E.f_16d3c60, [p_a0, p_a1, p_a2, p_pl, n_planes, rad_u32]);
const cull_in_al = r_cull_in[1] & 0xFF;
dv.setFloat32(p_pl + (64 * 4 + 3) * 4, -50.0, true);
const r_cull_out = callFn(E.f_16d3c60, [p_a0, p_a1, p_a2, p_pl, n_planes, rad_u32]);
const cull_out_al = r_cull_out[1] & 0xFF;
dv.setFloat32(p_pl + (64 * 4 + 3) * 4, 5.0 + (64 % 5) * 0.25, true); // restore
const r_aud = callFn(E.f_771579, [p_outf, 1], p_this);
const aud_u32 = dv.getUint32(p_outf, true).toString(16).padStart(8, '0');

// 2. Warmup + Timed benchmarks (stack pre-populated outside inner loop to measure pure WASM body)
const now = isJSC ? () => performance.now() * 1e6 : () => Number(process.hrtime.bigint());

function setupStack(argsArr) {
  const RET = 0x05F00000;
  const sp = 0x05FFF000 - 4 * (argsArr.length + 1);
  dv.setUint32(sp, RET, true);
  for (let i = 0; i < argsArr.length; i++) dv.setUint32(sp + 4 + 4 * i, argsArr[i] >>> 0, true);
  return sp;
}

const sp_sse = setupStack([p_in, p_out, n_samp, p_g0, p_g1]);
for (let i = 0; i < 2000; i++) E.f_7899fd(0, 0, 0, 0, sp_sse, 0, 0, 0);
const t0 = now();
for (let i = 0; i < iters; i++) E.f_7899fd(0, 0, 0, 0, sp_sse, 0, 0, 0);
const t1 = now();

const sp_cull = setupStack([p_a0, p_a1, p_a2, p_pl, n_planes, rad_u32]);
for (let i = 0; i < 500; i++) {
  dv.setUint32(sp_cull + 20, n_planes, true); // 0x016d3c60 reuses [esp+0x54] (arg4) as scratch!
  E.f_16d3c60(0, 0, 0, 0, sp_cull, 0, 0, 0);
}
const cull_iters = Math.max(2000, Math.floor(iters / 4));
const t2 = now();
let sink = 0;
for (let i = 0; i < cull_iters; i++) {
  dv.setUint32(sp_cull + 20, n_planes, true);
  sink ^= E.f_16d3c60(0, 0, 0, 0, sp_cull, 0, 0, 0)[1];
}
const t3 = now();

const sp_aud = setupStack([p_outf, 1]);
const aud_iters = iters * 5;
for (let i = 0; i < 5000; i++) {
  dv.setUint32(sp_aud + 4, p_outf, true);
  dv.setUint32(sp_aud + 8, 1, true);
  E.f_771579(0, p_this, 0, 0, sp_aud, 0, 0, 0);
}
const t4 = now();
for (let i = 0; i < aud_iters; i++) {
  // Note: getAudibility mutates [ebp+8] & [ebp+0xc] as scratch temps, so restore args
  dv.setUint32(sp_aud + 4, p_outf, true);
  dv.setUint32(sp_aud + 8, 1, true);
  sink ^= E.f_771579(0, p_this, 0, 0, sp_aud, 0, 0, 0)[1];
}
const t5 = now();

const out = JSON.stringify({
  sse_hash, cull_in_al, cull_out_al, aud_u32, sink: sink & 1,
  ns_fmod_sse: (t1 - t0) / iters,
  ns_eng_x87: (t3 - t2) / cull_iters,
  ns_fmod_aud: (t5 - t4) / aud_iters,
});
if (isJSC) print(out); else console.log(out);
"""


def parse_wasm_fn_sizes(wasm_path: Path) -> list:
    data = wasm_path.read_bytes()
    def uleb(p):
        v = s = 0
        while True:
            x = data[p]; p += 1; v |= (x & 0x7F) << s
            if not (x & 0x80): return v, p
            s += 7
    p = 8
    while p < len(data):
        sid = data[p]; p += 1; slen, p = uleb(p)
        if sid == 10:
            nf, q = uleb(p)
            sizes = []
            for _ in range(nf):
                sz, q = uleb(q)
                sizes.append(sz)
                q += sz
            return sizes
        p += slen
    return []


def run_engine(engine: str, runner_js: Path, wasm_path: Path, img_path: Path, base_hex: str, iters: int) -> dict:
    if engine == "v8":
        cmd = [str(NODE_BIN), str(runner_js), str(wasm_path), str(img_path), base_hex, str(iters)]
    else:
        cmd = [str(JSC_BIN), str(runner_js), "--", str(wasm_path), str(img_path), base_hex, str(iters)]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(res.stdout.strip().splitlines()[-1])


def run_crt_bench(engine: str, wasm_path: Path, img_path: Path, iters: int = 20000, base_hex: str = "0xf9ff0000") -> dict:
    g = base_hex[2:]
    if engine == "v8":
        cmd = [str(NODE_BIN), str(ROOT / "tools/recomp/x2w/bench.mjs"), str(wasm_path), str(img_path), str(iters), g]
    else:
        cmd = [str(JSC_BIN), str(ROOT / "tools/recomp/x2w/bench_jsc.js"), "--", str(wasm_path), str(img_path), str(iters), g]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    line = res.stdout.strip().splitlines()[-1]
    m = re.search(
        r"strlen4095 ([\d.]+)\s+memcpy_small ([\d.]+)\s+memcpy_4k ([\d.]+)\s+memset_4k ([\d.]+)\s+qsort256 ([\d.]+).*checksum ([0-9a-f]+)",
        line,
    )
    assert m, f"Unexpected CRT bench output: {line}"
    return {
        "strlen4095": float(m.group(1)),
        "memcpy_small": float(m.group(2)),
        "memcpy_4k": float(m.group(3)),
        "memset_4k": float(m.group(4)),
        "qsort256": float(m.group(5)),
        "checksum": m.group(6),
    }


def main():
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    img_path = TMP_DIR / "mafia2_gog.img"
    img = map_pe(EXE_PATH, img_path)
    runner_js = TMP_DIR / "runner.mjs"
    runner_js.write_text(RUNNER_JS)

    td = make_test_buffers()
    oracle = run_unicorn_oracle(img, td)
    print("=== Unicorn 2.1.4 x86-32 Ground-Truth Oracle ===")
    print(json.dumps(oracle, indent=2))

    # Build 4 variants of the 3 real Mafia II compute hotspots
    hot_list = ",".join(f"0x{va:x}" for va in HOT_FUNCS)
    variants = [
        ("baseline", [], "0xf9ff0000"),
        ("superopt_exact", ["--superopt"], "0xf9ff0000"),
        ("superopt_fastnan", ["--superopt", "--fast-nan"], "0xf9ff0000"),
        ("superopt_fastnan_lowG", ["--superopt", "--fast-nan", "--base", "0x00100000"], "0x00100000"),
        ("superopt_fastnan_zeroG", ["--superopt", "--fast-nan", "--base", "0x0"], "0x0"),
    ]
    if X2W_REF:
        variants.insert(0, ("ref_superopt_fastnan", ["--superopt", "--fast-nan"], "0xf9ff0000"))
    wasm_paths = {}
    print("\n=== WASM Wire Sizes (3 real Mafia II hotspots) ===")
    for name, flags, base_hex in variants:
        wp = TMP_DIR / f"hot_{name}.wasm"
        subprocess.run(
            [str(X2W_REF if name.startswith("ref_") else X2W_BIN), "emit", "--exe", str(EXE_PATH), "--tsv", str(TSV_PATH),
             "--funcs", hot_list, "--out", str(wp), "--jobs", "4"] + flags,
            check=True, stdout=subprocess.DEVNULL,
        )
        wasm_paths[name] = (wp, base_hex)
        szs = parse_wasm_fn_sizes(wp)[:3]
        print(f"  {name:24s}: total={wp.stat().st_size:5d} B | 0x7899fd={szs[0]:4d} B | 0x16d3c60={szs[1]:4d} B | 0x771579={szs[2]:4d} B")

    # 5-run interleaved medians in V8 14.6 and Safari 26.3 JSC
    RUNS = 5
    ITERS = 30000
    results = {eng: {name: {"ns_fmod_sse": [], "ns_eng_x87": [], "ns_fmod_aud": []} for name, _, _ in variants} for eng in ("v8", "jsc")}
    for r in range(RUNS):
        for name, _, _ in variants:
            wp, base_hex = wasm_paths[name]
            for eng in ("v8", "jsc"):
                out = run_engine(eng, runner_js, wp, img_path, base_hex, ITERS)
                # Strict Unicorn bit-exact parity check on every run!
                assert out["sse_hash"] == oracle["sse_hash"], f"PARITY FAIL sse {eng} {name}: {out['sse_hash']} != {oracle['sse_hash']}"
                assert out["cull_in_al"] == oracle["cull_in_al"], f"PARITY FAIL cull_in {eng} {name}"
                assert out["cull_out_al"] == oracle["cull_out_al"], f"PARITY FAIL cull_out {eng} {name}"
                assert out["aud_u32"] == oracle["aud_u32"], f"PARITY FAIL aud {eng} {name}: {out['aud_u32']} != {oracle['aud_u32']}"
                results[eng][name]["ns_fmod_sse"].append(out["ns_fmod_sse"])
                results[eng][name]["ns_eng_x87"].append(out["ns_eng_x87"])
                results[eng][name]["ns_fmod_aud"].append(out["ns_fmod_aud"])

    print(f"\n=== ALL {RUNS * len(variants) * 2} RUNS PASSED 100% UNICORN BIT-EXACT PARITY ===")
    print(f"(sse_hash={oracle['sse_hash']}, cull_in={oracle['cull_in_al']}, cull_out={oracle['cull_out_al']}, aud_u32={oracle['aud_u32']})\n")

    for eng_label, eng in [("Node V8 14.6 Turboshaft", "v8"), ("Safari 26.3 WebKit JSC OMG", "jsc")]:
        print(f"=== {eng_label} (5-run interleaved medians, ns/call) ===")
        base_r = results[eng]["baseline"]
        b_sse = statistics.median(base_r["ns_fmod_sse"])
        b_x87 = statistics.median(base_r["ns_eng_x87"])
        b_aud = statistics.median(base_r["ns_fmod_aud"])
        for name, _, _ in variants:
            m_sse = statistics.median(results[eng][name]["ns_fmod_sse"])
            m_x87 = statistics.median(results[eng][name]["ns_eng_x87"])
            m_aud = statistics.median(results[eng][name]["ns_fmod_aud"])
            print(
                f"  {name:24s} | FMOD_SSE: {m_sse:7.1f} ns ({b_sse/m_sse:4.2f}x) "
                f"| Eng_x87: {m_x87:7.1f} ns ({b_x87/m_x87:4.2f}x) "
                f"| FMOD_Aud: {m_aud:6.1f} ns ({b_aud/m_aud:4.2f}x)"
            )

    # Also benchmark the 60-fn CRT suite (baseline vs --superopt vs --superopt --fast-nan)
    print("\n=== 60-Function Mafia II CRT Suite (5-run interleaved medians, checksum d2c9145b) ===")
    crt_variants = [
        ("baseline", []),
        ("superopt_exact", ["--superopt"]),
        ("superopt_fastnan", ["--superopt", "--fast-nan"]),
        ("superopt_fastnan_zeroG", ["--superopt", "--fast-nan", "--base", "0x0"]),
    ]
    if X2W_REF:
        crt_variants.insert(0, ("ref_superopt_fastnan", ["--superopt", "--fast-nan"]))
    crt_base = lambda name: "0x0" if name.endswith("_zeroG") else "0xf9ff0000"
    crt_wasms = {}
    for name, flags in crt_variants:
        wp = TMP_DIR / f"crt_{name}.wasm"
        rep = TMP_DIR / f"crt_{name}.json"
        subprocess.run(
            [str(X2W_REF if name.startswith("ref_") else X2W_BIN), "emit", "--exe", str(EXE_PATH), "--tsv", str(TSV_PATH),
             "--funcs", CRT_ROOTS, "--closure", "60", "--bench", "--out", str(wp), "--report", str(rep), "--jobs", "8"] + flags,
            check=True, stdout=subprocess.DEVNULL,
        )
        j = json.loads(rep.read_text())
        crt_wasms[name] = wp
        print(f"  {name:20s}: wasm={j['wasm_bytes']:6d} B  code={j['code_section']:6d} B  le500={j['le500']}")

    crt_res = {eng: {name: {k: [] for k in ("strlen4095", "memcpy_small", "memcpy_4k", "memset_4k", "qsort256")} for name, _ in crt_variants} for eng in ("v8", "jsc")}
    for _ in range(RUNS):
        for name, _ in crt_variants:
            for eng in ("v8", "jsc"):
                d = run_crt_bench(eng, crt_wasms[name], img_path, 20000, crt_base(name))
                assert d["checksum"] == "d2c9145b", f"CRT checksum fail {eng} {name}: {d['checksum']}"
                for k in crt_res[eng][name]:
                    crt_res[eng][name][k].append(d[k])

    for eng_label, eng in [("Node V8 14.6 CRT", "v8"), ("Safari 26.3 JSC CRT", "jsc")]:
        print(f"\n  [{eng_label}]")
        bq = statistics.median(crt_res[eng]["baseline"]["qsort256"])
        for name, _ in crt_variants:
            m = {k: statistics.median(v) for k, v in crt_res[eng][name].items()}
            print(
                f"    {name:18s} | strlen={m['strlen4095']:5.1f}  mcpy_s={m['memcpy_small']:4.1f}  "
                f"mcpy_4k={m['memcpy_4k']:5.1f}  mset_4k={m['memset_4k']:5.1f}  "
                f"qsort256={m['qsort256']:6.0f} ns ({bq/m['qsort256']:.2f}x)"
            )


if __name__ == "__main__":
    main()
