// Which meshes does the picture of one step show that another step's list lacks, and where are they for that step's camera?
// node tools/mid/gone.mjs <file.pkt> <step with the list> <step with the picture>   Degrees right and up of the list's camera, metres ahead.
import '../../web/soft.js';
import '../../web/midframe.js';
import { load } from './pkt.mjs';
const [file, B, C] = process.argv.slice(2), { heap, h, fh, res, frames } = load(file);
const S = new MPSoft.Soft({ height: 90, texMax: 64, threads: 0 }); for (const p of res) S.packet(heap, h, fh, p, {}); for (let i = 0; i <= Math.max(B, C); i++) for (const p of frames[i]) S.packet(heap, h, fh, p, {});
const pkt = p => ({ cmd: p[0], ncmd: p[1], vtx: p[2], idx: p[4], uni: p[6] }), m = new MidFrame(); m.heap = h;
m.next(h, fh, pkt(frames[C][0]), true); if (!m.next(h, fh, pkt(frames[B][0]), true)) throw 'these two do not pair';
const has = new Set(m.B.key), L = m.A, deg = 180 / Math.PI;
for (let j = 0; j < L.n; j++) {
  const a = L.a[j]; if (!L.kind[j] || !h[a + 55] || has.has(L.key[j])) continue;
  const vb = S.bufs.get(h[a + 55]).p + h[a + 3], ib = S.bufs.get(h[a + 56])?.p + h[a + 4], st = h[a + 6], n = h[a + 2], short = h[a + 57], base = h[a + 58] | 0, M = L.M, q = 12 * j, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9], box = [1e9, -1e9, 1e9, -1e9];
  for (let k = 0; k < n; k++) {
    const i = base + (short ? S.u8[ib + 2 * k] | S.u8[ib + 2 * k + 1] << 8 : S.u32[(ib >> 2) + k]), v = (vb + i * st) >> 2, x = S.f32[v], y = S.f32[v + 1], z = S.f32[v + 2];
    const p = [0, 1, 2].map(r => M[q + r] * x + M[q + 3 + r] * y + M[q + 6 + r] * z + M[q + 9 + r]), o = [0, 1, 2].map(r => p[0] * m.R[r] + p[1] * m.R[3 + r] + p[2] * m.R[6 + r] + m.T[r]);
    for (let r = 0; r < 3; r++) { lo[r] = Math.min(lo[r], o[r]); hi[r] = Math.max(hi[r], o[r]); }
    if (o[2] > .1) { const u = Math.atan2(o[0], o[2]) * deg, w = Math.atan2(o[1], o[2]) * deg; box[0] = Math.min(box[0], u); box[1] = Math.max(box[1], u); box[2] = Math.min(box[2], w); box[3] = Math.max(box[3], w); }
  }
  console.log(`draw ${j} of ${L.n}: ${n} indices, vb ${h[a + 55]}+${h[a + 3]}, right ${box[0].toFixed(0)}..${box[1].toFixed(0)}, up ${box[2].toFixed(0)}..${box[3].toFixed(0)}, ahead ${lo[2].toFixed(1)}..${hi[2].toFixed(1)}`);
}
