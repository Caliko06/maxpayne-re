// ?gpu=soft: the packets of host/gpu.h drawn by the CPU into a 2D canvas, for browsers with neither WebGPU nor WebGL 2.
// Same consumer contract as web/gpu.js startGpu() (box, done, shown, reads); docs/debug.md has the switches.
//
// How it draws. Each pipeline state becomes a small WebAssembly SIMD module, generated here at first use from the shader
// model 1 tokens that GPU_SHADER already carries (no WGSL is read):
//   vs kernel      4 vertices at a time -> vertex records in this renderer's own memory
//   core.assemble  indices -> culled, oriented, screen-clipped triangle records (near/far/guard-band clipping: clipTri below)
//   raster kernel  spans of 4 pixels: depth, perspective, nearest mip + bilinear, the ps, fog, alpha test, blend
// Vertices run when the packet is read; pixels wait in a draw list until flush(), which walks row bands on helper workers
// (this same file) and on this thread. Rasterization rules match host/gpu.c (pixel centers on integers, 1/16 pixel, top-left).
//
// Colours are "U15": 16-bit lanes, 0..32767 = 0..1, two pixels per v128 in B G R A order. The stage results of the fixed
// function are clamped to [0, 1], so a saturating add is exactly its clamp. Values that can leave [0, 1] use "S12" (4096 = 1).
'use strict';
(() => {
// ---- a wasm assembler: expressions are byte arrays, statements go through Fn --------------------------------------------
const uleb = n => { const o = []; n >>>= 0; do { let b = n & 127; n >>>= 7; if (n) b |= 128; o.push(b); } while (n); return o; };
const sleb = n => { const o = []; n |= 0; for (;;) { const b = n & 127; n >>= 7; if ((n === 0 && !(b & 64)) || (n === -1 && (b & 64))) { o.push(b); return o; } o.push(b | 128); } };
const cat = a => { const o = []; for (const x of a) for (let i = 0; i < x.length; i++) o.push(x[i]); return o; };
const I32 = 0x7f, F32 = 0x7d, F64 = 0x7c, V = 0x7b;
const fbytes = new Uint8Array(8), fview = new DataView(fbytes.buffer);
const ic = n => [0x41, ...sleb(n)];
const fc = x => { fview.setFloat32(0, x, true); return [0x43, ...fbytes.slice(0, 4)]; };
const dc = x => { fview.setFloat64(0, x, true); return [0x44, ...fbytes]; };
const get = l => [0x20, ...uleb(l)];
const op = code => (...a) => [...cat(a), code];
const sop = code => (...a) => [...cat(a), 0xfd, ...uleb(code)];
const mem = (code, al) => (p, off = 0) => [...p, code, al, ...uleb(off)];
const smem = (code, al) => (p, off = 0) => [...p, 0xfd, ...uleb(code), al, ...uleb(off)];
const lane = code => (a, k) => [...a, 0xfd, ...uleb(code), k];
const i32 = { add: op(0x6a), sub: op(0x6b), mul: op(0x6c), and: op(0x71), or: op(0x72), shl: op(0x74), shr: op(0x75), shru: op(0x76),
  eqz: op(0x45), eq: op(0x46), ne: op(0x47), lt: op(0x48), gt: op(0x4a), le: op(0x4c), ge: op(0x4e), ltu: op(0x49), geu: op(0x4f), load: mem(0x28, 2), load16: mem(0x2f, 1),
  sel: op(0x1b), fromF64: a => [...a, 0xfc, 2], ofF32bits: op(0xbc) };
const f32 = { add: op(0x92), sub: op(0x93), mul: op(0x94), div: op(0x95), load: mem(0x2a, 2), ofI: op(0xb2), ofD: op(0xb6) };
const f64 = { add: op(0xa0), sub: op(0xa1), mul: op(0xa2), div: op(0xa3), min: op(0xa4), max: op(0xa5), ceil: op(0x9b), ofF: op(0xbb), ofI: op(0xb7),
  lt: op(0x63), gt: op(0x64), eq: op(0x61), ge: op(0x66) };
const vconst = b => [0xfd, 12, ...b];
const vi16 = a => { const b = new Uint8Array(16), d = new DataView(b.buffer); for (let k = 0; k < 8; k++) d.setInt16(2 * k, a[k % a.length], true); return vconst(b); };
const vi32 = a => { const b = new Uint8Array(16), d = new DataView(b.buffer); for (let k = 0; k < 4; k++) d.setInt32(4 * k, a[k % a.length], true); return vconst(b); };
const vf32 = a => { const b = new Uint8Array(16), d = new DataView(b.buffer); for (let k = 0; k < 4; k++) d.setFloat32(4 * k, a[k % a.length], true); return vconst(b); };
const v = { load: smem(0, 4), splat32: smem(9, 2), load8x8u: smem(2, 3), zero32: smem(92, 2), and: sop(78), andnot: sop(79), or: sop(80), xor: sop(81), not: sop(77),
  sel: sop(82), any: sop(83), shuf: (a, b, m) => [...a, ...b, 0xfd, 13, ...m] };
const lane32 = (p, off, val, k) => [...p, ...val, 0xfd, 86, 2, ...uleb(off), k];                    // v128.load32_lane
const w4 = m => m.flatMap(k => [4 * k, 4 * k + 1, 4 * k + 2, 4 * k + 3]);                           // 32-bit lane picks -> bytes
const h8 = m => m.flatMap(k => [2 * k, 2 * k + 1]);                                                 // 16-bit lane picks -> bytes
const s16 = { splat: sop(16), add: sop(0x8e), adds: sop(0x8f), sub: sop(0x91), subs: sop(0x92), mulr: sop(0x82), mul: sop(0x95), min: sop(0x96), max: sop(0x98),
  shl: sop(0x8b), shr: sop(0x8c), shru: sop(0x8d), gt: sop(49), ge: sop(53), narrow: sop(0x85), pack8: sop(102), lo8: sop(0x89), hi8: sop(0x8a) };
const s32 = { splat: sop(17), add: sop(0xae), sub: sop(0xb1), and: v.and, shl: sop(0xab), shr: sop(0xac), shru: sop(0xad), dot: sop(0xba), eq: sop(55), ne: sop(56),
  lt: sop(57), gt: sop(59), le: sop(61), ge: sop(63), allTrue: sop(163), x: lane(27) };
const vf = { splat: sop(19), add: sop(0xe4), sub: sop(0xe5), mul: sop(0xe6), div: sop(0xe7), pmin: sop(0xea), pmax: sop(0xeb), min: sop(0xe8), max: sop(0xe9), floor: sop(0x68), near: sop(0x6a),
  abs: sop(0xe0), neg: sop(0xe1), sqrt: sop(0xe3), eq: sop(65), ne: sop(66), lt: sop(67), gt: sop(68), le: sop(69), ge: sop(70), x: lane(31), put: (a, k, f) => [...a, ...f, 0xfd, 32, k],
  toI: sop(0xf8), ofI: sop(0xfa) };
class Fn {
  constructor(params, result) { this.params = params; this.result = result || []; this.locals = []; this.code = []; this.depth = 0; }
  local(t) { this.locals.push(t); return this.params.length + this.locals.length - 1; }
  push(...a) { for (const e of a) for (let i = 0; i < e.length; i++) this.code.push(e[i]); }
  set(l, e) { this.push(e, [0x21, ...uleb(l)]); }
  let(t, e) { const l = this.local(t); this.set(l, e); return l; }
  v(e) { return this.let(V, e); }
  store32(p, e, off = 0) { this.push(p, e, [0x36, 2, ...uleb(off)]); }
  vstore(p, e, off = 0) { this.push(p, e, [0xfd, 11, 4, ...uleb(off)]); }
  scope(opc, f) { this.push([opc, 0x40]); const l = ++this.depth; f(l); this.depth--; this.push([0x0b]); }
  block(f) { this.scope(0x02, f); }
  loop(f) { this.scope(0x03, f); }
  br(l) { this.push([0x0c, ...uleb(this.depth - l)]); }
  brif(l, c) { this.push(c, [0x0d, ...uleb(this.depth - l)]); }
  if(c, a, b) { this.push(c, [0x04, 0x40]); this.depth++; a(); if (b) { this.push([0x05]); b(); } this.depth--; this.push([0x0b]); }
  body() {
    const l = this.locals.flatMap(t => [1, t]), b = [...uleb(this.locals.length), ...l, ...this.code, 0x0b];
    return [...uleb(b.length), ...b];
  }
}
// imports: [name, params, results]; fns: {export name: Fn}. Function indices: imports first, then fns in order.
function moduleBytes(imports, fns, shared) {
  const names = Object.keys(fns), sec = (id, items) => { const b = [...uleb(items.length), ...cat(items)]; return [id, ...uleb(b.length), ...b]; };
  const str = s => [...uleb(s.length), ...[...s].map(c => c.charCodeAt(0))], ty = (p, r) => [0x60, ...uleb(p.length), ...p, ...uleb(r.length), ...r];
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, [...imports.map(i => ty(i[1], i[2])), ...names.map(n => ty(fns[n].params, fns[n].result))]),
    ...sec(2, [[...str('e'), ...str('m'), 2, ...(shared ? [3, 1, ...uleb(65536)] : [0, 1])], ...imports.map((i, k) => [...str('e'), ...str(i[0]), 0, ...uleb(k)])]),
    ...sec(3, names.map((n, k) => uleb(imports.length + k))),
    ...sec(7, names.map((n, k) => [...str(n), 0, ...uleb(imports.length + k)])),
    ...sec(10, names.map(n => fns[n].body()))]);
  return globalThis.MPScalarWasm ? globalThis.MPScalarWasm(bytes) : bytes;
}
const callf = (k, ...a) => [...cat(a), 0x10, ...uleb(k)];

// ---- shader model 1 tokens (host/sm1.c sm1_decode; host/sm1.h numbers) ------------------------------------------------------
const OP = { NOP: 0, MOV: 1, ADD: 2, SUB: 3, MAD: 4, MUL: 5, RCP: 6, RSQ: 7, DP3: 8, DP4: 9, MIN: 10, MAX: 11, SLT: 12, SGE: 13, EXP: 14, LOG: 15, LIT: 16, DST: 17, LRP: 18, FRC: 19,
  M4x4: 20, M4x3: 21, M3x4: 22, M3x3: 23, M3x2: 24, DCL: 31, TEXCOORD: 64, TEXKILL: 65, TEX: 66, EXPP: 78, LOGP: 79, CND: 80, DEF: 81, CMP: 88 };
const NSRC = { 1: 1, 2: 2, 3: 2, 4: 3, 5: 2, 6: 1, 7: 1, 8: 2, 9: 2, 10: 2, 11: 2, 12: 2, 13: 2, 14: 1, 15: 1, 16: 1, 17: 2, 18: 3, 19: 1, 20: 2, 21: 2, 22: 2, 23: 2, 24: 2, 64: 0, 65: 0, 66: 0, 78: 1, 79: 1, 80: 3, 88: 3 };
const OPNAME = Object.fromEntries(Object.entries(OP).map(([k, n]) => [n, k.toLowerCase()]));
const f32of = u => { fview.setUint32(0, u, true); return fview.getFloat32(0, true); };
const regType = t => (t >>> 28 & 7) | (t >>> 8 & 0x18);
function decode(tok) {
  const ps = tok[0] >>> 16 === 0xffff, ins = [], defs = new Map(), inputs = [];
  for (let i = 1; i < tok.length;) {
    const t = tok[i++], o = t & 0xffff;
    if (o === 0xffff) break;
    if (o === 0xfffe) { i += t >>> 16 & 0x7fff; continue; }
    const dst = d => ({ type: regType(d), num: d & 0x7ff, mask: d >>> 16 & 15, sat: d >>> 20 & 1, shift: d >>> 24 & 15 });
    if (o === OP.NOP) continue;
    if (o === OP.DCL) { const u = tok[i++], d = dst(tok[i++]); if (d.type === 1) inputs[d.num] = [u & 0x1f, u >>> 16 & 15]; continue; }
    if (o === OP.DEF) { const d = dst(tok[i++]); defs.set(d.num, [0, 1, 2, 3].map(k => f32of(tok[i + k]))); i += 4; continue; }
    if (!(o in NSRC)) throw new Error('soft: opcode ' + o);
    const d = dst(tok[i++]), s = [];
    for (let k = 0; k < NSRC[o]; k++) { const x = tok[i++]; s.push({ type: regType(x), num: x & 0x7ff, mod: x >>> 24 & 15, rel: x >>> 13 & 1, sw: [0, 1, 2, 3].map(j => x >>> 16 + 2 * j & 3) }); }
    ins.push({ op: o, co: t >>> 30 & 1, ctl: t >>> 16 & 255, d, s });
  }
  return { ps, ins, defs, inputs };
}
function disasm(sh) {
  const reg = r => (sh.ps ? { 0: 'r', 1: 'v', 2: 'c', 3: 't' } : { 0: 'r', 1: 'v', 2: 'c', 3: 'a', 4: 'oR', 5: 'oD', 6: 'oT' })[r.type] + r.num;
  const M = ['', '-', '_bias', '-_bias', '_bx2', '-_bx2', '1-', '_x2'];
  return [...[...sh.defs].map(([k, d]) => `def c${k} ${d}`), ...sh.ins.map(x => `${x.co ? '+' : ''}${OPNAME[x.op]}${x.d.sat ? '_sat' : ''}${x.d.shift ? '_s' + x.d.shift : ''} ${reg(x.d)}.${[0, 1, 2, 3].filter(k => x.d.mask >> k & 1).map(k => 'xyzw'[k]).join('')}`
    + x.s.map(s => `, ${M[s.mod] ?? '?' + s.mod}${reg(s)}${s.rel ? '[a0]' : ''}.${s.sw.map(k => 'xyzw'[k]).join('')}`).join(''))];
}

