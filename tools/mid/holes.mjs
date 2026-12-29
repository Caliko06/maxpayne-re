// Does the draw list of one step still cover the picture when the camera has moved on? node tools/mid/holes.mjs <file.pkt> [max degrees=20]
// Takes a recording (tools/soft_capture.mjs) of a turning player. For every step B and every other step C near it, the picture ?mid=1 would
// make from B's list with C's camera is drawn beside the picture the game made at C. A pixel is a hole when the built picture is much
// farther away there than the real one: a wall, a door or a room that B's list does not have. 
// OUT=<prefix>: the worst pair as a png.
// REACH=<m>, PIV=x,y,z: pairs whose camera is farther than this from where a turn about PIV takes it are left out (0: none).
// EXTRA=1: the worst is the picture with most of what should not be there (something nearer than in the real one).  SPAN=<n>: how many steps apart at most (4). Exit code 1 when a picture has more than HOLE % (0.05) of holes or a HUD draw moved.
import '../../web/soft.js';
import '../../web/midframe.js';
import { load, png } from './pkt.mjs';
const [file, MAX = 20] = process.argv.slice(2), E = process.env, SPAN = +(E.SPAN || 4), LIMIT = +(E.HOLE || .05);
const { heap, h, fh, res, frames } = load(file), D_KEYS = { vp: 12, zen: 18, zwrite: 19 };
const S = new MPSoft.Soft({ height: +(E.H || 360), texMax: 64, threads: 0 }); let shown;
const on = { present: t => { shown = t; } };
for (const p of res) S.packet(heap, h, fh, p, on);
const pkt = p => ({ cmd: p[0], ncmd: p[1], vtx: p[2], idx: p[4], uni: p[6] });
let depthId = 0;
// The colour and the depth of a packet. The game clears the depth once more before the HUD: that clear is left out, or there is nothing to read.
// still: only the world's own meshes (resident buffers) that do not move: a body or smoke is elsewhere in the other step.
function draw(p, still) {
  const back = [], clears = []; let after = 0, j = 0;
  for (let i = p[0] >>> 2, end = i + p[1]; i < end; i += 1 + (h[i] >>> 8)) { const a = i + 1, op = h[i] & 255; if (op === 4) { if (h[a + 11]) depthId = h[a + 11]; after++; if (still && !(h[a + 55] && still(j))) { back.push([a + 26, h[a + 26]], [a + 19, h[a + 19]]); h[a + 26] = h[a + 19] = 0; } j++; } else if (op === 2 && h[a + 2] & 2) { clears.push(a); after = 0; } }
  // The first clear covers only the first room's rectangle: the rest is still clean from the HUD's clear one frame earlier.
  if (clears.length > 1 && after < 40) { const a = clears.pop(), b = clears[0]; back.push([a + 2, h[a + 2]], ...[6, 7, 8, 9].map(k => [b + k, h[b + k]])); h[a + 2] &= ~2; h[b + 6] = h[b + 7] = 0; h[b + 8] = h[a + 8]; h[b + 9] = h[a + 9]; }
  S.packet(heap, h, fh, p, on); for (const [a, v] of back) h[a] = v;
  const w = shown.sw, H = shown.sh, px = new Uint8ClampedArray(4 * w * H), z = new Float32Array(w * H), d = S.tex.get(depthId); S.show(shown, px);
  for (let y = 0; y < H; y++) z.set(S.f32.subarray((d.p + d.pitch * y) >> 2, ((d.p + d.pitch * y) >> 2) + w), w * y);
  return { px, z, w, h: H };
}
// Metres ahead of the camera of a depth value. Each step has its own far plane (the farthest room of its list): L.z is the projection's z row.
const metres = L => { const d = L.kind.findIndex((k, j) => k && j < L.n && h[L.a[j] + 55]), P = L.z[2 * d], Q = L.z[2 * d + 1]; return z => z >= 1 ? 1e4 : Q / Math.min(-1e-9, z - P); };
const PIV = (E.PIV || "-.15,.56,4.09").split(",").map(Number), REACH = +(E.REACH ?? .3); let out = 0;
let hudAll = 0, hudMoved = 0; const rows = []; let worst = null;
const m = new MidFrame(); m.heap = h;
// What stands still in each step, against the step before (the first: the one after).
const still = frames.map((f, c) => { const o = frames[c ? c - 1 : 1]; if (f.length !== 1 || o?.length !== 1) return null; m.reset(); m.next(h, fh, pkt(o[0]), true); if (!m.next(h, fh, pkt(f[0]), true)) return null; const k = m.B.kind.slice(0, m.B.n); return j => k[j] === 1; });
// A thing in a hand is still in one step and not in the next: what moved once in the recording is left out of all of it.
const moved = new Set(); frames.forEach((f, c) => { if (!still[c]) return; m.reset(); m.next(h, fh, pkt(f[0]), true); m.B.key.forEach((k, j) => { if (m.B.kind[j] && !still[c](j)) moved.add(k); }); });
frames.forEach((f, c) => { const s = still[c]; if (!s) return; m.reset(); m.next(h, fh, pkt(f[0]), true); const key = m.B.key.slice(); still[c] = j => s(j) && !moved.has(key[j]); });
const centred = g => { const e = 1e-3 * fh[g], n = i => Math.abs(fh[g + i]) < e; return e > 0 && Math.abs(fh[g + 1]) < 50 * e && Math.abs(fh[g + 4]) < 50 * e && n(2) && n(6) && Math.abs(fh[g + 3]) < 1e-3 * fh[g + 15] && Math.abs(fh[g + 7]) < 1e-3 * fh[g + 15] && fh[g + 5] > 0 && n(12) && n(13) && fh[g + 14] > e; };
const real = frames.map((f, c) => still[c] ? draw(f[0], still[c]) : null);
for (let b = 0; b < frames.length; b++) for (let c = Math.max(0, b - SPAN); c < Math.min(frames.length, b + SPAN + 1); c++) {
  if (b === c || !real[b] || !real[c]) continue;
  m.reset(); m.next(h, fh, pkt(frames[c][0]), true); if (!m.next(h, fh, pkt(frames[b][0]), true)) continue;        // A = C's camera, B = the list
  const R = m.R, turn = Math.acos(Math.min(1, (R[0] + R[4] + R[8] - 1) / 2)) * 180 / Math.PI, move = Math.hypot(...m.T); if (turn > +MAX || turn < 1) continue;
  // The picture's camera never leaves the place a turn takes it to by more than this (web/midframe.js stay, host/band.c): PIV, the point it turns about.
  if (REACH && Math.hypot(...[0, 1, 2].map(k => m.T[k] - PIV[k] + PIV[0] * R[k] + PIV[1] * R[3 + k] + PIV[2] * R[6 + k])) > REACH) { out++; continue; }
  // Everything of B where B has it, seen by C's camera: m.build at s = 0 but nothing blended, so only the list is on trial.
  const p = frames[b][0], uni = heap.slice(p[6], p[6] + p[7]), vtx = heap.slice(p[2], p[2] + p[3]), cmd = heap.slice(p[0], p[0] + 4 * p[1]);
  const U = new Float32Array(uni.slice().buffer), V = new Float32Array(vtx.slice().buffer), vps = new Float64Array(4 * m.B.n);
  const kinds = m.B.kind.slice(), to = m.B.to.slice(); for (let j = 0; j < m.B.n; j++) if (kinds[j]) { m.B.kind[j] = 1; m.B.to[j] = -1; }
  m.build(fh, 0, null, U, V, vps);
  // The HUD, whatever midframe.js takes it for: what the game draws after its last clear of the depth, and the crosshair (every mesh square to
  // the glass in its exact middle). Its matrix and viewport must be the game's.
  { let last = 0; for (let i = p[0] >>> 2, end = i + p[1]; i < end; i += 1 + (h[i] >>> 8)) if ((h[i] & 255) === 2 && h[i + 3] & 2) last = i;
    m.B.a.forEach((a, j) => { const o = h[a + 5] >>> 2, g = (p[6] >>> 2) + o, late = a > last && m.B.n - j <= 40; if (!late && !centred(g)) return;
      hudAll++; let same = !vps[4 * j + 2] || vps[4 * j] === h[a + 12] && vps[4 * j + 2] === h[a + 14]; for (let q = 0; q < 16; q++) if ((late || q >> 2 !== 2) && U[o + q] !== fh[g + q]) same = false; if (!same) hudMoved++; }); }   // the crosshair's depth may change
  heap.set(new Uint8Array(U.buffer), p[6]); heap.set(new Uint8Array(V.buffer), p[2]);
  m.B.a.forEach((a, j) => { if (vps[4 * j + 2]) for (let q = 0; q < 4; q++) h[a + D_KEYS.vp + q] = vps[4 * j + q]; });
  const got = draw(p, still[b]); heap.set(uni, p[6]); heap.set(vtx, p[2]); heap.set(cmd, p[0]); m.B.kind.set(kinds); m.B.to.set(to);
  const fg = metres(m.B), ft = metres(m.A), t = real[c]; let hole = 0, extra = 0; const mark = new Uint8Array(t.z.length);
  for (let i = 0; i < t.z.length; i++) if (fg(got.z[i]) > 1.5 * ft(t.z[i])) { hole++; mark[i] = 1; } else if (fg(got.z[i]) < ft(t.z[i]) / 1.5) { extra++; if (E.EXTRA) mark[i] = 1; }
  const r = { b, c, turn: +turn.toFixed(1), move: +move.toFixed(2), draws: m.B.n, hole: +(100 * hole / t.z.length).toFixed(3), extra: +(100 * extra / t.z.length).toFixed(3) }; rows.push(r);
  if (!worst || (E.EXTRA ? r.extra > worst.r.extra : r.hole > worst.r.hole)) worst = { r, got, t, mark };
}
if (E.ROWS) console.table(rows);
if (!rows.length) { console.log(`${file.split('/').pop()}: no pair of steps ${SPAN} apart or less that turned 1 to ${MAX} degrees`); process.exit(2); }
const by = {}; for (const r of rows) { const k = Math.min(9, r.turn / 5 | 0); (by[k] ||= []).push(r.hole); }
const bad = rows.filter(r => r.hole > LIMIT).length;
console.log(`${file.split('/').pop()}: ${rows.length} pictures, ${bad} with holes over ${LIMIT}%, worst ${worst.r.hole}% (step ${worst.r.b} seen from ${worst.r.c}, ${worst.r.turn} degrees), something in front ${rows.filter(r => r.extra > LIMIT).length} (worst ${Math.max(...rows.map(r => r.extra))}%), HUD draws that left their place ${hudMoved} of ${hudAll}, draws ${(rows.reduce((a, r) => a + r.draws, 0) / rows.length).toFixed(0)}`);
console.log('  mean hole % by turn: ' + Object.entries(by).map(([k, v]) => `${5 * k}-${5 * k + 5}: ${(v.reduce((a, x) => a + x, 0) / v.length).toFixed(3)}`).join('  '));
if (E.OUT) {                                             // left to right: the real picture, the built one, the holes in it
  const { got, t, mark } = worst, w = t.w, o = new Uint8ClampedArray(12 * w * t.h), q = got.px.slice(); mark.forEach((x, i) => { if (x) { q[4 * i] = 255; q[4 * i + 1] = 0; q[4 * i + 2] = 255; } });
  for (let y = 0; y < t.h; y++) [t.px, got.px, q].forEach((s, k) => o.set(s.subarray(4 * w * y, 4 * w * (y + 1)), 12 * w * y + 4 * w * k));
  png(`${E.OUT}.png`, o, 3 * w, t.h);
}
process.exit(bad || hudMoved ? 1 : 0);
