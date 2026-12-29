// web/midframe.js against the truth: node tools/mid/offline.mjs <file.pkt> <out prefix> [height=480] [gap=2] [s] [worst=1]
// From a recording of a 60-step run (tools/soft_capture.mjs) it takes packets k and k+gap as two steps, builds the picture between them and
// AHEAD=1: the picture half a step past B, for a refresh whose packet is late, against the real one there; "held" is then B again.
// compares it with the packet the game really computed there. KEEP=<k>: the pictures of that frame instead of the worst. "held" is what a screen shows without it. Pictures of the worst frame: <prefix>.*.png
import '../../web/soft.js';
import '../../web/midframe.js';
import { load, png } from './pkt.mjs';
const [file, out, H = 480, G = 2] = process.argv.slice(2), gap = +G, ahead = !!process.env.AHEAD, truth = ahead ? gap * 1.5 : gap / 2;
const { heap, h, fh, res, frames } = load(file);
const S = new MPSoft.Soft({ height: +H, texMax: 512, threads: 0 }); let shown;
const on = { present: t => { shown = t; } };
for (const p of res) S.packet(heap, h, fh, p, on);
const draw = f => { for (const p of f) S.packet(heap, h, fh, p, on); const px = new Uint8ClampedArray(4 * shown.sw * shown.sh); S.show(shown, px); return px; };
const err = (a, b) => { let big = 0; for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 24) big++; return 400 * big / a.length; };
const pkt = p => ({ cmd: p[0], ncmd: p[1], vtx: p[2], idx: p[4], uni: p[6] });
const rows = []; let worst = null, ms = [0, 0];
for (let k = 0; Math.max(gap, truth) + k < frames.length; k++) {
  const A = frames[k], M = frames[k + truth], B = frames[k + gap]; if (A.length > 1 || B.length > 1) { rows.push({ k, note: 'more than one packet' }); continue; }
  const m = new MidFrame(); m.heap = h; m.next(h, fh, pkt(A[0]), true);
  let t = performance.now(); const ok = m.next(h, fh, pkt(B[0]), true); ms[0] += performance.now() - t;
  // The game's steps are not even: s is the moment of the real middle frame, read off its camera, so what differs is the picture and not its time.
  const q = new MidFrame(); q.heap = h; q.next(h, fh, pkt(A[0]), true); const way = x => [Math.acos(Math.min(1, (x.R[0] + x.R[4] + x.R[8] - 1) / 2)), Math.hypot(...x.T)]; let s = ahead ? 1.5 : .5;
  if (M.length === 1 && q.next(h, fh, pkt(M[0]), true)) { const a = way(q), b = way(m), i = b[0] > .02 ? 0 : 1; if (b[i] > .01) s = ahead ? s : Math.max(.1, Math.min(.9, a[i] / b[i])); }
  // The point the camera hangs from (the page takes it from host/gamestate.c): the middle of the biggest streamed body near the camera.
  const hang = L => { let best = 0, at = null; for (let j = 0; j < L.n; j++) { const a = L.a[j], n = h[a + 1], st = h[a + 6] >> 2, v = L.pkt.vtx + h[a + 3] >> 2, W = L.M.subarray(12 * j, 12 * j + 12); if (!L.kind[j] || h[a + 55] || !h[a + 2] || n <= best || n < 200) continue;
    const c = [0, 0, 0]; for (let k = 0; k < n; k++) for (let i = 0; i < 3; i++) c[i] += (fh[v + k * st] * W[i] + fh[v + k * st + 1] * W[3 + i] + fh[v + k * st + 2] * W[6 + i] + W[9 + i]) / n; if (c[2] > .3 && c[2] < 8 && Math.abs(c[0]) < 3) { best = n; at = c; } } return at; };
  const g0 = hang(m.A), g1 = hang(m.B), look = g0 && g1 && !process.env.NOHANG ? { u: [0, 1, 0], yaw: 0, pitch: 0, myaw: 0, mpitch: 0, piv: g1, piva: g0 } : null;
  const held = draw(ahead ? B : A), real = draw(M), p = B[0], uni = heap.slice(p[6], p[6] + p[7]), vtx = heap.slice(p[2], p[2] + p[3]);
  const U = new Float32Array(uni.slice().buffer), V = new Float32Array(vtx.slice().buffer);
  t = performance.now(); const vps = new Float64Array(4 * m.B.n); if (ok) m.build(fh, s, look, U, V, vps); ms[1] += performance.now() - t;
  heap.set(new Uint8Array(U.buffer), p[6]); heap.set(new Uint8Array(V.buffer), p[2]);
  const cmd = heap.slice(p[0], p[0] + 4 * p[1]); m.B.a.forEach((a, j) => { if (vps[4 * j + 2]) for (let c = 0; c < 4; c++) h[a + 12 + c] = vps[4 * j + c]; });
  const mid = draw(B); heap.set(uni, p[6]); heap.set(vtx, p[2]); heap.set(cmd, p[0]);
  const r = { k, ok, far: look ? `${Math.hypot(...g0).toFixed(2)} ${Math.hypot(...g1).toFixed(2)}` : '', s: +s.toFixed(2), ...m.stats, turn: (Math.acos(Math.min(1, (m.R[0] + m.R[4] + m.R[8] - 1) / 2)) * 180 / Math.PI).toFixed(2), move: Math.hypot(...m.T).toFixed(3), held: +err(real, held).toFixed(2), built: +err(real, mid).toFixed(2) };
  rows.push(r); if (process.env.KEEP ? k === +process.env.KEEP : !worst || r.built > worst.r.built) worst = { r, held, real, mid };
}
console.table(rows); const g = rows.filter(r => 'built' in r), av = k => (g.reduce((a, r) => a + r[k], 0) / g.length).toFixed(2);
console.log(`${file.split('/').pop()} gap ${gap}: ${g.length} pictures, wrong pixels held ${av('held')}%, built ${av('built')}% (worst ${worst.r.built}%), paired ${(100 * g.reduce((a, r) => a + r.paired, 0) / g.reduce((a, r) => a + r.draws - r.hud, 0)).toFixed(1)}% of 3D draws; pair ${(ms[0] / g.length).toFixed(3)} ms, build ${(ms[1] / g.length).toFixed(3)} ms`);
for (const n of ['held', 'real', 'mid']) png(`${out}.${n}.png`, worst[n], shown.sw, shown.sh);
const dif = new Uint8ClampedArray(worst.mid.length); for (let i = 0; i < dif.length; i += 4) { for (let c = 0; c < 3; c++) dif[i + c] = 4 * Math.abs(worst.mid[i + c] - worst.real[i + c]); dif[i + 3] = 255; } png(`${out}.diff.png`, dif, shown.sw, shown.sh);