// ---- what a vertex hands to the pixels: colours are one v128 each (B G R A x 32767), the rest are scalars packed by four ----
function varyings(ps, fog) {
  const cols = [], sc = [];
  for (const x of ps.ins) {
    if (x.op === OP.TEX) { sc.push([x.d.num, 0], [x.d.num, 1]); if (x.ctl & 1) sc.push([x.d.num, 3]); }
    if (x.op === OP.TEXCOORD || x.op === OP.TEXKILL) for (let k = 0; k < 3; k++) sc.push([x.d.num, k]);
    for (const s of x.s) if (s.type === 1 && !cols.includes(s.num)) cols.push(s.num);
  }
  const seen = new Set(), scalars = sc.filter(([t, k]) => !seen.has(4 * t + k) && seen.add(4 * t + k));
  if (fog) scalars.push(['fog', 0]);
  return { cols, scalars, n: cols.length + Math.ceil(scalars.length / 4), key: cols.join('') + '/' + scalars.map(s => s.join('')).join(',') };
}

// ---- vertex kernel: vs(src, stride, n, uniforms, out records, outcodes, viewport) ------------------------------------------
// Record: clip position, then (X, Y, z, 1/w) with X, Y in 1/16 pixel, then the varyings. GUARD: x and y stay below 2^19 (1/16 px).
const GUARD = 8, OC_CLIP = 0x3c3;                     // outcode bits: 0 near, 1 far, 2..5 view sides, 6..9 guard band
function genVs(sh, decl, vary) {
  const f = new Fn([I32, I32, I32, I32, I32, I32, I32]), [SRC, STRIDE, N, UNI, OUT, OC, VP] = [0, 1, 2, 3, 4, 5, 6];
  const zero = vf32([0]), one = vf32([1]), rec = 32 + 16 * vary.n;
  const p = [0, 1, 2, 3].map(() => f.local(I32));
  // Constants become locals, loaded once per call.
  const consts = new Map(), cst = (n, k) => {
    if (sh.defs.has(n)) return vf32([sh.defs.get(n)[k]]);
    const key = 4 * n + k; if (!consts.has(key)) consts.set(key, f.local(V)); return get(consts.get(key));
  };
  // Dead code: walk back from the outputs the pixels read.
  const need = new Map(), nk = (t, n) => t * 1000 + n, want = (t, n, m) => need.set(nk(t, n), (need.get(nk(t, n)) || 0) | m);
  want(4, 0, 15); for (const c of vary.cols) want(5, c, 15);
  for (const [t, k] of vary.scalars) t === 'fog' ? want(4, 1, 1) : want(6, t, 1 << k);
  const live = [];
  for (let i = sh.ins.length - 1; i >= 0; i--) {
    const x = sh.ins[i], id = nk(x.d.type, x.d.num);
    const isA0 = x.d.type === 3, m = isA0 ? 1 : (need.get(id) || 0) & (x.d.type === 4 && x.d.num ? 1 : x.d.mask);
    if (!m) continue;
    live.unshift([x, m]);
    if (!isA0) need.set(id, need.get(id) & ~m);
    const mat = x.op >= OP.M4x4 && x.op <= OP.M3x2, scalar = [OP.RCP, OP.RSQ, OP.EXP, OP.LOG, OP.EXPP, OP.LOGP].includes(x.op);
    x.s.forEach((s, j) => {
      if (s.type !== 0 && s.type !== 1) return;
      const use = scalar ? 8 : x.op === OP.DP3 ? 7 : x.op === OP.DP4 ? 15 : x.op === OP.LIT ? 11 : x.op === OP.DST ? 15 : mat ? (x.op === OP.M4x4 || x.op === OP.M4x3 ? 15 : 7) : isA0 ? 1 : m;
      let r = 0; for (let k = 0; k < 4; k++) if (use >> k & 1) r |= 1 << s.sw[k];
      want(s.type, s.num, r);
    });
  }
  const regs = new Map(), reg = (t, n, k) => { const key = `${t},${n},${k}`; if (!regs.has(key)) regs.set(key, f.local(V)); return regs.get(key); };
  const a0 = f.local(V);
  const uses = new Set(live.flatMap(([x]) => x.s.filter(s => s.type === 1).map(s => s.num)));
  const outer = f.code; f.code = [];                  // the loop body first: it decides which constants to load
  for (const n of uses) {
    const inp = sh.inputs[n], e = inp && decl.find(e => e.stream === 0 && e.usage === inp[0] && e.index === inp[1]);
    if (!e) throw new Error(`soft: vs input v${n} not in the declaration`);
    const nc = e.type < 4 ? e.type + 1 : 0;
    for (let k = 0; k < 4; k++) {
      if (!((need.get(nk(1, n)) || 0) >> k & 1)) continue;
      const l = reg(1, n, k);
      if (e.type < 4) {
        if (k >= nc) { f.set(l, k === 3 ? one : zero); continue; }
        let x = v.zero32(get(p[0]), e.offset + 4 * k);
        for (let j = 1; j < 4; j++) x = lane32(get(p[j]), e.offset + 4 * k, x, j);
        f.set(l, x);
      } else if (e.type === 4 || e.type === 8 || e.type === 5) {
        const cb = 'cb' + n; if (!regs.has(cb)) { regs.set(cb, f.local(V)); let x = v.zero32(get(p[0]), e.offset); for (let j = 1; j < 4; j++) x = lane32(get(p[j]), e.offset, x, j); f.set(regs.get(cb), x); }
        const sh8 = e.type === 4 ? [16, 8, 0, 24][k] : 8 * k;
        f.set(l, vf.mul(vf.ofI(v.and(s32.shru(get(regs.get(cb)), ic(sh8)), vi32([255]))), vf32([e.type === 5 ? 1 : 1 / 255])));
      } else throw new Error('soft: vertex element type ' + e.type);
    }
  }
  const src = (s, k0, row = 0) => {
    const k = s.sw[k0], n = s.num + row;
    let e;
    if (s.type === 0 || s.type === 1) e = get(reg(s.type, n, k));
    else if (s.type === 2 && s.rel) {
      e = zero;
      for (let j = 0; j < 4; j++) e = lane32(i32.add(get(UNI), i32.shl(s32.x(vf.toI(vf.min(vf.max(vf.add(get(a0), vf32([n])), zero), vf32([83]))), j), ic(4))), 4 * k, e, j);
    } else if (s.type === 2) e = cst(n, k);
    else e = get(a0);
    switch (s.mod) {
    case 0: return e;
    case 1: return vf.neg(e);
    case 11: return vf.abs(e);
    case 12: return vf.neg(vf.abs(e));
    case 6: return vf.sub(one, e);
    default: throw new Error('soft: vs source modifier ' + s.mod);
    }
  };
  const each = (x, imp) => { const s = f.v(x); let o = get(s); for (let j = 0; j < 4; j++) o = vf.put(o, j, f32.ofD(callf(imp, f64.ofF(vf.x(get(s), j))))); return o; };
  for (const [x, m] of live) {
    const s = x.s, comp = e => { const t = f.v(e); return () => get(t); }, big = -3.4028234e38;
    const dot = (n, row = 0) => { let e = vf.mul(src(s[0], 0), src(s[1], 0, row)); for (let k = 1; k < n; k++) e = vf.add(e, vf.mul(src(s[0], k), src(s[1], k, row))); return e; };
    let r;
    switch (x.op) {
    case OP.MOV: r = k => src(s[0], k); break;
    case OP.ADD: r = k => vf.add(src(s[0], k), src(s[1], k)); break;
    case OP.SUB: r = k => vf.sub(src(s[0], k), src(s[1], k)); break;
    case OP.MUL: r = k => vf.mul(src(s[0], k), src(s[1], k)); break;
    case OP.MAD: r = k => vf.add(vf.mul(src(s[0], k), src(s[1], k)), src(s[2], k)); break;
    case OP.MIN: r = k => vf.min(src(s[0], k), src(s[1], k)); break;
    case OP.MAX: r = k => vf.max(src(s[0], k), src(s[1], k)); break;
    case OP.SLT: r = k => v.and(vf.lt(src(s[0], k), src(s[1], k)), one); break;
    case OP.SGE: r = k => v.and(vf.ge(src(s[0], k), src(s[1], k)), one); break;
    case OP.FRC: r = k => vf.sub(src(s[0], k), vf.floor(src(s[0], k))); break;
    case OP.LRP: r = k => vf.add(src(s[2], k), vf.mul(src(s[0], k), vf.sub(src(s[1], k), src(s[2], k)))); break;
    case OP.DP3: r = comp(dot(3)); break;
    case OP.DP4: r = comp(dot(4)); break;
    case OP.RCP: r = comp(vf.div(one, src(s[0], 3))); break;
    case OP.RSQ: r = comp(vf.div(one, vf.sqrt(vf.abs(src(s[0], 3))))); break;
    case OP.EXP: r = comp(each(src(s[0], 3), 1)); break;
    case OP.LOG: { const a = f.v(vf.abs(src(s[0], 3))); r = comp(v.sel(each(get(a), 2), vf32([big]), vf.ne(get(a), zero))); break; }
    case OP.EXPP: { const w = f.v(src(s[0], 3)), fl = f.v(vf.floor(get(w))); r = k => k === 0 ? each(get(fl), 1) : k === 1 ? vf.sub(get(w), get(fl)) : k === 2 ? each(get(w), 1) : one; break; }
    case OP.DST: r = k => k === 0 ? one : k === 1 ? vf.mul(src(s[0], 1), src(s[1], 1)) : k === 2 ? src(s[0], 2) : src(s[1], 3); break;
    case OP.LIT: {
      const nl = f.v(src(s[0], 0)), nh = f.v(src(s[0], 1)), pw = f.v(vf.min(vf.max(src(s[0], 3), vf32([-127.9961])), vf32([127.9961])));
      r = k => {
        if (k === 0 || k === 3) return one;
        if (k === 1) return vf.max(get(nl), zero);
        let o = zero;                                   // (N.H)^power by exp2(power * log2(N.H)), only where both are positive
        for (let j = 0; j < 4; j++) o = vf.put(o, j, f32.ofD(callf(0, f64.ofF(vf.x(get(nh), j)), f64.ofF(vf.x(get(pw), j)))));
        return v.and(o, v.and(vf.gt(get(nl), zero), vf.gt(get(nh), zero)));
      };
      break;
    }
    default: {
      if (x.op < OP.M4x4 || x.op > OP.M3x2) throw new Error('soft: vs op ' + OPNAME[x.op]);
      const n = x.op === OP.M4x4 || x.op === OP.M4x3 ? 4 : 3, rows = x.op === OP.M4x4 || x.op === OP.M3x4 ? 4 : x.op === OP.M3x2 ? 2 : 3;
      r = k => k < rows ? dot(n, k) : zero;
    }
    }
    if (x.d.type === 3) { f.set(a0, vf.floor(vf.add(r(0), vf32([0.5])))); continue; }
    const t = []; for (let k = 0; k < 4; k++) if (m >> k & 1) t[k] = f.v(r(k));
    for (let k = 0; k < 4; k++) if (m >> k & 1) f.set(reg(x.d.type, x.d.num, k), get(t[k]));
  }
  const o = k => get(reg(4, 0, k)), clamp01 = e => vf.min(vf.max(e, zero), one);
  // Outcodes: each test sets its bit.
  let oc = v.and(v.or(vf.lt(o(2), zero), v.not(vf.gt(o(3), zero))), vi32([1]));
  const w = o(3), nw = f.v(vf.neg(w)), gw = f.v(vf.mul(w, vf32([GUARD]))), ngw = f.v(vf.neg(get(gw)));
  [vf.gt(o(2), w), vf.lt(o(0), get(nw)), vf.gt(o(0), w), vf.lt(o(1), get(nw)), vf.gt(o(1), w), vf.lt(o(0), get(ngw)), vf.gt(o(0), get(gw)), vf.lt(o(1), get(ngw)), vf.gt(o(1), get(gw))]
    .forEach((c, k) => { oc = v.or(oc, v.and(c, vi32([2 << k]))); });
  f.vstore(get(OC), oc);
  const vpk = [0, 1, 2, 3, 4, 5].map(() => f.local(V)), iw = f.v(vf.div(one, w));
  const S = [vf.near(vf.add(vf.mul(vf.mul(o(0), get(iw)), get(vpk[0])), get(vpk[1]))), vf.near(vf.add(vf.mul(vf.mul(o(1), get(iw)), get(vpk[2])), get(vpk[3]))),
    vf.add(vf.mul(vf.mul(o(2), get(iw)), get(vpk[4])), get(vpk[5])), get(iw)].map(e => f.v(e));
  const put4 = (at, a) => {                             // four SoA vectors -> one v128 in each of the four records
    const l = a.map(e => f.v(e)), t0 = f.v(v.shuf(get(l[0]), get(l[1]), w4([0, 4, 1, 5]))), t1 = f.v(v.shuf(get(l[0]), get(l[1]), w4([2, 6, 3, 7])));
    const t2 = f.v(v.shuf(get(l[2]), get(l[3]), w4([0, 4, 1, 5]))), t3 = f.v(v.shuf(get(l[2]), get(l[3]), w4([2, 6, 3, 7])));
    [[t0, t2, 0], [t0, t2, 1], [t1, t3, 0], [t1, t3, 1]].forEach(([x, y, h], j) => f.vstore(get(OUT), v.shuf(get(x), get(y), w4(h ? [2, 3, 6, 7] : [0, 1, 4, 5])), j * rec + at));
  };
  put4(0, [0, 1, 2, 3].map(o)); put4(16, S.map(get));
  let at = 32; const U = vf32([32767]);
  for (const c of vary.cols) { put4(at, [2, 1, 0, 3].map(k => vf.mul(clamp01(get(reg(5, c, k))), U))); at += 16; }
  for (let i = 0; i < vary.scalars.length; i += 4) {
    put4(at, [0, 1, 2, 3].map(j => { const s = vary.scalars[i + j]; return !s ? zero : s[0] === 'fog' ? vf.mul(clamp01(get(reg(4, 1, 0))), U) : get(reg(6, s[0], s[1])); }));
    at += 16;
  }
  const body = f.code; f.code = outer;
  for (const [key, l] of consts) f.set(l, v.splat32(get(UNI), 4 * key));
  vpk.forEach((l, k) => f.set(l, v.splat32(get(VP), 4 * k)));
  f.set(p[0], get(SRC));
  f.loop(L => {
    for (let j = 1; j < 4; j++) f.set(p[j], i32.add(get(p[j - 1]), get(STRIDE)));
    // Registers start each vertex at zero (host/sm1.c); only the ones read before a full write matter, and a wasm local is cheap.
    for (const [key, l] of regs) if (/^[456],/.test(key)) f.set(l, zero);
    f.push(body);
    f.set(p[0], i32.add(get(p[3]), get(STRIDE)));
    f.set(OUT, i32.add(get(OUT), ic(4 * rec))); f.set(OC, i32.add(get(OC), ic(16)));
    f.set(N, i32.sub(get(N), ic(4))); f.brif(L, i32.gt(get(N), ic(0)));
  });
  return f;
}

