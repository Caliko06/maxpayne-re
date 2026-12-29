// Replays packets recorded by tools/soft_capture.mjs through the software renderer (web/soft.js), with no game and no browser.
// Usage: node tools/soft_replay.mjs <file.pkt> [--h 720,480,360] [--png out.png] [--bench n] [--census] [--ref ref.bgra] [--threads n]
//   --bench s  draws the last frame for s seconds per size (after 1.5 s of warm-up) and prints ms per frame
//   --ref      raw BGRA of the same target from WebGPU (tools/soft_ref.mjs): prints the pixel difference, writes <png>.diff.png
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { parseArgs } from 'node:util';
import { cpus, loadavg } from 'node:os';
import { Worker } from 'node:worker_threads';
import '../web/soft.js';
const { values: o, positionals: [file] } = parseArgs({ allowPositionals: true, options: { h: { type: 'string', default: '0' }, png: { type: 'string' }, bench: { type: 'string' }, census: { type: 'boolean' },
  ref: { type: 'string' }, threads: { type: 'string', default: '0' }, texmax: { type: 'string', default: '1024' } } });
export function png(path, rgba, w, h) {
  const raw = Buffer.alloc((4 * w + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(rgba.buffer, rgba.byteOffset + 4 * w * y, 4 * w).copy(raw, (4 * w + 1) * y + 1);
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const hd = Buffer.alloc(13); hd.writeUInt32BE(w); hd.writeUInt32BE(h, 4); hd[8] = 8; hd[9] = 6;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', hd), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
// A packet file: per packet 8 header words (magic, full, n command words, bytes of vtx, idx, uni, blob, present), then the parts.
const raw = readFileSync(file), heap = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)), h = new Uint32Array(heap.buffer, 0, heap.length >> 2), fh = new Float32Array(heap.buffer, 0, heap.length >> 2);
const packets = [];
for (let p = 0; p < h.length;) {
  if (h[p] !== 0x4d504b54) throw new Error('bad packet at ' + 4 * p);
  const [, full, n, v, x, u, b, present] = h.subarray(p, p + 8), cmd = 4 * (p + 8), vtx = cmd + 4 * n, idx = vtx + v, uni = idx + x, blob = uni + u;
  packets.push({ full, present: full && present, d: [cmd, n, vtx, v, idx, x, uni, u, blob, b] }); p = (blob + b) >> 2;
}
const lastPresent = packets.findLastIndex(p => p.present), before = packets.slice(0, lastPresent).findLastIndex(p => p.present);
const first = packets.findIndex((p, i) => i > before && p.full);   // the last frame's first packet: earlier ones only create resources
if (o.census) {
  const S = new MPSoft.Soft(), seen = new Map();
  for (const p of packets) S.packet(heap, h, fh, p.d);
  for (const p of packets.slice(first, lastPresent + 1)) for (let i = p.d[0] >> 2, e = i + p.d[1]; i < e; i += 1 + (h[i] >>> 8)) if ((h[i] & 255) === 4) {
    const a = i + 1, t = [0, 1, 2, 3].filter(k => h[a + 27 + 7 * k]).map(k => { const s = a + 27 + 7 * k, x = S.tex.get(h[s]); return `[${x ? x.kind ? 'RT' : x.w + 'x' + x.h + '/' + x.levels : 'none'} addr ${h[s + 1]}${h[s + 2]} mag ${h[s + 3]} min ${h[s + 4]} mip ${h[s + 5]}]`; });
    const k = `vs${h[a + 7]} ps${h[a + 8]} topo${h[a]} z${h[a + 18]}${h[a + 19]}f${h[a + 20]} cull${h[a + 21]} blend ${h[a + 22] ? [h[a + 23], h[a + 24], h[a + 25]] : '-'} cw${h[a + 26]} alpha ${h[(p.d[6] + h[a + 5] >> 2) + 376]} fog ${h[(p.d[6] + h[a + 5] >> 2) + 377]} rt${h[a + 10]} ${t.join(' ')}`;
    const q = seen.get(k) || { n: 0, idx: 0 }; q.n++; q.idx += h[a + 2] || h[a + 1]; seen.set(k, q);
  }
  for (const [k, q] of seen) console.log(`${q.n}x ${q.idx} idx  ${k}`);
  const used = new Set([...seen.keys()].flatMap(k => [/vs(\d+)/.exec(k)[1], /ps(\d+)/.exec(k)[1]]));
  for (const id of used) { const sh = S.shaders.get(+id); console.log(`--- ${sh.ps ? 'ps' : 'vs'}${id}`); if (sh.ps || sh.ins.length < 60) for (const l of MPSoft.disasm(sh)) console.log('  ' + l); else console.log(`  ${sh.ins.length} instructions`); }
  console.log(`stats ${JSON.stringify(S.stats)}`);
}
for (const height of o.h.split(',').map(Number)) {
  const S = new MPSoft.Soft({ height, texMax: +o.texmax, threads: +o.threads }); let shown = null;
  const help = [...Array(+o.threads)].map(() => new Worker(`const { workerData: w } = require('worker_threads'); import(w.url).then(() => globalThis.MPSoft.helper(w.memory));`, { eval: true, workerData: { url: new URL('../web/soft.js', import.meta.url).href, memory: S.memory } }));
  const on = { present: t => { shown = t; } }, t0 = performance.now();
  for (const p of packets.slice(0, lastPresent + 1)) S.packet(heap, h, fh, p.d, on);
  // The last frame again, as soft_ref.mjs does: some levels clear only a portal's rectangle of depth and rely on the previous frame's last clear.
  for (const p of packets.slice(first, lastPresent + 1)) S.packet(heap, h, fh, p.d, on);
  const t = shown, name = `${t.sw}x${t.sh}`, px = new Uint8ClampedArray(4 * t.sw * t.sh);
  S.show(t, px);
  console.log(`${file.split('/').pop()} ${name}: replay ${(performance.now() - t0).toFixed(0)} ms, ${packets.length} packets, memory ${(S.top / 1048576).toFixed(0)} MB, ${S.stats.kernels} kernels in ${S.stats.genMs.toFixed(0)} ms`);
  if (o.png) png(o.png.replace('.png', height ? `.${height}.png` : '.png'), px, t.sw, t.sh);
  const ref = o.ref && readFileSync(o.ref);
  if (ref && ref.length === px.length) {                                // only the game's own size has a reference
    const mine = S.u8.slice(t.p, t.p + t.pitch * t.sh), diff = new Uint8ClampedArray(px.length); let sum = 0, big = 0, mid = 0, lit = 0;
    for (let y = 0; y < t.sh; y++) for (let x = 0; x < t.sw; x++) {
      let m = 0; for (let c = 0; c < 3; c++) { const e = Math.abs(mine[t.pitch * y + 4 * x + c] - ref[4 * (t.sw * y + x) + c]); sum += e; m = Math.max(m, e); lit += ref[4 * (t.sw * y + x) + c]; }
      if (m > 32) big++; if (m > 8) mid++; diff.fill(Math.min(255, 4 * m), 4 * (t.sw * y + x), 4 * (t.sw * y + x) + 3); diff[4 * (t.sw * y + x) + 3] = 255;
    }
    const n = t.sw * t.sh; console.log(`  against WebGPU: mean error ${(sum / n / 3).toFixed(2)} / 255, ${(100 * mid / n).toFixed(2)}% of pixels off by more than 8, ${(100 * big / n).toFixed(2)}% by more than 32 (reference brightness ${(lit / n / 3).toFixed(1)})`);
    if (o.png) png(o.png.replace('.png', '.diff.png'), diff, t.sw, t.sh);
  }
  if (o.bench) {
    const frame = () => { for (const p of packets.slice(first, lastPresent + 1)) S.packet(heap, h, fh, p.d, on); }, ms = [], cpu = () => { const c = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage(); return (c.user + c.system) / 1000; };
    const until = performance.now() + 1500; while (performance.now() < until) frame();              // let V8 finish optimising the kernels
    Object.assign(S.stats, { vsMs: 0, rasterMs: 0, tris: 0, draws: 0 });
    const stop = performance.now() + 1000 * o.bench;
    const c0 = cpu();
    while (performance.now() < stop) { const t1 = performance.now(); frame(); S.show(t, px); ms.push(performance.now() - t1); }
    const n = ms.length; ms.sort((a, b) => a - b); const st = S.stats;
    console.log(`  ${name}, ${o.threads} helpers: best ${ms[0].toFixed(2)}, CPU ${((cpu() - c0) / n).toFixed(2)}, p50 ${ms[n >> 1].toFixed(2)} ms, p95 ${ms[n * .95 | 0].toFixed(2)} ms (vertices ${(st.vsMs / n).toFixed(2)}, pixels ${(st.rasterMs / n).toFixed(2)}), ${st.draws / n} draws, ${st.tris / n | 0} triangles; ${cpus()[0].model}, load ${loadavg()[0].toFixed(1)}`);
  }
  for (const w of help) await w.terminate();
}
