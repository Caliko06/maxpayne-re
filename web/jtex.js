// JPEG coefficients (host/jcoef.h) -> a BC7 texture with its whole mip chain, all on the GPU: IDCT + colour, 2x2 box mips, BC7 mode 6.
// No pixel is decoded on the CPU or crosses to the GPU process, and the texture stays at 1 byte per texel instead of 4.
// pack() does the same for a texture that is already there as RGBA8. onBlocks(buffer, levels): a copy of the finished blocks to map and keep, every
// level at .off with rows of .row bytes: after a GPU loss they go back up as they are (web/gpu.js keepBlocks).
'use strict';
(() => {
const DECODE = `
struct U { size: vec2u, bw: u32, ac: u32 };
@group(0) @binding(0) var<storage, read> P: array<u32>;
@group(0) @binding(1) var<uniform> u: U;
@group(0) @binding(2) var dst: texture_storage_2d<rgba8unorm, write>;
fn sx(v: u32, n: u32) -> f32 { return f32(i32(v << (32u - n)) >> (32u - n)); }
fn basis(x: u32, k: u32) -> f32 { return select(cos(f32((2u * x + 1u) * k) * 0.19634954084936207), 0.7071067811865476, k == 0u) * 0.5; }
var<workgroup> B: array<f32, 64>;
fn half(i: u32) -> u32 { return (P[u.ac + (i >> 1u)] >> ((i & 1u) * 16u)) & 0xffffu; }
@compute @workgroup_size(8, 8) fn main(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) l: vec3u, @builtin(local_invocation_index) li: u32) {
  B[li] = basis(l.x, l.y);
  workgroupBarrier();
  let r = 200u + 2u * (g.y * u.bw + g.x);
  let w0 = P[r]; let w1 = P[r + 1u];
  var c = vec3f(sx((w0 >> 28u) | ((w1 & 255u) << 4u), 12u) * f32(P[8]), sx((w1 >> 8u) & 4095u, 12u) * f32(P[72]), sx(w1 >> 20u, 12u) * f32(P[136])) * 0.125;
  var i = w0 & 0xfffffffu; let e = P[r + 2u] & 0xfffffffu;
  while (i < e) {
    let h = half(i); i++;
    var v = sx(h & 255u, 8u);
    if ((h & 255u) == 128u) { v = sx(half(i), 16u); i++; }
    let n = (h >> 8u) & 63u; let k = h >> 14u;
    c[k] += v * f32(P[8u + 64u * k + n]) * B[(n & 7u) * 8u + l.x] * B[(n >> 3u) * 8u + l.y];
  }
  let y = clamp(floor(c + 128.5), vec3f(0), vec3f(255));
  let cb = y.y - 128.0; let cr = y.z - 128.0;
  let rgb = vec3f(y.x + floor(1.402 * cr + 0.5), y.x + floor(-0.344136 * cb - 0.714136 * cr + 0.5), y.x + floor(1.772 * cb + 0.5));
  let p = g.xy * 8u + l.xy;
  if (all(p < u.size)) { textureStore(dst, p, vec4f(clamp(rgb, vec3f(0), vec3f(255)) / 255.0, 1.0)); }
}`;
const MIP = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: vec4u;
@group(0) @binding(2) var dst: texture_storage_2d<rgba8unorm, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let d = max(u.xy / 2u, vec2u(1u)); if (any(g.xy >= d)) { return; }
  let s = min(u.xy - 1u, vec2u(1u)); let p = g.xy * (s + 1u);
  let t = textureLoad(src, p, 0) + textureLoad(src, p + vec2u(s.x, 0u), 0) + textureLoad(src, p + vec2u(0u, s.y), 0) + textureLoad(src, p + s, 0);
  textureStore(dst, g.xy, floor((round(t * 255.0) + 2.0) / 4.0) / 255.0);
}`;
// The game's grey -> alpha (e2mfc 0x10120e20): b.rgb of the second picture becomes the alpha of the first.
const ALPHA = `
@group(0) @binding(0) var a: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: vec4u;
@group(0) @binding(2) var dst: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var b: texture_2d<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= u.xy)) { return; }
  let v = round(dot(round(textureLoad(b, g.xy, 0).rgb * 255.0), vec3f(0.3, 0.59, 0.11)));
  textureStore(dst, g.xy, vec4f(textureLoad(a, g.xy, 0).rgb, clamp(v, 0.0, 255.0) / 255.0));
}`;
const BC7 = `
struct U { size: vec2u, off: u32, stride: u32 };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: U;
@group(0) @binding(2) var<storage, read_write> O: array<u32>;
@group(0) @binding(3) var<storage, read_write> E: array<atomic<u32>>;                                       // [0] squared error a texel, summed over the blocks of level 0
const W = array<f32, 16>(0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64);
var<private> px: array<vec4f, 16>;
var<private> ix: array<u32, 16>;
var<private> o: array<u32, 4>;
struct Fit { err: f32, q0: vec4f, q1: vec4f, p: vec2f };
var<private> best: Fit;
fn put(at: u32, v: u32) { let k = at >> 5u; let s = at & 31u; o[k] |= v << s; if (s > 25u && k < 3u) { o[k + 1u] |= v >> (32u - s); } }
fn fit(e0: vec4f, e1: vec4f, p: vec2f) {                                                                  // 7 bits + one p bit per end
  let q0 = clamp(round((e0 - p.x) * 0.5), vec4f(0), vec4f(127)); let q1 = clamp(round((e1 - p.y) * 0.5), vec4f(0), vec4f(127));
  let a = q0 * 2.0 + p.x; let d = q1 * 2.0 + p.y - a; let dd = max(dot(d, d), 1e-6);
  var t: array<u32, 16>; var err = 0.0;
  for (var i = 0u; i < 16u; i++) {
    let k = u32(clamp(round(dot(px[i] - a, d) / dd * 15.0), 0.0, 15.0)); t[i] = k;
    let c = floor(((64.0 - W[k]) * a + W[k] * (a + d) + 32.0) / 64.0) - px[i]; err += dot(c, c);
    if (px[i].w == 0.0 && c.w != 0.0) { err += 200.0; }                                                    // a clear texel stays clear: the game may test for it
  }
  if (err < best.err) { best = Fit(err, q0, q1, p); ix = t; }
}
fn fits(e0: vec4f, e1: vec4f, solid: bool) {                                                             // solid: alpha 255 stays exact, so p = 1
  fit(e0, e1, vec2f(1)); if (!solid) { fit(e0, e1, vec2f(0)); fit(e0, e1, vec2f(0, 1)); fit(e0, e1, vec2f(1, 0)); }
}
// Mode 5: colour and alpha each on a line of their own, four steps. For a cut-out's edge, where they do not change together. True: it was the better one.
const V = vec4f(0, 21, 43, 64);
fn seven(e: vec3f) -> vec3f { return clamp(round(e * 127.0 / 255.0), vec3f(0), vec3f(127)); }
fn eight(q: vec3f) -> vec3f { return q * 2.0 + floor(q / 64.0); }
fn split(m: vec4f, C: mat4x4f, at: u32) -> bool {
  var ax = C[0].xyz; if (C[1].y > C[0].x) { ax = C[1].xyz; } if (C[2].z > max(C[0].x, C[1].y)) { ax = C[2].xyz; }
  let M = mat3x3f(C[0].xyz, C[1].xyz, C[2].xyz);
  for (var k = 0; k < 4; k++) { let n = M * ax; let r = abs(n); ax = n / max(max(r.x, max(r.y, r.z)), 1e-6); }
  let l2 = dot(ax, ax); if (l2 > 0.0) { ax /= sqrt(l2); }
  var lo = 1e9; var hi = -1e9; var a0 = 255.0; var a1 = 0.0;
  for (var i = 0u; i < 16u; i++) { let t = dot(px[i].xyz - m.xyz, ax); lo = min(lo, t); hi = max(hi, t); a0 = min(a0, px[i].w); a1 = max(a1, px[i].w); }
  var e0 = m.xyz + ax * lo; var e1 = m.xyz + ax * hi;
  var ce = 1e30; var c0 = vec3f(0); var c1 = vec3f(0); var ci: array<u32, 16>; var ae = 0.0; var ai: array<u32, 16>;
  for (var pass_ = 0; pass_ < 3; pass_++) {
    let q0 = seven(e0); let q1 = seven(e1); let a = eight(q0); let d = eight(q1) - a; let dd = max(dot(d, d), 1e-6);
    var err = 0.0; var t: array<u32, 16>; var aa = 0.0; var ab = 0.0; var bb = 0.0; var ra = vec3f(0); var rb = vec3f(0);
    for (var i = 0u; i < 16u; i++) {
      let k = u32(clamp(round(dot(px[i].xyz - a, d) / dd * 3.0), 0.0, 3.0)); t[i] = k;
      let c = floor(((64.0 - V[k]) * a + V[k] * (a + d) + 32.0) / 64.0) - px[i].xyz; err += dot(c, c);
      let w = V[k] / 64.0; let v = 1.0 - w; aa += v * v; ab += v * w; bb += w * w; ra += v * px[i].xyz; rb += w * px[i].xyz;
    }
    if (err < ce) { ce = err; c0 = q0; c1 = q1; ci = t; }
    let det = aa * bb - ab * ab; if (det < 1e-3) { break; }
    e0 = (ra * bb - rb * ab) / det; e1 = (rb * aa - ra * ab) / det;
  }
  for (var i = 0u; i < 16u; i++) {                                                                       // the ends are the block's own least and most: 0 and 255 stay exact
    let k = u32(clamp(round((px[i].w - a0) / max(a1 - a0, 1.0) * 3.0), 0.0, 3.0)); ai[i] = k;
    let c = floor(((64.0 - V[k]) * a0 + V[k] * a1 + 32.0) / 64.0) - px[i].w; ae += c * c;
  }
  if (ce + ae >= best.err) { return false; }
  if (u.off == 0u) { atomicSub(&E[0], u32(min(best.err / 16.0, 4000.0))); atomicAdd(&E[0], u32(min((ce + ae) / 16.0, 4000.0))); }
  if (ci[0] > 1u) { let t = c0; c0 = c1; c1 = t; for (var i = 0u; i < 16u; i++) { ci[i] = 3u - ci[i]; } }
  if (ai[0] > 1u) { let t = a0; a0 = a1; a1 = t; for (var i = 0u; i < 16u; i++) { ai[i] = 3u - ai[i]; } }
  o[0] = 32u;
  for (var c = 0u; c < 3u; c++) { put(8u + 14u * c, u32(c0[c])); put(15u + 14u * c, u32(c1[c])); }
  put(50u, u32(a0)); put(58u, u32(a1)); put(66u, ci[0]); put(97u, ai[0]);
  for (var i = 1u; i < 16u; i++) { put(65u + 2u * i, ci[i]); put(96u + 2u * i, ai[i]); }
  for (var i = 0u; i < 4u; i++) { O[at + i] = o[i]; }
  return true;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let nb = (u.size + 3u) / 4u; if (any(g.xy >= nb)) { return; }
  var m = vec4f(0); var solid = true;
  for (var i = 0u; i < 16u; i++) { px[i] = round(textureLoad(src, min(g.xy * 4u + vec2u(i & 3u, i >> 2u), u.size - 1u), 0) * 255.0); m += px[i]; solid = solid && px[i].w == 255.0; }
  m /= 16.0;
  var C = mat4x4f();
  for (var i = 0u; i < 16u; i++) { let d = px[i] - m; C += mat4x4f(d * d.x, d * d.y, d * d.z, d * d.w); }
  var ax = C[0]; var top = C[0].x; for (var c = 1; c < 4; c++) { if (C[c][c] > top) { top = C[c][c]; ax = C[c]; } }
  for (var k = 0; k < 4; k++) { let n = C * ax; let r = abs(n); ax = n / max(max(max(r.x, r.y), max(r.z, r.w)), 1e-6); }
  let l2 = dot(ax, ax); if (l2 > 0.0) { ax /= sqrt(l2); }
  var lo = 1e9; var hi = -1e9;
  for (var i = 0u; i < 16u; i++) { let t = dot(px[i] - m, ax); lo = min(lo, t); hi = max(hi, t); }
  best.err = 1e30;
  fits(m + ax * lo, m + ax * hi, solid);
  for (var pass_ = 0; pass_ < 2; pass_++) {                                                              // least squares on the indices found
    var aa = 0.0; var ab = 0.0; var bb = 0.0; var ra = vec4f(0); var rb = vec4f(0);
    for (var i = 0u; i < 16u; i++) { let w = W[ix[i]] / 64.0; let v = 1.0 - w; aa += v * v; ab += v * w; bb += w * w; ra += v * px[i]; rb += w * px[i]; }
    let det = aa * bb - ab * ab; if (det < 1e-3) { break; }
    fits((ra * bb - rb * ab) / det, (rb * aa - ra * ab) / det, solid);
  }
  if (u.off == 0u) { atomicAdd(&E[0], u32(min(best.err / 16.0, 4000.0))); }
  let at = u.off + g.y * u.stride + g.x * 4u;
  if (!solid) { if (split(m, C, at)) { return; } }
  var q0 = best.q0; var q1 = best.q1; var p = best.p;
  if (ix[0] > 7u) { let t = q0; q0 = q1; q1 = t; p = p.yx; for (var i = 0u; i < 16u; i++) { ix[i] = 15u - ix[i]; } }
  o[0] = 64u;
  for (var c = 0u; c < 4u; c++) { put(7u + 14u * c, u32(q0[c])); put(14u + 14u * c, u32(q1[c])); }
  put(63u, u32(p.x)); put(64u, u32(p.y)); put(65u, ix[0]);
  for (var i = 1u; i < 16u; i++) { put(64u + 4u * i, ix[i]); }
  for (var i = 0u; i < 4u; i++) { O[at + i] = o[i]; }
}`;
// The blocks above (modes 6 and 5) back to BGRA8 on the CPU: for WebGL 2 after a GPU loss, and when the game reads or rewrites a texture.
globalThis.bc7Pixels = function (d, W, H) {
  const X = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64], X4 = [0, 21, 43, 64], bw = W + 3 >> 2, bh = H + 3 >> 2;
  if (d.byteOffset & 3) d = d.slice();
  const s = new Uint32Array(d.buffer, d.byteOffset, bw * bh * 4), out = new Uint32Array(W * H), pal = new Uint32Array(16);
  for (let b = 0, i = 0; b < bh; b++) for (let a = 0; a < bw; a++, i += 4) {
    const w0 = s[i], w1 = s[i + 1], w2 = s[i + 2], w3 = s[i + 3], p = w1 >>> 31, q = w2 & 1;
    if ((w0 & 63) === 32) {                  // mode 5
      const x8 = v => (v &= 127, v << 1 | v >>> 6), r0 = x8(w0 >>> 8), r1 = x8(w0 >>> 15), g0 = x8(w0 >>> 22), g1 = x8(w0 >>> 29 | w1 << 3), b0 = x8(w1 >>> 4), b1 = x8(w1 >>> 11), a0 = w1 >>> 18 & 255, a1 = (w1 >>> 26 | w2 << 6) & 255;
      for (let y = 0; y < 4 && 4 * b + y < H; y++) for (let x = 0; x < 4 && 4 * a + x < W; x++) {
        const n = 4 * y + x, c = n ? (n < 16 && 65 + 2 * n < 96 ? w2 >>> 1 + 2 * n : w3) & 3 : w2 >>> 2 & 1, e = n ? w3 >>> 2 * n & 3 : w3 >>> 1 & 1, v = X4[n === 15 ? (w2 >>> 31 | w3 << 1) & 3 : c], u = 64 - v, z = X4[e];
        out[(4 * b + y) * W + 4 * a + x] = (b0 * u + b1 * v + 32 >> 6) | (g0 * u + g1 * v + 32 >> 6) << 8 | (r0 * u + r1 * v + 32 >> 6) << 16 | (a0 * (64 - z) + a1 * z + 32 >> 6) << 24;
      }
      continue;
    }
    if ((w0 & 127) !== 64) throw new Error('bc7Pixels: not a mode 5 or 6 block');
    const r0 = (w0 >>> 7 & 127) * 2 + p, r1 = (w0 >>> 14 & 127) * 2 + q, g0 = (w0 >>> 21 & 127) * 2 + p, g1 = ((w0 >>> 28 | w1 << 4) & 127) * 2 + q;
    const b0 = (w1 >>> 3 & 127) * 2 + p, b1 = (w1 >>> 10 & 127) * 2 + q, a0 = (w1 >>> 17 & 127) * 2 + p, a1 = (w1 >>> 24 & 127) * 2 + q;
    for (let k = 0; k < 16; k++) { const v = X[k], u = 64 - v; pal[k] = (b0 * u + b1 * v + 32 >> 6) | (g0 * u + g1 * v + 32 >> 6) << 8 | (r0 * u + r1 * v + 32 >> 6) << 16 | (a0 * u + a1 * v + 32 >> 6) << 24; }
    for (let y = 0; y < 4 && 4 * b + y < H; y++) for (let x = 0; x < 4 && 4 * a + x < W; x++) {
      const n = 4 * y + x, ix = n ? (n < 8 ? w2 : w3) >>> (4 * n & 31) & 15 : w2 >>> 1 & 7;
      out[(4 * b + y) * W + 4 * a + x] = pal[ix];
    }
  }
  return new Uint8Array(out.buffer);
};
globalThis.createJtex = function (device) {
  const S = GPUShaderStage.COMPUTE, T = GPUTextureUsage, BU = GPUBufferUsage;
  const pipe = (code, first, last, more = []) => { const module = device.createShaderModule({ code });
    const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: S, ...first }, { binding: 1, visibility: S, buffer: { type: 'uniform' } }, { binding: 2, visibility: S, ...last }, ...more] });
    return { bgl, p: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }), compute: { module, entryPoint: 'main' } }) }; };
  const wr = { storageTexture: { format: 'rgba8unorm', access: 'write-only' } }, rd = { texture: { sampleType: 'unfilterable-float' } };
  const dec = pipe(DECODE, { buffer: { type: 'read-only-storage' } }, wr), mip = pipe(MIP, rd, wr), enc = pipe(BC7, rd, { buffer: { type: 'storage' } }, [{ binding: 3, visibility: S, buffer: { type: 'storage' } }]);
  const sum = device.createBuffer({ size: 16, usage: BU.STORAGE | BU.COPY_SRC | BU.COPY_DST });
  const mix = pipe(ALPHA, rd, wr, [{ binding: 3, visibility: S, ...rd }]);
  let tmp = null, out = null, inp = [], outSize = 0, side = [];      // side: colour and alpha of a picture that has both, before they are one
  const half = (n, l) => Math.max(1, n >> l), up4 = n => n + 3 & ~3;
  const go = (p, k, a, uni, at, b, x, y, more = []) => { p.setPipeline(k.p); p.setBindGroup(0, device.createBindGroup({ layout: k.bgl, entries: [{ binding: 0, resource: a }, { binding: 1, resource: { buffer: uni, offset: 256 * at, size: 16 } }, { binding: 2, resource: b }, ...more] })); p.dispatchWorkgroups(x, y); };
  // The encoder's part of both: views[l] -> a BC7 texture of W x H. before(pass, uniforms) fills the views first.
  function encode(W, H, levels, views, head, before, onBlocks) {      // onBlocks.from: the blocks from that level on come too, not only their error
    const lv = []; let off = 0;
    for (let l = 0; l < levels; l++) { const w = half(W, l), h = half(H, l), row = Math.ceil(up4(w) * 4 / 256) * 256, rows = up4(h) / 4; lv.push({ w, h, row, rows, off }); off += row * rows; }
    if (off > outSize) { out?.destroy(); out = device.createBuffer({ size: outSize = off, usage: BU.STORAGE | BU.COPY_SRC }); }
    const uni = device.createBuffer({ size: 256 * (2 * levels + 1), usage: BU.UNIFORM, mappedAtCreation: true }), U = new Uint32Array(uni.getMappedRange());
    U.set(head);
    lv.forEach((m, l) => { U.set([m.w, m.h], 64 * (2 * l + 1)); U.set([m.w, m.h, m.off / 4, m.row / 4], 64 * (2 * l + 2)); });
    uni.unmap();
    const tex = device.createTexture({ size: [W, H], mipLevelCount: levels, format: 'bc7-rgba-unorm', usage: T.TEXTURE_BINDING | T.COPY_DST | T.COPY_SRC });
    const e = device.createCommandEncoder(); e.clearBuffer(sum); const p = e.beginComputePass();
    before?.(p, uni);
    lv.forEach((m, l) => go(p, enc, views[l], uni, 2 * l + 2, { buffer: out }, Math.ceil(m.w / 32), Math.ceil(m.h / 32), [{ binding: 3, resource: { buffer: sum } }]));
    p.end();
    lv.forEach((m, l) => e.copyBufferToTexture({ buffer: out, offset: m.off, bytesPerRow: m.row }, { texture: tex, mipLevel: l }, [up4(m.w), up4(m.h)]));
    const from = Math.min(onBlocks?.from ?? levels, levels), base = from < levels ? lv[from].off : off, n = off - base, back = onBlocks && device.createBuffer({ size: n + 16, usage: BU.MAP_READ | BU.COPY_DST });
    if (n) e.copyBufferToBuffer(out, base, back, 0, n);
    if (back) e.copyBufferToBuffer(sum, 0, back, n, 16);
    device.queue.submit([e.finish()]); uni.destroy();
    if (back) onBlocks(back, lv.slice(from).map(m => ({ ...m, off: m.off - base })), n, up4(W) * up4(H) / 16);        // at n: the encoder's own squared error a texel, summed over the blocks of level 0
    return tex;
  }
  const RGBA = T.TEXTURE_BINDING | T.STORAGE_BINDING | T.COPY_SRC | T.COPY_DST | T.RENDER_ATTACHMENT;
  function room(W, H) {
    if (tmp && tmp.width >= W && tmp.height >= H) return;
    const w = Math.max(W, tmp?.width || 0), h = Math.max(H, tmp?.height || 0); tmp?.destroy();
    tmp = device.createTexture({ size: [w, h], mipLevelCount: 32 - Math.clz32(Math.max(w, h)), format: 'rgba8unorm', usage: RGBA });
    tmp.v = Array.from({ length: tmp.mipLevelCount }, (_, l) => tmp.createView({ baseMipLevel: l, mipLevelCount: 1 }));
  }
  function sides(W, H) {
    if (side[0]?.width >= W && side[0].height >= H) return;
    const size = [Math.max(W, side[0]?.width || 0), Math.max(H, side[0]?.height || 0)]; for (const t of side) t.destroy();
    side = [0, 1].map(() => { const t = device.createTexture({ size, format: 'rgba8unorm', usage: RGBA }); t.v = [t.createView()]; return t; });
  }
  const mips = (p, uni, W, H, levels) => { for (let l = 0; l + 1 < levels; l++) go(p, mip, tmp.v[l], uni, 2 * l + 1, tmp.v[l + 1], Math.ceil(half(W, l + 1) / 8), Math.ceil(half(H, l + 1) / 8)); };
  const merge = (p, uni, W, H) => go(p, mix, side[0].v[0], uni, 1, tmp.v[0], Math.ceil(W / 8), Math.ceil(H / 8), [{ binding: 3, resource: side[1].v[0] }]);
  // One picture. files: Uint32Arrays of host/jcoef.h, colour and maybe alpha (views on shared memory are fine). Returns the BC7 texture, submitted.
  function put(files, levels, onBlocks) {
    if (!Array.isArray(files)) files = [files];
    const [W, H, bw, bh] = files[0], two = files.length > 1;
    room(W, H); if (two) sides(W, H);
    files.forEach((words, k) => {
      if (!(inp[k]?.size >= words.byteLength)) { inp[k]?.destroy(); inp[k] = device.createBuffer({ size: Math.max(words.byteLength, 4 << 20), usage: BU.STORAGE | BU.COPY_DST }); }
      device.queue.writeBuffer(inp[k], 0, words);
    });
    const uniA = two && device.createBuffer({ size: 16, usage: BU.UNIFORM | BU.COPY_DST });
    if (two) device.queue.writeBuffer(uniA, 0, new Uint32Array([W, H, files[1][2], files[1][4]]));
    const tex = encode(W, H, levels, tmp.v, [W, H, bw, files[0][4]], (p, uni) => {
      go(p, dec, { buffer: inp[0] }, uni, 0, two ? side[0].v[0] : tmp.v[0], bw, bh);
      if (two) { go(p, dec, { buffer: inp[1] }, uniA, 0, side[1].v[0], bw, bh); merge(p, uni, W, H); }
      mips(p, uni, W, H, levels);
    }, onBlocks);
    if (two) uniA.destroy();
    return tex;
  }
  // The same from decoded pictures (ImageBitmap): after a GPU loss and in a woken world.
  function put2(pics, levels, onBlocks) {
    const W = pics[0].width, H = pics[0].height, two = pics.length > 1;
    room(W, H); if (two) sides(W, H);
    pics.forEach((source, k) => device.queue.copyExternalImageToTexture({ source }, { texture: two ? side[k] : tmp }, [W, H]));
    return encode(W, H, levels, tmp.v, [0], (p, uni) => { if (two) merge(p, uni, W, H); mips(p, uni, W, H, levels); }, onBlocks);
  }
  const pack = (tex, onBlocks) => encode(tex.width, tex.height, tex.mipLevelCount, Array.from({ length: tex.mipLevelCount }, (_, l) => tex.createView({ baseMipLevel: l, mipLevelCount: 1 })), [0], null, onBlocks);
  return { put, put2, pack, get temp() { return tmp; }, trim() { for (const x of [tmp, out, ...inp, ...side]) x?.destroy(); tmp = out = null; inp = []; side = []; outSize = 0; } };
};
})();