// ---- triangle assembly (one module, generic) -------------------------------------------------------------------------------
// emit(a, b, c, out, cull, clip) -> next out. Triangle record: three vertex record addresses, y0 | y1 << 16.
// clip: address of i32 x0, y0, x1, y1. assemble() also skips what no sample point can hit.
function genCore() {
  const e = new Fn([I32, I32, I32, I32, I32, I32], [I32]), [A, B, C, OUT, CULL, CLIP] = [0, 1, 2, 3, 4, 5];
  const xy = [A, B, C].map(p => [e.let(F64, f64.ofF(f32.load(get(p), 16))), e.let(F64, f64.ofF(f32.load(get(p), 20)))]);
  const g = (k, j) => get(xy[k][j]);
  const area = e.let(F64, f64.sub(f64.mul(f64.sub(g(1, 0), g(0, 0)), f64.sub(g(2, 1), g(0, 1))), f64.mul(f64.sub(g(1, 1), g(0, 1)), f64.sub(g(2, 0), g(0, 0)))));
  const ret = c => e.if(c, () => { e.push(get(OUT), [0x0f]); });
  ret(i32.eqz(i32.or(f64.gt(get(area), dc(0)), f64.lt(get(area), dc(0)))));
  ret(i32.or(i32.and(i32.eq(get(CULL), ic(2)), f64.gt(get(area), dc(0))), i32.and(i32.eq(get(CULL), ic(3)), f64.lt(get(area), dc(0)))));
  const lohi = (j, clip) => {
    const c = h => i32.fromF64(f64.ceil(f64.mul(h, dc(1 / 16))));
    const lo = e.let(I32, c(f64.min(f64.min(g(0, j), g(1, j)), g(2, j)))), hi = e.let(I32, c(f64.max(f64.max(g(0, j), g(1, j)), g(2, j))));
    const c0 = e.let(I32, i32.load(get(CLIP), clip)), c1 = e.let(I32, i32.load(get(CLIP), clip + 8));
    e.set(lo, i32.sel(get(lo), get(c0), i32.gt(get(lo), get(c0)))); e.set(hi, i32.sel(get(hi), get(c1), i32.lt(get(hi), get(c1))));
    ret(i32.ge(get(lo), get(hi)));
    return [lo, hi];
  };
  lohi(0, 0); const [y0, y1] = lohi(1, 4), neg = e.let(I32, f64.lt(get(area), dc(0)));
  e.store32(get(OUT), get(A)); e.store32(get(OUT), i32.sel(get(C), get(B), get(neg)), 4); e.store32(get(OUT), i32.sel(get(B), get(C), get(neg)), 8);
  e.store32(get(OUT), i32.or(get(y0), i32.shl(get(y1), ic(16))), 12);
  e.push(i32.add(get(OUT), ic(16)));

  // assemble(idx, fmt16 (2 = no indices), strip, ntri, recs, recsize, outcodes, out, cull, clip) -> next out
  const f = new Fn([I32, I32, I32, I32, I32, I32, I32, I32, I32, I32], [I32]), [IX, FMT, STRIP, NT, REC, RSZ, OCP, O, CU, CL] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const t = f.local(I32), i = [0, 1, 2].map(() => f.local(I32)), oc = [0, 1, 2].map(() => f.local(I32)), rec = k => i32.add(get(REC), i32.mul(get(i[k]), get(RSZ)));
  f.block(E => {
    f.loop(L => {
      f.brif(E, i32.ge(get(t), get(NT)));
      f.if(get(STRIP), () => {
        const odd = i32.and(get(t), ic(1));
        f.set(i[0], i32.add(get(t), odd)); f.set(i[1], i32.sub(i32.add(get(t), ic(1)), odd)); f.set(i[2], i32.add(get(t), ic(2)));
      }, () => { f.set(i[0], i32.mul(get(t), ic(3))); f.set(i[1], i32.add(get(i[0]), ic(1))); f.set(i[2], i32.add(get(i[0]), ic(2))); });
      f.if(i32.eq(get(FMT), ic(1)), () => { for (const l of i) f.set(l, i32.load16(i32.add(get(IX), i32.shl(get(l), ic(1))))); },
        () => f.if(i32.eqz(get(FMT)), () => { for (const l of i) f.set(l, i32.load(i32.add(get(IX), i32.shl(get(l), ic(2))))); }));
      f.set(t, i32.add(get(t), ic(1)));
      i.forEach((l, k) => f.set(oc[k], i32.load(i32.add(get(OCP), i32.shl(get(l), ic(2))))));
      f.brif(L, i32.and(i32.and(get(oc[0]), get(oc[1])), get(oc[2])));
      f.if(i32.and(i32.or(i32.or(get(oc[0]), get(oc[1])), get(oc[2])), ic(OC_CLIP)),
        () => f.set(O, callf(0, rec(0), rec(1), rec(2), get(O))), () => f.set(O, callf(1, rec(0), rec(1), rec(2), get(O), get(CU), get(CL))));
      f.br(L);
    });
  });
  f.push(get(O));

  // range(idx, fmt16, n, out): least and greatest index
  const r = new Fn([I32, I32, I32, I32]), lo = r.let(I32, ic(0x7fffffff)), hi = r.let(I32, ic(0)), x = r.local(I32), step = r.let(I32, i32.sel(ic(2), ic(4), get(1)));
  r.loop(L => {
    r.if(get(1), () => r.set(x, i32.load16(get(0))), () => r.set(x, i32.load(get(0))));
    r.set(lo, i32.sel(get(x), get(lo), i32.lt(get(x), get(lo)))); r.set(hi, i32.sel(get(x), get(hi), i32.gt(get(x), get(hi))));
    r.set(0, i32.add(get(0), get(step))); r.set(2, i32.sub(get(2), ic(1))); r.brif(L, get(2));
  });
  r.store32(get(3), get(lo)); r.store32(get(3), get(hi), 4);

  // show(src BGRA, dst RGBA, pixels, lut or 0): lut = 3 x 256 bytes r, g, b (the gamma ramp)
  const s = new Fn([I32, I32, I32, I32]);
  s.if(get(3), () => {
    const px = s.local(I32), at = (sh, k) => [...i32.add(get(3), i32.and(i32.shru(get(px), ic(sh)), ic(255))), 0x2d, 0, ...uleb(256 * k)];
    s.loop(L => {
      s.set(px, i32.load(get(0)));
      s.store32(get(1), i32.or(i32.or(at(16, 0), i32.shl(at(8, 1), ic(8))), i32.or(i32.shl(at(0, 2), ic(16)), ic(-16777216))));
      s.set(0, i32.add(get(0), ic(4))); s.set(1, i32.add(get(1), ic(4))); s.set(2, i32.sub(get(2), ic(1))); s.brif(L, i32.gt(get(2), ic(0)));
    });
  }, () => {
    const pxv = s.local(V), alpha = vi32([-16777216]), sw = [0, 4, 8, 12].flatMap(k => [k + 2, k + 1, k, k + 3]);
    s.loop(L => {
      s.set(pxv, v.load(get(0)));
      s.vstore(get(1), v.or(v.shuf(get(pxv), get(pxv), sw), alpha));
      s.set(0, i32.add(get(0), ic(16))); s.set(1, i32.add(get(1), ic(16))); s.set(2, i32.sub(get(2), ic(4))); s.brif(L, i32.gt(get(2), ic(0)));
    });
  });
  return { emit: e, assemble: f, range: r, show: s };
}

// ---- raster kernel: draw(descriptor, y0, y1) ----------------------------------------------------------------------------------
// Descriptor (bytes): see DESC. Level record (LV bytes): base, row bytes, row texels << 16 | 1, W*128, H*128 (f32), masks for power-of-two wrap.
const DESC = { TRI: 0, NTRI: 4, COLOR: 8, CPITCH: 12, DEPTH: 16, DPITCH: 20, X0: 24, X1: 28, KID: 32, Y0: 36, Y1: 40, AREF: 44, FOG: 48, TEX: 64, PC: 128, PCS: 256, N: 384 };
const LV = 32, ONE = 32767;
function genRaster(st) {
  const { sh, vary } = st, f = new Fn([I32, I32, I32]), [D, BY0, BY1] = [0, 1, 2];
  const d32 = o => i32.load(get(D), o), all = vi32([-1]);
  const tri = f.let(I32, d32(DESC.TRI)), end = f.let(I32, i32.add(get(tri), i32.shl(d32(DESC.NTRI), ic(4))));
  const color = f.let(I32, d32(DESC.COLOR)), cpitch = f.let(I32, d32(DESC.CPITCH)), depth = f.let(I32, d32(DESC.DEPTH)), dpitch = f.let(I32, d32(DESC.DPITCH));
  const cx0 = f.let(I32, d32(DESC.X0)), cx1 = f.let(I32, d32(DESC.X1));
  // Draw constants.
  const pcU = new Map(), pcS = new Map(), konst = (m, base, n) => { if (!m.has(n)) m.set(n, f.v(v.load(get(D), base + 16 * n))); return m.get(n); };
  for (const x of sh.ins) for (const s of x.s) if (s.type === 2 && !sh.defs.has(s.num)) st.pc01 ? konst(pcU, DESC.PC, s.num) : konst(pcS, DESC.PCS, s.num);
  const fogc = st.fog ? f.v(v.load(get(D), DESC.FOG)) : 0, aref = st.afunc ? f.v(v.splat32(get(D), DESC.AREF)) : 0;
  const stages = new Map();
  for (const x of sh.ins) if (x.op === OP.TEX) {
    const k = x.d.num, a = DESC.TEX + 16 * k, s = { ...st.tex[k], lv: f.let(I32, d32(a)), proj: x.ctl & 1 };
    const td = f.v(v.load(get(D), a));
    s.maxl = f.let(I32, d32(a + 4)); s.twh = f.v(v.shuf(get(td), get(td), w4([2, 3, 2, 3])));
    Object.assign(s, { p: f.local(I32), pitch: f.local(I32), wf: f.local(V), hf: f.local(V), wm: f.local(V), hm: f.local(V), dot: f.local(V) });
    if (s.mip) s.lastL = f.let(I32, ic(-1));
    s.load = () => {
      f.set(s.pitch, i32.load(get(s.p), 4));
      f.set(s.dot, v.splat32(get(s.p), 8)); f.set(s.wf, v.splat32(get(s.p), 12)); f.set(s.hf, v.splat32(get(s.p), 16)); f.set(s.wm, v.splat32(get(s.p), 20)); f.set(s.hm, v.splat32(get(s.p), 24));
      f.set(s.p, i32.load(get(s.p)));
    };
    if (!s.mip) { f.set(s.p, get(s.lv)); s.load(); }
    stages.set(k, s);
  }
  const nC = vary.cols.length, nA = vary.n, nS = vary.scalars.length, needW = nC > 0 || nS > 0;
  const hasTexkill = sh.ins.some(x => x.op === OP.TEXKILL);
  const needPx = st.cwrite || st.afunc || hasTexkill;
  const P = [0, 1, 2].map(() => f.local(I32)), y = f.local(I32), yEnd = f.local(I32), xl = f.local(I32), xr = f.local(I32), cp = f.local(I32), zp = f.local(I32);
  const e = [0, 1, 2, 3].map(() => [f.local(F64), f.local(F64)]);       // left, left, right, right: x = base + y * slope
  const sIdx = n => vary.scalars.findIndex(s => s[0] === n[0] && s[1] === n[1]);
  // Per-triangle planes. Index 0 is (X, Y, z, 1/w), 1.. the varyings times 1/w.
  const pl = [...Array(1 + nA)].map(() => ({ o: f.local(V), dx: f.local(V), dy: f.local(V) }));
  const S = [0, 1, 2].map(() => f.local(V)), dxS = [...Array(nS)].map(() => f.local(V)), dxS4 = [...Array(nS)].map(() => f.local(V));
  const cdDx2 = [...Array(nC)].map(() => f.local(V)), cdDx3 = [...Array(nC)].map(() => f.local(V)), cdDx4 = [...Array(nC)].map(() => f.local(V));
  const dz = f.local(V), dz4 = f.local(V), dw = f.local(V), dw4 = f.local(V), z = f.local(V), iw = f.local(V), w = f.local(V), sc = [...Array(nS)].map(() => f.local(V));
  const cd = [...Array(nC)].map(() => f.local(V)), step4 = vf32([4]), ramp = vf32([0, 1, 2, 3]), row = f.local(V), m = f.local(V), old = f.local(V), zold = f.local(V);
  const scOf = [...Array(nS).keys()].map(i => ({ plane: 1 + nC + (i >> 2), lane: i & 3 }));
  const sp = (l, k) => v.shuf(get(l), get(l), w4([k, k, k, k]));

  f.block(done => f.loop(next => {
    f.brif(done, i32.geu(get(tri), get(end)));
    f.set(y, i32.load16(get(tri), 12)); f.set(yEnd, i32.load16(get(tri), 14));
    f.set(y, i32.sel(get(y), get(BY0), i32.gt(get(y), get(BY0)))); f.set(yEnd, i32.sel(get(yEnd), get(BY1), i32.lt(get(yEnd), get(BY1))));
    f.if(i32.ge(get(y), get(yEnd)), () => { f.set(tri, i32.add(get(tri), ic(16))); f.br(next); });
    P.forEach((p, k) => f.set(p, i32.load(get(tri), 4 * k)));
    f.set(tri, i32.add(get(tri), ic(16)));
    // Edges V0V1, V1V2, V2V0: with the inside at e > 0, dY < 0 bounds the left (inclusive) and dY > 0 the right (exclusive); both are ceil(x).
    const X = P.map(p => f.let(F64, f64.ofF(f32.load(get(p), 16)))), Y = P.map(p => f.let(F64, f64.ofF(f32.load(get(p), 20))));
    [[1, -1e8], [3, 1e8]].forEach(([k, q]) => { f.set(e[k][0], dc(q)); f.set(e[k][1], dc(0)); });
    const slope = f.local(F64), base = f.local(F64), dY = f.local(F64), cnt = [f.local(I32), f.local(I32)];
    cnt.forEach(l => f.set(l, ic(0)));
    [[0, 1], [1, 2], [2, 0]].forEach(([a, b]) => {
      f.set(dY, f64.sub(get(Y[b]), get(Y[a])));
      f.if(i32.or(f64.gt(get(dY), dc(0)), f64.lt(get(dY), dc(0))), () => {
        f.set(slope, f64.div(f64.sub(get(X[b]), get(X[a])), get(dY)));
        f.set(base, f64.sub(f64.mul(f64.sub(get(X[a]), f64.mul(get(Y[a]), get(slope))), dc(1 / 16)), dc(2 ** -28)));
        const put = q => f.if(get(cnt[q]), () => { f.set(e[2 * q + 1][0], get(base)); f.set(e[2 * q + 1][1], get(slope)); },
          () => { f.set(e[2 * q][0], get(base)); f.set(e[2 * q][1], get(slope)); f.set(cnt[q], ic(1)); });
        f.if(f64.lt(get(dY), dc(0)), () => put(0), () => put(1));
      });
    });
    const fx = (a, b, c) => f.v(vf.splat(f32.ofD(f64.sub(get(c[a]), get(c[b])))));
    const x10 = fx(1, 0, X), x20 = fx(2, 0, X), y10 = fx(1, 0, Y), y20 = fx(2, 0, Y);
    const ra = f.v(vf.splat(f32.ofD(f64.div(dc(16), f64.sub(f64.mul(f64.sub(get(X[1]), get(X[0])), f64.sub(get(Y[2]), get(Y[0]))), f64.mul(f64.sub(get(Y[1]), get(Y[0])), f64.sub(get(X[2]), get(X[0]))))))));
    const px0 = f.v(vf.splat(f32.ofD(f64.mul(get(X[0]), dc(1 / 16))))), py0 = f.v(vf.splat(f32.ofD(f64.mul(get(Y[0]), dc(1 / 16)))));
    S.forEach((l, k) => f.set(l, v.load(get(P[k]), 16)));
    const t = [0, 1, 2].map(() => f.local(V));
    pl.forEach((q, i) => {
      t.forEach((l, k) => f.set(l, i ? vf.mul(v.load(get(P[k]), 16 + 16 * i), sp(S[k], 3)) : get(S[k])));
      f.set(t[1], vf.sub(get(t[1]), get(t[0]))); f.set(t[2], vf.sub(get(t[2]), get(t[0])));
      f.set(q.dx, vf.mul(vf.sub(vf.mul(get(t[1]), get(y20)), vf.mul(get(t[2]), get(y10))), get(ra)));
      f.set(q.dy, vf.mul(vf.sub(vf.mul(get(t[2]), get(x10)), vf.mul(get(t[1]), get(x20))), get(ra)));
      f.set(q.o, vf.sub(vf.sub(get(t[0]), vf.mul(get(q.dx), get(px0))), vf.mul(get(q.dy), get(py0))));
    });
    if (st.ztest) { f.set(dz, sp(pl[0].dx, 2)); f.set(dz4, vf.mul(get(dz), step4)); }
    if (needW && needPx) { f.set(dw, sp(pl[0].dx, 3)); f.set(dw4, vf.mul(get(dw), step4)); }
    if (needPx) {
      for (let i = 0; i < nC; i++) {
        f.set(cdDx2[i], vf.mul(get(pl[1 + i].dx), vf32([2])));
        f.set(cdDx3[i], vf.mul(get(pl[1 + i].dx), vf32([3])));
        f.set(cdDx4[i], vf.mul(get(pl[1 + i].dx), step4));
      }
      scOf.forEach((q, i) => { f.set(dxS[i], sp(pl[q.plane].dx, q.lane)); f.set(dxS4[i], vf.mul(get(dxS[i]), step4)); });
    }
    if (needPx) for (const [k, s] of stages) if (s.mip) {
      // d(u W, v H)/dx and /dy = (d(U) - u d(1/w)) w, in texels of level 0
      const u = scOf[sIdx([k, 0])], vv = scOf[sIdx([k, 1])], pick = d => v.shuf(sp(pl[u.plane][d], u.lane), sp(pl[vv.plane][d], vv.lane), w4([0, 4, 0, 4]));
      s.d = f.v(vf.mul(v.shuf(pick('dx'), pick('dy'), w4([0, 1, 4, 5])), get(s.twh)));
      s.dw = f.v(vf.mul(v.shuf(get(pl[0].dx), get(pl[0].dy), w4([3, 3, 7, 7])), get(s.twh)));
    }
    if (st.cwrite) f.set(cp, i32.add(get(color), i32.mul(get(y), get(cpitch))));
    if (st.ztest) f.set(zp, i32.add(get(depth), i32.mul(get(y), get(dpitch))));
    f.loop(rows => {
      const fy = f.let(F64, f64.ofI(get(y))), at = k => f64.add(get(e[k][0]), f64.mul(get(fy), get(e[k][1])));
      f.set(xl, i32.fromF64(f64.ceil(f64.max(at(0), at(1))))); f.set(xr, i32.fromF64(f64.ceil(f64.min(at(2), at(3)))));
      f.set(xl, i32.sel(get(xl), get(cx0), i32.gt(get(xl), get(cx0)))); f.set(xr, i32.sel(get(xr), get(cx1), i32.lt(get(xr), get(cx1))));
      f.if(i32.lt(get(xl), get(xr)), () => {
        const yv = f.v(vf.splat(f32.ofI(get(y)))), xs = f.v(vf.splat(f32.ofI(get(xl)))), xv = f.v(vf.add(get(xs), ramp));
        if (st.ztest || (needW && needPx)) f.set(row, vf.add(get(pl[0].o), vf.mul(get(yv), get(pl[0].dy))));
        if (st.ztest) f.set(z, vf.add(sp(row, 2), vf.mul(get(xv), get(dz))));
        if (needW && needPx) f.set(iw, vf.add(sp(row, 3), vf.mul(get(xv), get(dw))));
        if (needPx) {
          for (let i = 0; i < nC; i++) f.set(cd[i], vf.add(vf.add(get(pl[1 + i].o), vf.mul(get(yv), get(pl[1 + i].dy))), vf.mul(get(xs), get(pl[1 + i].dx))));
          for (let i = 0; i < nS; i++) {
            if (!(i & 3)) f.set(row, vf.add(get(pl[scOf[i].plane].o), vf.mul(get(yv), get(pl[scOf[i].plane].dy))));
            f.set(sc[i], vf.add(sp(row, i & 3), vf.mul(get(xv), get(dxS[i]))));
          }
        }
        const c = st.cwrite ? f.let(I32, i32.add(get(cp), i32.shl(get(xl), ic(2)))) : 0;
        const zz = st.ztest ? f.let(I32, i32.add(get(zp), i32.shl(get(xl), ic(2)))) : 0;
        const left = f.let(I32, i32.sub(get(xr), get(xl)));
        f.loop(span => {
          f.set(m, all);
          f.if(i32.lt(get(left), ic(4)), () => f.set(m, s32.gt(s32.splat(get(left)), vi32([0, 1, 2, 3]))));
          f.block(skip => {
            const zc = f.local(V);
            if (st.ztest) {
              f.set(zc, vf.pmin(vf.pmax(get(z), vf32([0])), vf32([1]))); f.set(zold, v.load(get(zz)));
              const cmp = { 1: null, 2: vf.lt, 3: vf.eq, 4: vf.le, 5: vf.gt, 6: vf.ne, 7: vf.ge }[st.zfunc];
              if (cmp) f.set(m, v.and(get(m), cmp(get(zc), get(zold))));
              else if (st.zfunc === 1) f.br(skip);
              f.brif(skip, i32.eqz(v.any(get(m))));
            }
            if (needPx) pixels(f, st, { stages, vary, cd, cdDx2, cdDx3, pl, sc, iw, w, m, old, c, pcU, pcS, fogc, aref, sIdx, skip });
            if (st.ztest && st.zwrite) f.vstore(get(zz), v.sel(get(zc), get(zold), get(m)));
          });
          if (st.ztest) f.set(z, vf.add(get(z), get(dz4)));
          if (needW && needPx) f.set(iw, vf.add(get(iw), get(dw4)));
          if (needPx) {
            for (let i = 0; i < nC; i++) f.set(cd[i], vf.add(get(cd[i]), get(cdDx4[i])));
            for (let i = 0; i < nS; i++) f.set(sc[i], vf.add(get(sc[i]), get(dxS4[i])));
          }
          if (st.cwrite) f.set(c, i32.add(get(c), ic(16)));
          if (st.ztest) f.set(zz, i32.add(get(zz), ic(16)));
          f.set(left, i32.sub(get(left), ic(4))); f.brif(span, i32.gt(get(left), ic(0)));
        });
      });
      if (st.cwrite) f.set(cp, i32.add(get(cp), get(cpitch)));
      if (st.ztest) f.set(zp, i32.add(get(zp), get(dpitch)));
      f.set(y, i32.add(get(y), ic(1))); f.brif(rows, i32.lt(get(y), get(yEnd)));
    });
    f.br(next);
  }));
  return f;
}
const MAGIC = 12582912, MAGICI = 0x4b400000;                             // 1.5 * 2^23: the float's low bits hold the rounded integer
// The four pixels of a group. A colour value is {p: [lo, hi] locals, s: 0 U15 | 1 S12}.
function pixels(f, st, g) {
  const { sh } = st, U1 = vi16([ONE]), Z = vi16([0]), val = (es, s = 0) => ({ p: es.map(e => f.v(e)), s });
  const map = (a, fn, s) => val(a.p.map((l, i) => fn(get(l), i)), s ?? a.s), zip = (a, b, fn, s) => val([0, 1].map(i => fn(get(a.p[i]), get(b.p[i]))), s);
  const toS = a => a.s ? a : map(a, e => s16.shr(s16.add(e, vi16([4])), ic(3)), 1);
  const toU = a => a.s ? map(a, e => v.or(s16.shl(s16.max(s16.min(e, vi16([4095])), Z), ic(3)), v.and(s16.gt(e, vi16([4087])), vi16([7]))), 0) : a;
  const sat = a => a.s ? map(a, e => s16.max(s16.min(e, vi16([4096])), Z)) : a;
  const spl = k => h8([k, k, k, k, 4 + k, 4 + k, 4 + k, 4 + k]);
  const mask = b => vi16([2, 1, 0, 3].map(k => b >> k & 1 ? -1 : 0));     // x y z w -> lanes B G R A
  const scalar = n => get(g.sc[g.sIdx(n)]);
  if (g.vary.scalars.length || g.vary.cols.length) f.set(g.w, vf.div(vf32([1]), get(g.iw)));
  const toI = e => s32.sub(vf.add(e, vf32([MAGIC])), vi32([MAGICI]));
  const col = {};
  g.vary.cols.forEach((n, i) => {
    const px = [0, 1, 2, 3].map(k => toI(vf.mul(k ? vf.add(get(g.cd[i]), get(k === 1 ? g.pl[1 + i].dx : k === 2 ? g.cdDx2[i] : g.cdDx3[i])) : get(g.cd[i]), v.shuf(get(g.w), get(g.w), w4([k, k, k, k])))));
    col[n] = val([s16.max(s16.narrow(px[0], px[1]), Z), s16.max(s16.narrow(px[2], px[3]), Z)]);
  });
  const uvOf = (k, s) => { const q = s && s.proj ? f.v(vf.div(vf32([1]), scalar([k, 3]))) : g.w; return [0, 1].map(j => f.v(vf.mul(scalar([k, j]), get(q)))); };
  const sample = k => {
    const s = g.stages.get(k), uv = uvOf(k, s);
    if (s.mip) {
      const t = f.v(vf.mul(vf.sub(get(s.d), vf.mul(v.shuf(get(uv[0]), get(uv[1]), w4([1, 5, 1, 5])), get(s.dw))), v.shuf(get(g.w), get(g.w), w4([1, 1, 1, 1]))));
      f.set(t, vf.mul(get(t), get(t))); f.set(t, vf.add(get(t), v.shuf(get(t), get(t), w4([1, 0, 3, 2])))); f.set(t, vf.pmax(get(t), v.shuf(get(t), get(t), w4([2, 3, 0, 1]))));
      const l = f.let(I32, i32.shr(i32.sub(i32.shru(s32.x(get(t), 0), ic(23)), ic(126)), ic(1)));     // round(log2(footprint)), from the exponent
      f.set(l, i32.sel(get(l), ic(0), i32.gt(get(l), ic(0)))); f.set(l, i32.sel(get(l), get(s.maxl), i32.lt(get(l), get(s.maxl))));
      f.if(i32.ne(get(l), get(s.lastL)), () => { f.set(s.lastL, get(l)); f.set(s.p, i32.add(get(s.lv), i32.shl(get(l), ic(5)))); s.load(); });
    }
    const half = s.linear ? 64 : 0;
    const axis = (u, size, msk, mode) => {
      let x;
      if (mode === 1) {
        x = vf.sub(vf.mul(vf.sub(get(u), vf.floor(get(u))), get(size)), vf32([half]));
        if (!s.npot) return f.v(v.and(vf.add(x, vf32([MAGIC])), get(msk)));
        const t = f.v(x); x = vf.add(get(t), v.and(vf.lt(get(t), vf32([0])), get(size)));
        return f.v(toI(x));
      }
      if (mode === 2) { const t = f.v(vf.sub(get(u), vf.mul(vf.floor(vf.mul(get(u), vf32([0.5]))), vf32([2])))); x = vf.mul(vf.sub(vf32([1]), vf.abs(vf.sub(get(t), vf32([1])))), get(size)); } else x = vf.mul(get(u), get(size));
      return f.v(toI(vf.pmin(vf.pmax(vf.sub(x, vf32([half])), vf32([0])), vf.sub(get(size), vf32([s.linear ? 128 : 1])))));
    };
    const tx = axis(uv[0], s.wf, s.wm, s.au), ty = axis(uv[1], s.hf, s.hm, s.av);
    const ofs = f.v(s32.shl(s32.dot(v.or(s32.shl(s32.shru(get(ty), ic(7)), ic(16)), s32.shru(get(tx), ic(7))), get(s.dot)), ic(2)));
    const ptr = j => i32.add(get(s.p), s32.x(get(ofs), j));
    if (!s.linear) {
      let q = v.zero32(ptr(0)); for (let j = 1; j < 4; j++) q = lane32(ptr(j), 0, q, j);
      const t = f.v(q), wide = e => v.or(s16.shl(e, ic(7)), s16.shru(e, ic(1)));
      const a = f.v(s16.lo8(get(t))), b = f.v(s16.hi8(get(t)));
      return val([wide(get(a)), wide(get(b))]);
    }
    const fxv = f.v(s16.shl(v.and(get(tx), vi32([127])), ic(8))), fyv = f.v(v.and(get(ty), vi32([127]))), P = f.local(I32), h = [];
    for (let j = 0; j < 4; j++) {
      f.set(P, ptr(j));
      const a = f.v(v.load8x8u(get(P))), b = f.v(v.load8x8u(i32.add(get(P), get(s.pitch)))), wy = v.shuf(get(fyv), get(fyv), h8(Array(8).fill(2 * j)));
      h.push(f.v(s16.add(s16.shl(get(a), ic(7)), s16.mul(s16.sub(get(b), get(a)), wy))));
    }
    return val([0, 1].map(i => {
      const a = get(h[2 * i]), b = get(h[2 * i + 1]), L = f.v(v.shuf(a, b, h8([0, 1, 2, 3, 8, 9, 10, 11]))), R = v.shuf(a, b, h8([4, 5, 6, 7, 12, 13, 14, 15]));
      const wx = v.shuf(get(fxv), get(fxv), h8([4 * i, 4 * i, 4 * i, 4 * i, 4 * i + 2, 4 * i + 2, 4 * i + 2, 4 * i + 2]));
      const t = f.v(s16.add(get(L), s16.mulr(s16.sub(R, get(L)), wx)));
      return s16.add(get(t), s16.shru(get(t), ic(8)));                 // 255 * 128 -> 32767
    }));
  };
  // ---- the pixel shader ----
  const R = {}, T = {}, zeroV = () => val([Z, Z]);
  const isId = s => s.sw.every((x, i) => x === i);
  const src = (s, m) => {
    let a;
    if (s.type === 0) a = R[s.num] ||= zeroV();
    else if (s.type === 1) a = col[s.num];
    else if (s.type === 3) a = T[s.num] ||= zeroV();
    else if (sh.defs.has(s.num)) { const d = sh.defs.get(s.num), u = d.every(x => x >= 0 && x <= 1), k = [d[2], d[1], d[0], d[3]].map(x => Math.round(Math.max(-8, Math.min(7.99, x)) * (u ? ONE : 4096))); a = val([vi16(k), vi16(k)], u ? 0 : 1); } else { const l = st.pc01 ? g.pcU.get(s.num) : g.pcS.get(s.num); a = { p: [l, l], s: st.pc01 ? 0 : 1 }; }
    // A swizzle that changes nothing in the written channels is dropped.
    if (!isId(s) && [0, 1, 2, 3].some(k => m >> k & 1 && s.sw[k] !== k)) {
      const lk = k => [2, 1, 0, 3][k], pick = [2, 1, 0, 3].map(c => lk(s.sw[c])), idx = h8([...pick, ...pick.map(x => x + 4)]);
      a = map(a, e => v.shuf(e, e, idx));
    }
    const c = n => vi16([n]);
    switch (s.mod) {
    case 0: return a;
    case 6: return a.s ? map(a, e => s16.subs(c(4096), e)) : map(a, e => s16.sub(U1, e));
    case 1: return map(toS(a), e => s16.subs(Z, e));
    case 2: return map(toS(a), e => s16.subs(e, c(2048)));
    case 3: return map(toS(a), e => s16.subs(c(2048), e));
    case 4: return map(toS(a), e => s16.subs(s16.adds(e, e), c(4096)));
    case 5: return map(toS(a), e => s16.subs(c(4096), s16.adds(e, e)));
    case 7: return map(toS(a), e => s16.adds(e, e));
    default: throw new Error('soft: ps source modifier ' + s.mod);
    }
  };
  const mul = (a, b) => {
    if (a.s && b.s) return zip(a, b, (x, y) => { const p = i => s32.shr(s32.add(sop(i ? 0xbd : 0xbc)(x, y), vi32([2048])), ic(12)); return s16.narrow(p(0), p(1)); }, 1);   // extmul: S12 x S12
    return zip(a, b, (x, y) => s16.mulr(x, y), a.s | b.s);
  };
  const addv = (a, b, clampU) => !a.s && !b.s && clampU ? zip(a, b, (x, y) => s16.adds(x, y), 0) : zip(toS(a), toS(b), (x, y) => s16.adds(x, y), 1);
  const ins = [];                                                       // rgb and alpha halves of one operation become one
  for (const x of sh.ins) {
    const q = ins[ins.length - 1];
    if (q && x.op === q.op && x.op !== OP.DP3 && x.s.length && q.d.mask === 7 && x.d.mask === 8 && q.d.type === x.d.type && q.d.num === x.d.num && q.d.sat === x.d.sat && q.d.shift === x.d.shift &&
      x.s.every((s, i) => s.type === q.s[i].type && s.num === q.s[i].num && s.mod === q.s[i].mod && s.sw[3] === 3 && [0, 1, 2].every(k => q.s[i].sw[k] === k))) {
      ins[ins.length - 1] = { ...q, d: { ...q.d, mask: 15 }, s: q.s.map(s => ({ ...s, sw: [0, 1, 2, 3] })) }; continue;
    }
    ins.push(x);
  }
  let pend = null;
  const write = (d, a) => {
    const file = d.type === 0 ? R : T;
    if (d.mask === 15 || !file[d.num]) { file[d.num] = a; return; }
    let o = file[d.num]; if (o.s !== a.s) { o = toS(o); a = toS(a); }
    file[d.num] = val([0, 1].map(i => v.sel(get(a.p[i]), get(o.p[i]), mask(d.mask))), a.s);
  };
  ins.forEach((x, i) => {
    if (x.op === OP.TEX) { T[x.d.num] = sample(x.d.num); return; }
    const coord = k => f.v(vf.mul(scalar([x.d.num, k]), get(g.w)));
    if (x.op === OP.TEXKILL) { for (let k = 0; k < 3; k++) f.set(g.m, v.and(get(g.m), vf.ge(get(coord(k)), vf32([0])))); return; }
    if (x.op === OP.TEXCOORD) {
      const q = [2, 1, 0].map(k => f.v(toI(vf.mul(vf.pmin(vf.pmax(get(coord(k)), vf32([0])), vf32([1])), vf32([ONE]))))), a = vi32([ONE]);
      const bg = f.v(v.or(get(q[0]), s32.shl(get(q[1]), ic(16)))), ra = f.v(v.or(get(q[2]), s32.shl(a, ic(16))));
      T[x.d.num] = val([v.shuf(get(bg), get(ra), w4([0, 4, 1, 5])), v.shuf(get(bg), get(ra), w4([2, 6, 3, 7]))]); return;
    }
    const m = x.d.mask, s = x.s, a = x.op === OP.DP3 ? src(s[0], 7) : src(s[0], m), b = s[1] && (x.op === OP.DP3 ? src(s[1], 7) : src(s[1], m)), c = s[2] && src(s[2], m), cl = x.d.sat;
    let r;
    switch (x.op) {
    case OP.MOV: r = a; break;
    case OP.ADD: r = addv(a, b, cl); break;
    case OP.SUB: r = !a.s && !b.s && cl && !x.d.shift ? zip(a, b, (p, q) => s16.max(s16.sub(p, q), Z), 0) : zip(toS(a), toS(b), (p, q) => s16.subs(p, q), 1); break;
    case OP.MUL: r = mul(a, b); break;
    case OP.MAD: r = addv(mul(a, b), c, cl); break;
    case OP.LRP:
      if (a.s) throw new Error('soft: lrp factor outside [0, 1]');
      if (b.s !== c.s) { const p = toS(b), q = toS(c); r = val([0, 1].map(i => s16.adds(get(q.p[i]), s16.mulr(s16.subs(get(p.p[i]), get(q.p[i])), get(a.p[i])))), 1); } else r = val([0, 1].map(i => s16.add(get(c.p[i]), s16.mulr(s16.sub(get(b.p[i]), get(c.p[i])), get(a.p[i])))), b.s);
      break;
    case OP.DP3: {
      const p = toS(a), q = toS(b), rgb = vi16([-1, -1, -1, 0]);
      r = val([0, 1].map(i => { const t = f.v(s32.dot(v.and(get(p.p[i]), rgb), get(q.p[i]))); const h = f.v(s32.shr(s32.add(get(t), v.shuf(get(t), get(t), w4([1, 0, 3, 2]))), ic(12))); return v.shuf(s16.narrow(get(h), get(h)), Z, h8([0, 0, 0, 0, 2, 2, 2, 2])); }), 1);
      break;
    }
    case OP.CND: case OP.CMP: {
      const p = toS(a), k = [toS(b), toS(c)];
      r = val([0, 1].map(i => v.sel(get(k[0].p[i]), get(k[1].p[i]), x.op === OP.CND ? s16.gt(get(p.p[i]), vi16([2048])) : s16.ge(get(p.p[i]), Z))), 1); break;
    }
    default: throw new Error('soft: ps op ' + OPNAME[x.op]);
    }
    const sft = x.d.shift;
    if (sft && sft < 4) for (let k = 0; k < sft; k++) r = !r.s && cl ? map(r, e => s16.adds(e, e)) : map(toS(r), e => s16.adds(e, e));
    else if (sft) r = map(r, e => s16.shr(e, ic(16 - sft)));
    if (cl) r = sat(r);
    if (ins[i + 1]?.co) { pend = [x.d, r]; return; }
    if (x.co && pend) { write(...pend); pend = null; }
    write(x.d, r);
  });
  let c = toU(R[0] || zeroV());
  if (st.fog) {
    const k = f.v(toI(vf.pmin(vf.pmax(vf.mul(scalar(['fog', 0]), get(g.w)), vf32([0])), vf32([ONE])))), one = vi32([ONE]);
    c = val([0, 1].map(i => {
      const fq = v.shuf(get(k), one, h8([4 * i, 4 * i, 4 * i, 8, 4 * i + 2, 4 * i + 2, 4 * i + 2, 8]));
      return s16.add(get(g.fogc), s16.mulr(s16.sub(get(c.p[i]), get(g.fogc)), fq));
    }));
  }
  const pack = a => s16.pack8(s16.mulr(get(a.p[0]), vi16([255])), s16.mulr(get(a.p[1]), vi16([255])));
  let bytes = 0;
  if (st.afunc) {
    bytes = f.v(pack(c));
    const cmp = { 2: s32.lt, 3: s32.eq, 4: s32.le, 5: s32.gt, 6: s32.ne, 7: s32.ge }[st.afunc];
    if (cmp) f.set(g.m, v.and(get(g.m), cmp(s32.shru(get(bytes), ic(24)), get(g.aref))));
    if (st.afunc === 1) f.br(g.skip); else f.brif(g.skip, i32.eqz(v.any(get(g.m))));
  }
  if (!st.cwrite) return;
  const cm = [2, 1, 0, 3].reduce((a, bit, l) => a | (st.cwrite >> bit & 1 ? 255 << 8 * l : 0), 0);
  if (!st.blend) {
    if (!bytes) bytes = f.v(pack(c));
    if (cm === -1) {
      f.if(s32.allTrue(get(g.m)), () => f.vstore(get(g.c), get(bytes)), () => f.vstore(get(g.c), v.sel(get(bytes), v.load(get(g.c)), get(g.m))));
    } else {
      f.vstore(get(g.c), v.sel(get(bytes), v.load(get(g.c)), v.and(get(g.m), vi32([cm]))));
    }
    return;
  }
  f.set(g.old, v.load(get(g.c)));
  {
    const wide = e => v.or(s16.shl(e, ic(7)), s16.shru(e, ic(1))), dl = f.v(s16.lo8(get(g.old))), dh = f.v(s16.hi8(get(g.old))), d = val([wide(get(dl)), wide(get(dh))]);
    let [sf, df, bop] = st.blend;
    if (sf === 12) { sf = 5; df = 6; } else if (sf === 13) { sf = 6; df = 5; }
    const inv = a => map(a, e => s16.sub(U1, e)), al = a => map(a, e => v.shuf(e, e, spl(3)));
    const by = (x, k) => {
      switch (k) {
      case 1: return null;
      case 2: return x;
      case 3: return mul(x, c); case 4: return mul(x, inv(c)); case 5: return mul(x, al(c)); case 6: return mul(x, inv(al(c)));
      case 7: return mul(x, al(d)); case 8: return mul(x, inv(al(d))); case 9: return mul(x, d); case 10: return mul(x, inv(d));
      default: throw new Error('soft: blend factor ' + k);
      }
    };
    if (bop === 4 || bop === 5) c = zip(c, d, (x, y) => (bop === 4 ? s16.min : s16.max)(x, y), 0);
    else if (bop === 1 && sf === 5 && df === 6) { const a = al(c); c = val([0, 1].map(i => s16.add(get(d.p[i]), s16.mulr(s16.sub(get(c.p[i]), get(d.p[i])), get(a.p[i]))))); } else {
      const a = by(c, sf) || zeroV(), b = by(d, df) || zeroV();
      c = bop === 1 ? zip(a, b, (x, y) => s16.adds(x, y), 0) : zip(bop === 2 ? a : b, bop === 2 ? b : a, (x, y) => s16.max(s16.sub(x, y), Z), 0);
    }
    bytes = f.v(pack(c));
  }
  f.vstore(get(g.c), v.sel(get(bytes), get(g.old), cm === -1 ? get(g.m) : v.and(get(g.m), vi32([cm]))));
}

// ---- instances, shared by the renderer thread and its helpers -----------------------------------------------------------------
const mathImports = { pow: (a, b) => a > 0 ? Math.pow(a, b) : 0, exp2: x => Math.pow(2, x), log2: x => Math.log2(x) };
const VS_IMPORTS = [['pow', [F64, F64], [F64]], ['exp2', [F64], [F64]], ['log2', [F64], [F64]]];
const instance = (bytes, memory, extra) => new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: { m: memory, ...mathImports, ...extra } }).exports;

const BGRA_CH = [2, 1, 0, 3];
const CLIP_PLANES = [
  q => q[2],
  q => q[3] - q[2],
  q => q[0] + GUARD * q[3],
  q => GUARD * q[3] - q[0],
  q => q[1] + GUARD * q[3],
  q => GUARD * q[3] - q[1],
];
// The renderer without a screen: takes packets, owns memory, textures, targets. web page, worker and tools/soft_replay.mjs use it.
class Soft {
  // opts: height (rows of the back buffer drawn, 0 = the game's), texMax (mip levels wider or taller are not kept), shared, threads (helpers), maxMB
  constructor(opts = {}) {
    this.o = { height: 0, texMax: 1024, shared: typeof SharedArrayBuffer !== 'undefined', maxMB: 1024, ...opts };
    const shared = this.o.shared;
    for (let max = this.o.maxMB; ; max >>= 1) {
      try { this.memory = new WebAssembly.Memory({ initial: 1024, maximum: 16 * max, shared }); break; } catch (e) { if (max <= 128) throw e; }
    }
    this.free = []; this.top = 65536; this.views();
    this.tex = new Map(); this.bufs = new Map(); this.shaders = new Map(); this.decls = new Map();
    this.vsk = new Map(); this.rk = new Map(); this.kernels = []; this.list = []; this.used = new Set();
    this.lut = null; this.stats = { kernels: 0, genMs: 0, tris: 0, draws: 0, vsMs: 0, rasterMs: 0, clipped: 0 };
    this.scratch = this.alloc(256); this.stage = { p: 0, n: 0 };
    this.arenaN = 32 << 20; this.arena = this.alloc(this.arenaN); this.at = this.arena;
    this.core = instance(moduleBytes([['clip', [I32, I32, I32, I32], [I32]]], genCore(), shared), this.memory, { clip: (a, b, c, o) => this.clipTri(a, b, c, o) });
    this.blank = this.newTex(1, 1, 1); this.u8.set([0, 0, 0, 255], this.blank.lv[0].p); this.padTex(this.blank, 0);
  }
  views() { const b = this.memory.buffer; this.u8 = new Uint8Array(b); this.u32 = new Uint32Array(b); this.i32 = new Int32Array(b); this.f32 = new Float32Array(b); this.i16 = new Int16Array(b); }
  alloc(n) {
    n = (n + 63) & ~63;
    let best = -1;
    for (let i = 0; i < this.free.length; i++) if (this.free[i][1] >= n && (best < 0 || this.free[i][1] < this.free[best][1])) best = i;
    if (best >= 0) { const r = this.free[best], p = r[0]; if (r[1] === n) this.free.splice(best, 1); else { r[0] += n; r[1] -= n; } return p; }
    const p = this.top; this.top += n;
    const have = this.memory.buffer.byteLength;
    if (this.top > have) {
      const min = Math.ceil((this.top - have) / 65536);
      try { this.memory.grow(Math.max(min, 512)); } catch { this.memory.grow(min); }
      this.views();
    }
    return p;
  }
  release(p, n) {
    n = (n + 63) & ~63;
    let i = this.free.findIndex(r => r[0] > p); if (i < 0) i = this.free.length;
    this.free.splice(i, 0, [p, n]);
    if (i + 1 < this.free.length && p + n === this.free[i + 1][0]) { this.free[i][1] += this.free[i + 1][1]; this.free.splice(i + 1, 1); }
    if (i > 0 && this.free[i - 1][0] + this.free[i - 1][1] === p) { this.free[i - 1][1] += this.free[i][1]; this.free.splice(i, 1); }
    const l = this.free[this.free.length - 1]; if (l && l[0] + l[1] === this.top) { this.top = l[0]; this.free.pop(); }
  }
  // ---- textures: each level keeps two more columns and rows, copies of the first ones, so a bilinear fetch needs no wrap ----
  newTex(w, h, levels, target) {
    let skip = 0;
    if (!target) while (skip < levels - 1 && Math.max(w >> skip, h >> skip) > this.o.texMax) skip++;
    const t = { w, h, levels, skip, lv: [], target }, dims = [];
    let n = 0;
    for (let k = skip; k < levels; k++) { const lw = Math.max(1, w >> k), lh = Math.max(1, h >> k); dims.push([lw, lh, n]); n += 4 * (lw + 2) * (lh + 2); }
    t.table = this.alloc(LV * dims.length); t.ntable = LV * dims.length; t.p = this.alloc(n + 16); t.n = n + 16;
    for (const [lw, lh, off] of dims) {
      const a = (t.table + LV * t.lv.length) >> 2, p = t.p + off;
      this.u32[a] = p; this.u32[a + 1] = 4 * (lw + 2); this.u32[a + 2] = (lw + 2) << 16 | 1; this.f32[a + 3] = lw * 128; this.f32[a + 4] = lh * 128; this.u32[a + 5] = lw * 128 - 1; this.u32[a + 6] = lh * 128 - 1;
      t.lv.push({ p, w: lw, h: lh });
    }
    t.npot = !!(t.lv[0].w & (t.lv[0].w - 1) || t.lv[0].h & (t.lv[0].h - 1));
    return t;
  }
  padTex(t, k) {
    const { p, w, h } = t.lv[k], a = p >> 2, s = w + 2, u = this.u32;
    for (let y = 0; y < h; y++) { u[a + y * s + w] = u[a + y * s]; u[a + y * s + w + 1] = u[a + y * s + (w > 1 ? 1 : 0)]; }
    u.copyWithin(a + h * s, a, a + s); u.copyWithin(a + (h + 1) * s, a + (h > 1 ? s : 0), a + (h > 1 ? 2 * s : s));
  }
  texData(id, level, w, h, src, from) {
    const t = this.tex.get(id); if (!t) throw new Error('soft: data for texture ' + id);
    if (level < t.skip) return;
    if (this.used.has(id)) this.flush();
    const k = level - t.skip, l = t.lv[k], s = 4 * (l.w + 2);
    for (let y = 0; y < h; y++) this.u8.set(src.subarray(from + 4 * w * y, from + 4 * w * (y + 1)), l.p + s * y);
    this.padTex(t, k);
  }
  freeTex(id) {
    const t = this.tex.get(id); if (!t) return;
    if (this.used.has(id)) this.flush();
    this.tex.delete(id);
    if (t.kind) { this.release(t.p, t.n); if (t.copy) this.dropTex(t.copy); } else this.dropTex(t);
  }
  dropTex(t) { this.release(t.table, t.ntable); this.release(t.p, t.n); }
  // ---- targets: BGRA or float z, rows padded to 4 pixels. The back buffer and its depth are drawn at o.height rows. ----
  target(id, w, h, depth) {
    this.freeTex(id);
    if (!this.back && !depth) this.back = [w, h];
    const s = this.o.height && this.back && w === this.back[0] && h === this.back[1] ? Math.min(1, this.o.height / h) : 1;
    const sw = Math.max(1, Math.round(w * s)), sh = Math.max(1, Math.round(h * s)), pitch = 4 * ((sw + 7) & ~3), n = pitch * sh + 64;
    const t = { kind: depth ? 2 : 1, w, h, sw, sh, sx: sw / w, sy: sh / h, pitch, p: this.alloc(n), n, dirty: true };
    this.u8.fill(0, t.p, t.p + n); this.tex.set(id, t);
  }
  sampled(id) {                                       // what a stage reads: a texture, or a copy of a target
    const t = id ? this.tex.get(id) : null;
    if (!t) return this.blank;
    if (!t.kind) return t;
    if (t.dirty || !t.copy) {
      if (this.used.has(id)) this.flush();
      if (!t.copy) t.copy = this.newTex(t.sw, t.sh, 1, true); else if (this.used.has('copy' + id)) this.flush();
      const l = t.copy.lv[0]; for (let y = 0; y < t.sh; y++) this.u8.copyWithin(l.p + 4 * (t.sw + 2) * y, t.p + t.pitch * y, t.p + t.pitch * y + 4 * t.sw);
      this.padTex(t.copy, 0); t.dirty = false;
    }
    this.used.add('copy' + id);
    return t.copy;
  }
  clear(id, did, flags, argb, z, x0, y0, x1, y1) {
    this.flush();
    const one = (t, val, view) => {
      if (!t) return;
      const a = Math.max(0, Math.ceil(x0 * t.sx - 1e-6)), b = Math.min(t.sw, Math.ceil(x1 * t.sx - 1e-6)), c = Math.ceil(y0 * t.sy - 1e-6), d = Math.min(t.sh, Math.ceil(y1 * t.sy - 1e-6)), p = t.p >> 2, s = t.pitch >> 2;
      if (a === 0 && b === t.sw && d > c) view.fill(val, p + c * s, p + d * s);
      else for (let y = c; y < d; y++) view.fill(val, p + y * s + a, p + y * s + b);
      t.dirty = true;
    };
    if (flags & 1) one(this.tex.get(id), argb, this.u32);
    if (flags & 2 && did) one(this.tex.get(did), z, this.f32);
  }
  // ---- one packet: h = u32 words of the packet's memory, u8 its bytes; d = the packet descriptor (host/gpu.h GpuPacket) ----
  packet(u8, h, fh, d, on) {
    const [cmd, ncmd, vtx, nvtx, idx, nidx, uni, nuni, blob] = d, need = nvtx + nidx + nuni + 4096;
    if (this.stage.n < need) { if (this.stage.n) this.release(this.stage.p, this.stage.n); this.stage = { n: need * 2, p: this.alloc(need * 2) }; }
    const sv = this.stage.p, si = sv + ((nvtx + 255) & ~63), su = si + ((nidx + 127) & ~63);
    this.u8.set(u8.subarray(vtx, vtx + nvtx), sv); this.u8.set(u8.subarray(idx, idx + nidx), si); this.u8.set(u8.subarray(uni, uni + nuni), su);
    const start = cmd >>> 2, end = start + ncmd;
    for (let i = start; i < end;) {
      const o = h[i] & 255, a = i + 1; i = a + (h[i] >>> 8);
      switch (o) {
      case 4: this.draw(h, fh, a, sv, si, su); break;
      case 2: this.clear(h[a], h[a + 1], h[a + 2], h[a + 3], fh[a + 4], h[a + 6], h[a + 7], h[a + 8], h[a + 9]); on?.clear?.(); break;
      case 8: this.texData(h[a], h[a + 1], h[a + 2], h[a + 3], u8, blob + h[a + 4]); on?.texData?.(4 * h[a + 2] * h[a + 3]); break;
      case 7: this.freeTex(h[a]); this.tex.set(h[a], this.newTex(h[a + 1], h[a + 2], h[a + 3])); break;
      case 1: this.target(h[a], h[a + 1], h[a + 2], h[a + 3] !== 0); break;
      case 9: this.freeTex(h[a]); break;
      case 12: { this.freeBuf(h[a]); const n = Math.max(4, (h[a + 1] + 3) & ~3) + 1024; this.bufs.set(h[a], { p: this.alloc(n), n }); break; }
      case 13: { const b = this.bufs.get(h[a]); if (!b) throw new Error('soft: data for buffer ' + h[a]); const p = blob + h[a + 3]; this.u8.set(u8.subarray(p, p + h[a + 2]), b.p + h[a + 1]); break; }
      case 14: this.freeBuf(h[a]); break;
      case 5: this.shaders.set(h[a], decode(h.slice(a + 21, a + 21 + h[a + 2]))); break;
      case 6: {
        const l = [];
        for (let k = 0; k < h[a + 1]; k++) { const p = h[a + 2 + 2 * k], q = h[a + 3 + 2 * k]; l.push({ stream: p & 0xffff, offset: p >>> 16, type: q & 255, usage: q >>> 16 & 255, index: q >>> 24 }); }
        l.key = JSON.stringify(l); this.decls.set(h[a], l); break;
      }
      case 10: this.gamma(h, u8, blob + h[a]); break;
      case 3: this.flush(); on?.present?.(this.tex.get(h[a]), h[a + 1], h[a + 2]); break;
      case 11: this.flush(); on?.read?.(this.tex.get(h[a]), h[a + 1], h[a + 2], h[a + 3], h[a + 4]); break;
      default: throw new Error('soft: command ' + o);
      }
    }
  }
  freeBuf(id) { const b = this.bufs.get(id); if (b) { this.release(b.p, b.n); this.bufs.delete(id); } }
  gamma(h, u8, p) {
    this.lut ||= this.alloc(768); let same = true;
    for (let k = 0; k < 768; k++) { const x = u8[p + 2 * k + 1]; this.u8[this.lut + k] = x; if (Math.abs(x - (k & 255)) > 0) same = false; }
    this.useLut = !same;
  }
  kernel(map, key, make) {
    let k = map.get(key);
    if (k === undefined) {
      const t = performance.now();
      try { k = make(); } catch (e) { k = null; (this.o.log || console.log)(`soft: draws skipped: ${e.message}`); }
      map.set(key, k); this.stats.kernels++; this.stats.genMs += performance.now() - t;
    }
    return k;
  }
  room(n) { const p = this.at; this.at += (n + 15) & ~15; return p; }
  reserve(n) {
    n += 256;
    if (this.at + n <= this.arena + this.arenaN) return;
    this.flush();
    if (n > this.arenaN) { this.release(this.arena, this.arenaN); this.arenaN = n + (4 << 20); this.arena = this.alloc(this.arenaN); this.at = this.arena; }
  }
  draw(h, fh, a, sv, si, su) {
    const topo = h[a], stride = h[a + 6], sh = this.shaders.get(h[a + 7]), ps = this.shaders.get(h[a + 8]), decl = this.decls.get(h[a + 9]);
    const rt = this.tex.get(h[a + 10]), ds = h[a + 11] ? this.tex.get(h[a + 11]) : null;
    if (topo < 4) { this.stats.lines = (this.stats.lines || 0) + 1; if (!this.saidLines) { this.saidLines = true; (this.o.log || console.log)('soft: line draws skipped (not drawn yet)'); } return; }
    if (!sh || !ps || !decl || !rt) return;
    const uni = su + h[a + 5], uf = uni >> 2, fogOn = this.u32[uf + 4 * 94 + 1] !== 0, afunc = this.u32[uf + 4 * 94];
    const vary = (ps.vary ||= [])[+fogOn] ||= varyings(ps, fogOn), rec = 32 + 16 * vary.n;
    const vs = this.kernel(this.vsk, h[a + 7] + '|' + vary.key + '|' + decl.key, () => instance(moduleBytes(VS_IMPORTS, { vs: genVs(sh, decl, vary) }, this.o.shared), this.memory).vs);
    if (!vs) return;
    const nidx = h[a + 2], vbId = h[a + 55], ibId = h[a + 56], f16 = h[a + 57], base = vbId ? h[a + 58] | 0 : 0;
    const vb = vbId ? this.bufs.get(vbId)?.p : sv + h[a + 3], ib = (ibId ? this.bufs.get(ibId)?.p : si) + h[a + 4];
    if (vb === undefined || (nidx && Number.isNaN(ib))) return;
    // The state of the pixels first: a stage that reads a drawn target flushes the list, and a new kernel may move the views.
    if (!ps.texStages) {
      const ts = [], cn = [];
      for (const x of ps.ins) {
        if (x.op === OP.TEX && !ts.includes(x.d.num)) ts.push(x.d.num);
        for (const s of x.s) if (s.type === 2 && !ps.defs.has(s.num) && !cn.includes(s.num)) cn.push(s.num);
      }
      ps.texStages = ts; ps.constNums = cn;
    }
    const tex = [], tids = []; let pc01 = true, key = h[a + 8] + '|' + vary.key + '|';
    for (let i = 0; i < ps.texStages.length; i++) {
      const k = ps.texStages[i], s = a + 27 + 7 * k, t = this.sampled(h[s]);
      const q = tex[k] = { t, au: h[s + 1] === 1 ? 1 : h[s + 1] === 2 ? 2 : 3, av: h[s + 2] === 1 ? 1 : h[s + 2] === 2 ? 2 : 3, linear: h[s + 3] >= 2 || h[s + 4] >= 2, mip: h[s + 5] !== 0 && t.lv.length > 1, npot: t.npot };
      key += `${k}${q.au}${q.av}${+q.linear}${+q.mip}${+q.npot},`; tids.push(h[s]);
    }
    for (let i = 0; i < ps.constNums.length; i++) {
      const baseC = uf + 4 * (84 + ps.constNums[i]);
      for (let c = 0; c < 4; c++) { const x = this.f32[baseC + c]; if (!(x >= 0 && x <= 1)) { pc01 = false; break; } }
      if (!pc01) break;
    }
    const ztest = !!(ds && h[a + 18]), blend = h[a + 22] ? [h[a + 23], h[a + 24], h[a + 25]] : null;
    const st = { sh: ps, vary, tex, pc01, fog: fogOn, afunc: afunc === 8 ? 0 : afunc, ztest, zwrite: ztest && !!h[a + 19], zfunc: h[a + 20], blend: blend && blend[0] === 2 && blend[1] === 1 && blend[2] === 1 ? null : blend, cwrite: h[a + 26] & 15 };
    if (!st.cwrite && !st.zwrite) return;
    key += `${+pc01}${+fogOn}|${st.afunc}|${ztest ? st.zfunc : 0}${+st.zwrite}|${st.blend}|${st.cwrite}`;
    const kid = this.kernel(this.rk, key, () => this.addKernel(moduleBytes([], { draw: genRaster(st) }, this.o.shared), key));
    if (kid === null) return;

    let lo = 0, hi = h[a + 1] - 1;
    if (nidx) { this.core.range(ib, f16, nidx, this.scratch); lo = this.u32[this.scratch >> 2]; hi = this.u32[(this.scratch >> 2) + 1]; }
    const nv = hi - lo + 1, count = nidx || h[a + 1], ntri = topo === 4 ? (count / 3) | 0 : count - 2;
    if (ntri <= 0 || nv <= 0) return;
    const t0 = performance.now(), n4 = (nv + 3) & ~3, triMax = ntri + 1024;         // room for the triangles clipping adds
    this.reserve(rec * n4 + 4 * n4 + 16 * triMax + DESC.N + 64 + rec * 4096);        // one draw is never split by a flush
    const D = this.room(DESC.N), out = this.room(rec * n4), oc = this.room(4 * n4), tri = this.room(16 * triMax);
    // Viewport to 1/16 pixels of the (maybe smaller) target: D3D pixel i covers i - 0.5 .. i + 0.5, so x' = (x + 0.5) s - 0.5.
    const vp = this.scratch >> 2, F = this.f32, I = this.i32, u = this.u32, vx = h[a + 12], vy = h[a + 13], vw = h[a + 14], vh = h[a + 15], z0 = fh[a + 16], z1 = fh[a + 17];
    F[vp] = 8 * vw * rt.sx; F[vp + 1] = 16 * ((vx + vw / 2 + 0.5) * rt.sx - 0.5); F[vp + 2] = -8 * vh * rt.sy; F[vp + 3] = 16 * ((vy + vh / 2 + 0.5) * rt.sy - 0.5); F[vp + 4] = z1 - z0; F[vp + 5] = z0;
    const cut = (x, s, m) => Math.max(0, Math.min(m, Math.ceil(x * s - 1e-6))), clip = this.scratch + 32, cl = clip >> 2;
    I[cl] = cut(vx, rt.sx, rt.sw); I[cl + 1] = cut(vy, rt.sy, rt.sh); I[cl + 2] = cut(vx + vw, rt.sx, rt.sw); I[cl + 3] = cut(vy + vh, rt.sy, rt.sh);
    vs(vb + (lo + base) * stride, stride, nv, uni, out, oc, this.scratch);
    this.cc = { rec, cull: h[a + 21], clip, vp, end: tri + 16 * triMax };
    const e = this.core.assemble(ib, nidx ? f16 ? 1 : 0 : 2, topo === 5 ? 1 : 0, ntri, out - lo * rec, rec, oc - 4 * lo, tri, h[a + 21], clip), nt = (e - tri) >> 4;
    this.stats.vsMs += performance.now() - t0; this.stats.draws++; this.stats.tris += nt;
    if (!nt) return;
    const d = D >> 2;
    u[d] = tri; u[d + 1] = nt; u[d + 2] = rt.p; u[d + 3] = rt.pitch; u[d + 4] = ds ? ds.p : 0; u[d + 5] = ds ? ds.pitch : 0;
    I[d + 6] = I[cl]; I[d + 7] = I[cl + 2]; u[d + 8] = kid; I[d + 9] = I[cl + 1]; I[d + 10] = I[cl + 3]; I[d + 11] = Math.round(F[uf + 4 * 95] * 255);
    const col = (at, src, U) => {
      for (let k = 0; k < 4; k++) {
        const x = F[src + BGRA_CH[k]];
        const v16 = U ? Math.round(Math.max(0, Math.min(1, x)) * ONE) : Math.round(Math.max(-8, Math.min(7.99, x)) * 4096);
        this.i16[at + k] = this.i16[at + k + 4] = v16;
      }
    };
    if (fogOn) { col((D + DESC.FOG) >> 1, uf + 4 * 93, true); this.i16[(D + DESC.FOG >> 1) + 3] = this.i16[(D + DESC.FOG >> 1) + 7] = 0; }
    const pcBase = (D + (pc01 ? DESC.PC : DESC.PCS)) >> 1;
    for (let i = 0; i < ps.constNums.length; i++) { const k = ps.constNums[i]; col(pcBase + 8 * k, uf + 4 * (84 + k), pc01); }
    tex.forEach((q, k) => { const p = (D + DESC.TEX + 16 * k) >> 2; u[p] = q.t.table; u[p + 1] = q.t.lv.length - 1; F[p + 2] = q.t.lv[0].w; F[p + 3] = q.t.lv[0].h; });
    this.list.push(D); for (const id of tids) if (id) this.used.add(id);
    this.used.add(h[a + 10]); rt.dirty = true; if (ds) this.used.add(h[a + 11]);
  }
  addKernel(bytes, key) {
    const id = this.kernels.length, p = this.alloc(bytes.length + 8);
    this.u8.set(bytes, p);
    this.kernels.push({ draw: instance(bytes, this.memory).draw, p, n: bytes.length, key }); return id;
  }
  // Near, far and guard-band clipping of one triangle (host/gpu.c clip_tri); called from core.assemble. New vertices go in the arena.
  clipTri(a, b, c, out) {
    const { rec, cull, clip, vp } = this.cc, F = this.f32, n = rec >> 2;
    if (!this.clipPool || this.clipPoolN < n) {
      this.clipPoolN = n;
      this.clipPool = Array.from({ length: 18 }, () => new Float32Array(n));
      this.clipA = []; this.clipB = []; this.clipPtr = new Int32Array(12);
    }
    let poolIdx = 0;
    const copyIn = addr => { const dst = this.clipPool[poolIdx++], s = addr >> 2; for (let k = 0; k < n; k++) dst[k] = F[s + k]; return dst; };
    let poly = this.clipA, next = this.clipB;
    poly.length = 0; poly.push(copyIn(a), copyIn(b), copyIn(c));
    for (let pi = 0; pi < 6; pi++) {
      const pl = CLIP_PLANES[pi], len = poly.length;
      next.length = 0;
      for (let i = 0; i < len; i++) {
        const p = poly[i], q = poly[i + 1 < len ? i + 1 : 0], dp = pl(p), dq = pl(q);
        if (dp >= 0) next.push(p);
        if ((dp >= 0) !== (dq >= 0)) {
          const t = dp / (dp - dq), r = poolIdx < this.clipPool.length ? this.clipPool[poolIdx++] : new Float32Array(n);
          for (let k = 0; k < n; k++) r[k] = p[k] + (q[k] - p[k]) * t;
          next.push(r);
        }
      }
      if (next.length < 3) return out;
      const tmp = poly; poly = next; next = tmp;
    }
    this.stats.clipped++;
    const plen = poly.length;
    if (this.at + rec * plen > this.arena + this.arenaN) return out;
    const ptr = this.clipPtr;
    for (let i = 0; i < plen; i++) {
      const q = poly[i], iw = 1 / q[3];
      q[4] = Math.round(q[0] * iw * F[vp] + F[vp + 1]); q[5] = Math.round(q[1] * iw * F[vp + 2] + F[vp + 3]); q[6] = q[2] * iw * F[vp + 4] + F[vp + 5]; q[7] = iw;
      const p = this.at; this.at += rec; F.set(q.length === n ? q : q.subarray(0, n), p >> 2); ptr[i] = p;
    }
    for (let i = 1; i + 1 < plen && out < this.cc.end; i++) out = this.core.emit(ptr[0], ptr[i], ptr[i + 1], out, cull, clip);
    return out;
  }
  // ---- pixels ----
  flush() {
    this.used.clear();
    const l = this.list; if (l.length) { const t = performance.now(); this.raster(l); this.stats.rasterMs += performance.now() - t; this.list = []; }
    this.at = this.arena;
  }
  raster(l) { for (const D of l) { const d = D >> 2; this.kernels[this.u32[d + 8]].draw(D, this.i32[d + 9], this.i32[d + 10]); } }
  // The presented target as RGBA into dst (a Uint8ClampedArray of sw * sh * 4).
  show(t, dst) {
    this.showBuf ||= { n: 0 }; const n = 4 * t.sw * t.sh + 16; if (this.showBuf.n < n) this.showBuf = { p: this.alloc(n), n };
    for (let y = 0; y < t.sh; y++) this.core.show(t.p + y * t.pitch, this.showBuf.p + 4 * t.sw * y, t.sw, this.useLut ? this.lut : 0);
    dst.set(this.u8.subarray(this.showBuf.p, this.showBuf.p + 4 * t.sw * t.sh));
  }
}
globalThis.MPSoft = { Soft, decode, disasm, varyings, genVs, genRaster, genCore, moduleBytes };
})();

// ---- helpers: the same file in more workers, each walking row bands of the draw list ----------------------------------------------
// Control words at the bottom of the renderer's memory (never handed out by alloc): job number, next band, bands finished, bands,
// rows per band, list address, draws, kernels. Then the kernel table: (address, bytes) per id.
(() => {
const { Soft } = MPSoft;
const C = { SEQ: 4, NEXT: 5, DONE: 6, BANDS: 7, ROWS: 8, LIST: 9, N: 10, KTAB: 64 }, MAXK = 4000;
// NEXT = job << 12 | next band, IDLE between jobs. A band is claimed by compare-exchange, so a helper that is late for one job can
// neither take a band of the next nor use this job's words after they change: IDLE is stored before the words are rewritten.
const IDLE = -1, tag = job => (job & 0x3ffff) << 12;
function bands(job, I, U, kernel) {
  const n = U[C.BANDS], rows = U[C.ROWS], at = U[C.LIST] >> 2, nd = U[C.N];
  for (;;) {
    const t = Atomics.load(I, C.NEXT), b = t - tag(job);
    if (t === IDLE || b < 0 || b >= n) return;
    if (Atomics.compareExchange(I, C.NEXT, t, t + 1) !== t) continue;
    const y0 = b * rows, y1 = y0 + rows;
    for (let k = 0; k < nd; k++) {
      const D = U[at + k], d = D >> 2, a = Math.max(y0, I[d + 9]), z = Math.min(y1, I[d + 10]);
      if (a < z) kernel(U[d + 8])(D, a, z);
    }
    if (Atomics.add(I, C.DONE, 1) === n - 1) Atomics.notify(I, C.DONE);
  }
}
// A helper thread: never returns.
MPSoft.helper = memory => {
  const own = []; let I = new Int32Array(memory.buffer), U = new Uint32Array(memory.buffer), seen = 0;
  const kernel = id => own[id] ||= new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(memory.buffer).slice(U[C.KTAB + 2 * id], U[C.KTAB + 2 * id] + U[C.KTAB + 2 * id + 1])), { e: { m: memory } }).exports.draw;
  for (;;) {
    Atomics.wait(I, C.SEQ, seen);
    const s = Atomics.load(I, C.SEQ); if (s === seen) continue;
    seen = s;
    if (I.byteLength !== memory.buffer.byteLength) { I = new Int32Array(memory.buffer); U = new Uint32Array(memory.buffer); }
    bands(s, I, U, kernel);
  }
};
const add = Soft.prototype.addKernel;
Soft.prototype.addKernel = function (bytes, key) {
  const id = add.call(this, bytes, key), k = this.kernels[id];
  if (id >= MAXK) throw new Error('too many kernels');
  this.u32[C.KTAB + 2 * id] = k.p; this.u32[C.KTAB + 2 * id + 1] = k.n; return id;
};
Soft.prototype.raster = function (l) {
  const kernel = id => this.kernels[id].draw, I = this.i32, U = this.u32;
  let rows = 0; for (const D of l) rows = Math.max(rows, I[(D >> 2) + 10]);
  if (!this.o.threads || l.length < 2) { for (const D of l) kernel(U[(D >> 2) + 8])(D, I[(D >> 2) + 9], I[(D >> 2) + 10]); return; }
  const at = (this.listBuf ||= this.alloc(4 * 65536)); U.set(l, at >> 2);
  const per = Math.max(8, Math.ceil(rows / (4 * (this.o.threads + 1)))), n = Math.ceil(rows / per);
  const job = Atomics.load(I, C.SEQ) + 1 | 0;
  Atomics.store(I, C.NEXT, IDLE);
  U[C.ROWS] = per; U[C.LIST] = at; U[C.N] = l.length; U[C.BANDS] = n; Atomics.store(I, C.DONE, 0); Atomics.store(I, C.NEXT, tag(job));
  Atomics.store(I, C.SEQ, job); Atomics.notify(I, C.SEQ);
  bands(job, I, U, kernel);
  for (;;) { const d = Atomics.load(I, C.DONE); if (d >= n) break; Atomics.wait(I, C.DONE, d, 1); }
  Atomics.store(I, C.NEXT, IDLE);
};

// ---- the page: ?gpu=soft. Same place as startGpuWorker (web/gpu_worker.js); the threaded engine only (the heap must be shared) ------
const inWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
MPSoft.start = async (M, canvas, report, onFirst, onPacket) => {
  const q = new URLSearchParams(location.search), num = (k, d) => q.has(k) && Number.isFinite(+q.get(k)) ? +q.get(k) : d;
  const pace = new SharedArrayBuffer(16), P = new Int32Array(pace), url = document.querySelector('script[src$="soft.js"]').src;
  globalThis.RN_PACE = { worker: true, get shown() { return Atomics.load(P, 0); }, dropped: 0, repeats: 0 };
  const worker = new Worker(url), cores = navigator.hardwareConcurrency || 2, off = canvas.transferControlToOffscreen();
  await new Promise((ok, no) => {
    worker.onerror = e => { report('STOP soft.js: ' + (e.message || 'worker error')); no(new Error(e.message || 'soft worker')); };
    worker.onmessage = ({ data: d }) => {
      if (d.type === 'ready') ok();
      else if (d.type === 'log') report(d.text);
      else if (d.type === 'first') onFirst?.();
      else if (d.type === 'aspect') { canvas.gameW = d.w; canvas.gameH = d.h; }
      else if (d.type === 'packet') onPacket?.(d.pk, d.t, d.ms);
    };
    // Helpers: the game, its mixer and this renderer already want cores.
    worker.postMessage({ soft: 'render', scalar: !window.MP_SIMD, canvas: off, memory: M.wasmMemory || null, sab: M.HEAPU8.buffer, box: M._rn_gpu_mailbox() >>> 0, pace, url, origin: performance.timeOrigin,
      height: num('softres', 480), threads: Math.max(0, num('softthreads', Math.min(3, cores - 3))), texMax: num('softtex', 1024), fps: num('softfps', 60) }, [off]);
  });
};
async function renderLoop(d) {
  if (d.scalar) importScripts(new URL('wasm_scalar.js', d.url).href);
  const say = text => postMessage({ type: 'log', text }), box = d.box >>> 2, P = new Int32Array(d.pace);
  let u8, h, H, fh;
  const views = () => {      // ?grow=1: the game grows the memory, and views of the older buffer end where it ended
    const buf = d.memory ? d.memory.buffer : d.sab;
    if (u8?.buffer === buf) return;
    u8 = new Uint8Array(buf); h = new Uint32Array(buf); H = new Int32Array(buf); fh = new Float32Array(buf);
  };
  views();
  const DONE = box + 32, SHOWN = box + 33, READS = box + 34, RWAIT = box + 35, WWAIT = box + 3, SEQ = box + 1;
  const wake = w => { if (Atomics.load(H, WWAIT)) Atomics.notify(H, w, 1); };
  const S = new Soft({ height: d.height, texMax: d.texMax, threads: d.threads, log: say });
  for (let k = 0; k < d.threads; k++) new Worker(d.url).postMessage({ soft: 'helper', memory: S.memory });
  const ctx = d.canvas.getContext('2d', { alpha: false, desynchronized: false }), step = d.fps ? 1000 / d.fps : 0;
  let image = null, due = 0, first = true, gw = 0, frames = 0, busy = 0, mark = performance.now(), hold = null;
  const yields = [], ch = new MessageChannel(); ch.port1.onmessage = () => yields.shift()?.();
  const yieldTask = () => new Promise(f => { yields.push(f); ch.port2.postMessage(0); });
  const pk = { present: 0, draws: 0, passes: 1, clears: 0, kb: 0, texKb: 0, pipes: 0, shaders: 0, targets: 0, reads: 0 };
  const on = {
    clear: () => pk.clears++, texData: n => { pk.texKb += n >> 10; },
    present: (t, w, th) => {
      if (gw !== w * 65536 + th) { gw = w * 65536 + th; postMessage({ type: 'aspect', w, h: th }); }
      if (!image || image.width !== t.sw || image.height !== t.sh) { d.canvas.width = t.sw; d.canvas.height = t.sh; image = ctx.createImageData(t.sw, t.sh); say(`soft.js: drawing ${t.sw}x${t.sh} for a ${w}x${th} game, ${d.threads} helpers`); }
      S.show(t, image.data); hold = true; pk.present = 1;
    },
    read: (t, level, w, th, dst) => {                                   // a target or a texture level back to the game, at the game's size
      if (t) {
        const l = t.kind ? null : t.lv[Math.max(0, level - t.skip)], sw = l ? l.w : t.sw, sh = l ? l.h : t.sh, p = (l ? l.p : t.p) >> 2, s = l ? l.w + 2 : t.pitch >> 2;
        for (let y = 0; y < th; y++) { const r = p + Math.min(sh - 1, (y + 0.5) * sh / th | 0) * s; for (let x = 0; x < w; x++) h[(dst >>> 2) + w * y + x] = S.u32[r + Math.min(sw - 1, (x + 0.5) * sw / w | 0)]; }
      }
      pk.reads++; Atomics.add(H, READS, 1); wake(READS);
    },
  };
  postMessage({ type: 'ready' });
  for (;;) {
    const seq = Atomics.load(H, SEQ), done = Atomics.load(H, DONE);
    if (done === seq) {
      Atomics.store(H, RWAIT, 1); const w = Atomics.wait(H, SEQ, seq, 8); Atomics.store(H, RWAIT, 0);
      if (w === 'timed-out') await yieldTask();
      continue;
    }
    views();                               // after SEQ: a packet lies in memory that existed when it was sent
    const t0 = performance.now(), s = box + 64 + (done % 3) * 10, st = S.stats, dr = st.draws, kn = st.kernels;
    S.packet(u8, h, fh, h.subarray(s, s + 10), on);
    const ms = performance.now() - t0; busy += ms;
    pk.draws = st.draws - dr; pk.pipes = st.kernels - kn; pk.kb = (h[s + 3] + h[s + 5] + h[s + 7]) >> 10;
    postMessage({ type: 'packet', pk: { ...pk }, t: t0 + performance.timeOrigin - d.origin, ms }); for (const k in pk) pk[k] = 0;
    Atomics.store(H, DONE, done + 1); wake(DONE);
    if (!hold) continue;
    hold = null;
    // The frame clock: a present waits for its slot, so the game runs at the frame rate (it has no limiter of its own).
    let now = performance.now(); if (due - now > 0.2) { Atomics.wait(P, 3, 0, due - now); now = performance.now(); }
    due = now - due > step ? now + step : due + step;
    ctx.putImageData(image, 0, 0);
    Atomics.add(H, SHOWN, 1); wake(SHOWN); Atomics.add(P, 0, 1);
    if (first) { first = false; postMessage({ type: 'first' }); }
    if (++frames === 300) {
      now = performance.now(); say(`soft.js: ${(300000 / (now - mark)).toFixed(1)} fps, renderer busy ${(busy / 300).toFixed(2)} ms a frame (vertices ${(st.vsMs / 300).toFixed(2)}, pixels ${(st.rasterMs / 300).toFixed(2)}), ${st.draws / 300 | 0} draws, ${st.tris / 300 | 0} triangles, ${st.kernels} kernels in ${st.genMs.toFixed(0)} ms, memory ${S.top >> 20} MB`);
      mark = now; frames = busy = 0; st.vsMs = st.rasterMs = st.draws = st.tris = 0;
    }
    await yieldTask();                                                   // the canvas reaches the screen when this worker returns to its loop
  }
}
if (inWorker) self.onmessage = ({ data: d }) => {
  if (d?.soft === 'helper') { MPSoft.helper(d.memory); return; }
  if (d?.soft === 'render') renderLoop(d).catch(e => postMessage({ type: 'log', text: 'STOP soft.js: ' + (e?.stack || e) }));
};
})();
