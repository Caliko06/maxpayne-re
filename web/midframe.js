// ?mid=1: pictures between two steps of the game (docs/debug.md). The game computes 30 steps a second; web/gpu.js draws the newest
// packet's draw list once per screen refresh with the matrices and streamed vertices this file makes from it and the packet before.
// Two ways to the same numbers: plan() once per packet + WGSL below, where a picture costs the CPU one small write (frame()); build(), the
// same on the CPU for WebGL 2 and for tools/mid/offline.mjs. Change both together: ?midlog=1 compares them (web/gpu.js midCheck).
// Pure arithmetic on the packets of host/gpu.h: no GPU and no DOM, so tools/mid/offline.mjs runs the same code against real middle frames.
//
// Every 3D draw is fixed function (host/d3d8.c ffp_vs_state): c0..c3 are the clip x, y, z, w columns of world x view x projection, so
// c0 / P00, c1 / P11 and c3 are the columns of world x view. Between two steps every draw of the still world changes by one and the same
// rigid motion, the camera's. The motion most static meshes agree on is the camera; what does not follow it moves by itself.
// A room seen through an opening is drawn with the opening's rectangle as viewport and a projection cropped to it: the crop is undone
// first (next), and the room is drawn on the whole screen: rooms share the depth buffer, and the list has all that a turned camera sees through
// the opening (host/band.c).
'use strict';
(root => {
const D_NVERT = 1, D_NIDX = 2, D_VOFF = 3, D_IOFF = 4, D_UOFF = 5, D_STRIDE = 6, D_VB_ID = 55, D_IB_ID = 56, D_IB_FMT = 57, GPU_DRAW = 4, GPU_PRESENT = 3, D_RT = 10, D_VP = 12;
// What names a draw from step to step: topology, sizes, shaders, targets, render states, textures, buffers, base vertex.
const KEY = [0, 1, 2, 6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 34, 41, 48, 55, 56, 57, 58];
// A uniform block (host/gpu.h GpuU, ABI 5): 244 registers of the vertex shader, 8 of the pixel shader, hp, fog, alpha: 256 rows of 4 floats.
// It was 96 rows until the skinning of 2026-12-26 (e0c0ed9): this file kept the old size, and every mesh after the first read another one's matrix.
const BLOCK = 256, HP = 252, BONES = 84, NBONE = 53, PRE = 18, TEXM = 4 * 76, ROWS = 4 * HP;
const JUMP = 1.2, FAST = 6;                 // metres in one step: past JUMP a pair is two things, not one that moved; a mesh drawn once (a train) may go FAST
const CUT_M = 2.5, CUT_COS = Math.cos(50 * Math.PI / 180);   // the camera jumped: show the new picture as it is

const list = () => ({ n: 0, a: [], key: [], M: new Float64Array(0), z: new Float64Array(0), vp: new Float64Array(0), kind: new Uint8Array(0), skin: new Uint8Array(0), to: new Int32Array(0), near: new Map(), pkt: null });
const HUD = 0, WORLD = 1, MOVES = 2;        // kind: 2D or unknown matrix; follows the camera only; moves by itself and has a partner

class MidFrame {
  constructor() {
    this.A = list(); this.B = list(); this.ok = false; this.R = new Float64Array(9); this.T = new Float64Array(3);
    this.stats = { draws: 0, paired: 0, world: 0, moves: 0, alone: 0, hud: 0 };
    this.byKey = new Map(); this.used = new Uint8Array(0);
  }
  reset() { this.A.n = this.B.n = 0; this.A.pkt = this.B.pkt = null; this.ok = false; }

  // The next packet. p: { cmd, ncmd, vtx, idx, uni } byte addresses in the heap (h u32, f f32) that stay valid until the packet after
  // the next. Returns true when the pictures between it and the one before can be built.
  // orbit: the player steers the camera, which hangs 5 m behind: a turn swings it by as much, and a wall pushes it in.
  next(h, f, p, orbit) {
    this.orbit = orbit ? 5 : 0;
    const L = this.A; this.A = this.B; this.B = L;
    L.n = 0; L.a.length = L.key.length = 0; L.near.clear(); L.pkt = p;
    const start = p.cmd >>> 2, end = start + p.ncmd;
    for (let i = start; i < end; i += 1 + (h[i] >>> 8)) {
      if ((h[i] & 255) === GPU_DRAW) L.a.push(i + 1);
      else if ((h[i] & 255) === GPU_PRESENT) { L.rt = h[i + 1]; L.w = h[i + 2]; L.h = h[i + 3]; }
    }
    const n = L.n = L.a.length;
    if (L.kind.length < n) { const c = 2 * n; L.M = new Float64Array(12 * c); L.z = new Float64Array(2 * c); L.vp = new Float64Array(4 * c); L.kind = new Uint8Array(c); L.skin = new Uint8Array(c); L.to = new Int32Array(c); }
    if (this.used.length < n) this.used = new Uint8Array(2 * n);
    // The scene's P00 and P11 (the HUD has its own): what most resident meshes have, |c0| / |c3|, where the world matrix does not stretch.
    const px = [], py = [];
    for (let d = 0; d < n; d++) {
      const a = L.a[d]; if (!h[a + D_VB_ID]) continue;
      const u = (p.uni + h[a + D_UOFF]) >>> 2, q = Math.hypot(f[u + 12], f[u + 13], f[u + 14]);
      if (q < 1e-6 || h[a + D_VP + 2] !== L.w || h[a + D_VP + 3] !== L.h) continue;
      px.push(Math.hypot(f[u], f[u + 1], f[u + 2]) / q); py.push(Math.hypot(f[u + 4], f[u + 5], f[u + 6]) / q);
    }
    const mid = v => v.sort((x, y) => x - y)[v.length >> 1] || 0, P00 = L.P00 = mid(px), P11 = L.P11 = mid(py);
    for (let d = 0; d < n; d++) {
      const a = L.a[d]; let x = 0x811c9dc5, y = 0x9e3779b1;
      for (let k = 0; k < KEY.length; k++) { const w = h[a + KEY[k]]; x = Math.imul(x ^ w, 0x01000193); x ^= x >>> 15; y = Math.imul(y ^ w, 0x85ebca6b); y ^= y >>> 13; }
      if (h[a + D_VB_ID]) { x = Math.imul(x ^ h[a + D_VOFF], 0x01000193); y = Math.imul(y ^ h[a + D_VOFF], 0x85ebca6b); }
      if (h[a + D_IB_ID]) { x = Math.imul(x ^ h[a + D_IOFF], 0x01000193); y = Math.imul(y ^ h[a + D_IOFF], 0x85ebca6b); }
      L.key.push((x >>> 0) * 1048576 + (y >>> 12));
      // World x view of the draw, 4 rows x 3 columns, and its own z row of the projection (c2 = P22 c3 + P32 (0,0,0,1)).
      const u = (p.uni + h[a + D_UOFF]) >>> 2, m = 12 * d, M = L.M, wx = f[u + 12], wy = f[u + 13], wz = f[u + 14], ww = f[u + 15], q = wx * wx + wy * wy + wz * wz;
      L.to[d] = -1; L.kind[d] = HUD; L.skin[d] = 0;
      // A body with bones (host/d3d8.c, FC_PRE.x = 765): c0..c3 are the projection alone, bone k x view is in BONES + 3 k (x, y, z rows). Bone 0 stands for the body.
      if (f[u + 4 * PRE] === 765 && wx === 0 && wy === 0 && wz === 1 && ww === 0 && h[a + D_RT] === L.rt && P00 && P11) {
        for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) M[m + 3 * r + c] = f[u + 4 * (BONES + c) + r];
        L.vp[4 * d] = h[a + D_VP]; L.vp[4 * d + 1] = h[a + D_VP + 1]; L.vp[4 * d + 2] = h[a + D_VP + 2]; L.vp[4 * d + 3] = h[a + D_VP + 3];
        L.z[2 * d] = f[u + 10]; L.z[2 * d + 1] = f[u + 11]; L.kind[d] = WORLD; L.skin[d] = 1; continue;
      }
      // w is constant (screen space), or the draw faces the glass 5000 units ahead (host: e2mfc P_Sprite, whose vertices hold the distance, and P_Text,
      // whose matrix does): stays on the glass
      if (!(q > 1e-12) || h[a + D_RT] !== L.rt || !P00 || !P11 || wx === 0 && wy === 0 && wz === 1 && (ww === 0 || ww > 4000)) continue;
      const v = L.vp, vx = v[4 * d] = h[a + D_VP], vy = v[4 * d + 1] = h[a + D_VP + 1], vw = v[4 * d + 2] = h[a + D_VP + 2], vh = v[4 * d + 3] = h[a + D_VP + 3];
      const sx = vw / L.w / P00, ox = ((2 * vx + vw) / L.w - 1) / P00, sy = vh / L.h / P11, oy = (1 - (2 * vy + vh) / L.h) / P11;
      for (let r = 0; r < 4; r++) { const w = f[u + 12 + r]; M[m + 3 * r] = f[u + r] * sx + w * ox; M[m + 3 * r + 1] = f[u + 4 + r] * sy + w * oy; M[m + 3 * r + 2] = w; }
      const P22 = (f[u + 8] * wx + f[u + 9] * wy + f[u + 10] * wz) / q;
      L.z[2 * d] = P22; L.z[2 * d + 1] = f[u + 11] - P22 * ww; L.kind[d] = WORLD;
      // The crosshair (X_Crosshair::updateTransform 0x6d7e60) is where the aim meets the world, square to the glass and in its middle: two meshes, one blended and one not.
      // It stays in the middle; its depth is that of half the way, as the turn may have brought something nearer there.
      // The game turns it a little about the middle when Max looks up or down (.6% at most seen), never out of the glass.
      const e = 1e-4 * M[m]; if (M[m] > 0 && ww > 0 && Math.abs(M[m + 1]) < 300 * e && Math.abs(M[m + 3]) < 300 * e && Math.abs(M[m + 2]) < e && Math.abs(M[m + 5]) < e && Math.abs(M[m + 6]) < e && Math.abs(M[m + 7]) < e
        && Math.abs(M[m + 4] - M[m]) < 20 * e && Math.abs(M[m + 9]) < 1e-3 * ww && Math.abs(M[m + 10]) < 1e-3 * ww) { L.kind[d] = HUD; L.near.set(d, L.z[2 * d + 1]); }
    }
    this.ok = this.A.n > 0 && this.pair(h, f);
    return this.ok;
  }

  // Row-vector motion x -> x R + T that takes draw i of A to draw j of B. false: the matrix has no inverse.
  motion(i, j, R, T) {
    const a = this.A.M, b = this.B.M, m = 12 * i, k = 12 * j;
    const a0 = a[m], a1 = a[m + 1], a2 = a[m + 2], a3 = a[m + 3], a4 = a[m + 4], a5 = a[m + 5], a6 = a[m + 6], a7 = a[m + 7], a8 = a[m + 8];
    const c0 = a4 * a8 - a5 * a7, c1 = a5 * a6 - a3 * a8, c2 = a3 * a7 - a4 * a6, det = a0 * c0 + a1 * c1 + a2 * c2;
    if (!(Math.abs(det) > 1e-9)) return false;
    const e = 1 / det, i0 = c0 * e, i1 = (a2 * a7 - a1 * a8) * e, i2 = (a1 * a5 - a2 * a4) * e, i3 = c1 * e, i4 = (a0 * a8 - a2 * a6) * e, i5 = (a2 * a3 - a0 * a5) * e,
      i6 = c2 * e, i7 = (a1 * a6 - a0 * a7) * e, i8 = (a0 * a4 - a1 * a3) * e;
    for (let c = 0; c < 3; c++) {
      const x = b[k + c], y = b[k + 3 + c], z = b[k + 6 + c];
      R[c] = i0 * x + i1 * y + i2 * z; R[3 + c] = i3 * x + i4 * y + i5 * z; R[6 + c] = i6 * x + i7 * y + i8 * z;
    }
    for (let c = 0; c < 3; c++) T[c] = b[k + 9 + c] - a[m + 9] * R[c] - a[m + 10] * R[3 + c] - a[m + 11] * R[6 + c];
    return true;
  }
  // Squared distance between where the camera's motion puts draw i of A and where draw j of B is: origin, plus the axes turned.
  off(i, j, R, T) {
    const a = this.A.M, b = this.B.M, m = 12 * i, k = 12 * j; let s = 0, t = 0;
    for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) {
      const e = a[m + 3 * r] * R[c] + a[m + 3 * r + 1] * R[3 + c] + a[m + 3 * r + 2] * R[6 + c] + (r === 3 ? T[c] : 0) - b[k + 3 * r + c];
      if (r === 3) t += e * e; else s += e * e;
    }
    this.axes = s; return t;
  }
  pair(h, f) {
    const { A, B, byKey } = this;
    byKey.clear(); this.used.fill(0, 0, A.n);
    for (let i = A.n - 1; i >= 0; i--) { const q = byKey.get(A.key[i]); if (q) q.push(i); else byKey.set(A.key[i], [i]); }   // popped from the end: drawing order
    // Candidates for the camera's motion: resident meshes, paired in drawing order. The one most others agree with wins.
    const cand = [], at = new Map(), R = new Float64Array(9), T = new Float64Array(3);
    for (let j = 0; j < B.n; j++) {
      if (B.kind[j] !== WORLD || !h[B.a[j] + D_VB_ID]) continue;
      const q = byKey.get(B.key[j]); if (!q) continue;
      const k = at.get(B.key[j]) || 0; at.set(B.key[j], k + 1);
      if (k < q.length && A.kind[q[q.length - 1 - k]] === WORLD) cand.push([q[q.length - 1 - k], j]);
    }
    let best = 0; const step = Math.max(1, cand.length / 16);
    for (let c = 0; c < cand.length && best * 2 <= cand.length; c += step) {
      const [i, j] = cand[c | 0]; if (!this.motion(i, j, R, T)) continue;
      // A still mesh follows the camera to float32 (4e-6 is 2 mm): a looser vote let a lamp that swings a little win, and then everything moved.
      let votes = 0; for (const [k, l] of cand) if (this.off(k, l, R, T) < 4e-6 && this.axes < 1e-5) votes++;
      if (votes > best) { best = votes; this.R.set(R); this.T.set(T); }
    }
    this.stats = { draws: B.n, paired: 0, world: 0, moves: 0, alone: 0, hud: 0, votes: best, cand: cand.length };
    if (best < 3 || best * 5 < cand.length) return false;
    const r = this.R, t = this.T;
    // Exactly rigid again: the mean of nine float32 quotients drifts, and a turn blended from it would shear.
    norm(r, 6, 0); ortho(r, 0, 6); norm(r, 0, 0); cross(r, 6, 0, 3);
    const c = (r[0] + r[4] + r[8] - 1) / 2; if (Math.hypot(t[0], t[1], t[2]) > CUT_M + this.orbit * Math.acos(Math.min(1, Math.max(-1, c))) || c < CUT_COS) return false;
    const st = this.stats;
    for (let j = 0; j < B.n; j++) {
      if (B.kind[j] !== WORLD) { st.hud++; continue; }
      const q = byKey.get(B.key[j]), res = h[B.a[j] + D_VB_ID]; const one = res && q && q.length === 1 && at.get(B.key[j]) === 1; let i = -1, d = (one ? FAST * FAST : JUMP * JUMP), turn = 0;
      if (q) for (let k = q.length - 1; k >= 0; k--) {        // same mesh more than once: the nearest, not the next one drawn
        const e = q[k]; if (this.used[e] || A.kind[e] === HUD) continue;
        const o = this.off(e, j, r, t); if (o < d - 1e-9) { d = o; i = e; turn = this.axes; if (o < 1e-8) break; }
      }
      if (i < 0 || !res && !this.same(h, A.a[i], B.a[j])) { st.alone++; continue; }
      this.used[i] = 1; st.paired++; B.to[j] = i;
      if (res && d < 4e-6 && turn < 1e-5) st.world++; else { B.kind[j] = MOVES; st.moves++; }
    }
    return true;
  }
  // Streamed indices must be the same ones, or vertex k is another point of the body.
  same(h, a, b) {
    if (!h[b + D_NIDX] || h[b + D_IB_ID]) return true;
    const n = (h[b + D_NIDX] * (h[b + D_IB_FMT] ? 2 : 4)) >>> 2, x = (this.A.pkt.idx + h[a + D_IOFF]) >>> 2, y = (this.B.pkt.idx + h[b + D_IOFF]) >>> 2;
    if ((h[a + D_IOFF] | h[b + D_IOFF]) & 3) return false;
    for (let k = 0; k < n; k++) if (h[x + k] !== h[y + k]) return false;
    return true;
  }

  // The picture at s (0 = the packet before, 1 = the newest). look: { u, yaw, pitch, myaw, mpitch, piv, piva }: world up and the point the
  // camera turns about, in B's view space, and that point in A's; yaw, pitch: how far the newest input is past B; myaw, mpitch: the part of the
  // turn from A to B that was input. uni, vtx: copies of B's arenas (Float32Array), changed in place.
  // Returns B's camera to picture's camera: x -> x O + Q.
  camera(s, look) {
    const O = this.O ||= new Float64Array(9), Q = this.Q ||= new Float64Array(3), q = this.ok ? this.R.slice() : new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), T = this.ok ? this.T : [0, 0, 0];
    const p = look?.piv || [0, 0, 0], g = look?.piva || p, RA = q.slice();
    if (look) turn(q, look.u, look.myaw, look.mpitch);        // A's axes with this step's input already in them
    s = this.stay(q, s, look, T, p, g, RA);
    slerpToI(q, s);
    if (look) turn(q, look.u, look.yaw, look.pitch);
    // The pivot goes in a line from A's place to B's; the camera hangs from it, at a distance between the two. (Taking the shorter one when
    // a wall pushes the camera in was worse against real frames: the game eases in over a few steps itself.)
    const c = [0, 0, 0], h = [0, 1, 2].map(k => g[k] + (p[k] - g[k]) * s);
    for (let k = 0; k < 3; k++) {
      const pa = T[k] + g[0] * RA[k] + g[1] * RA[3 + k] + g[2] * RA[6 + k];
      c[k] = pa + (p[k] - pa) * s - (h[0] * q[k] + h[1] * q[3 + k] + h[2] * q[6 + k]);
    }
    for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) O[3 * r + k] = q[3 * k + r];
    for (let k = 0; k < 3; k++) Q[k] = -(c[0] * O[k] + c[1] * O[3 + k] + c[2] * O[6 + k]);
  }
  // The picture's camera stays where the game's list was made for (host/band.c: look.band turns, plus a ball of look.reach metres round where a
  // turn takes the camera): what is too far on the way from A is shown nearer to B.
  stay(q, s, look, T, p, g, RA) {
    this.held = 0; if (!look?.band) return s;
    const a = Math.acos(Math.min(1, Math.max(-1, (q[0] + q[4] + q[8] - 1) / 2))), free = SLACK + Math.min(look.band[0] - Math.abs(look.yaw), look.band[1] - Math.abs(look.pitch));
    let far = 0; for (let k = 0; k < 3; k++) { const d = T[k] + g[0] * RA[k] + g[1] * RA[3 + k] + g[2] * RA[6 + k] - p[k]; far += d * d; }
    far = Math.sqrt(far) + Math.hypot(p[0] - g[0], p[1] - g[1], p[2] - g[2]);
    if (s > 1) return Math.min(s, 1 + Math.max(0, free) / Math.max(a, 1e-6), 1 + look.reach / Math.max(far, 1e-6));   // past B (gpu.js midPicture): no further either
    const t = Math.max(a * (1 - s) > free ? 1 - free / a : 0, far * (1 - s) > look.reach ? 1 - look.reach / far : 0);
    if (t > s) { this.held = t - s; return t; } return s;
  }
  // What the GPU needs to make every picture of this packet: one record per changed uniform block, one job per 48 moving streamed vertices.
  // slot[j]: draw j's block in the output, the same one from packet to packet as long as the mesh is drawn, so a recorded bundle stays good;
  // own[j]: it stays on the glass, in its own viewport. Vertices keep their place in the arena.
  plan(h, f) {
    const { A, B, R, T, ok } = this, n = B.n, P = this.pl ||= { slot: new Int32Array(0), own: new Uint8Array(0), vmove: new Uint8Array(0), slots: new Map(), free: [], nslot: 0, tick: 0, rec: new Float32Array(0), job: new Uint32Array(1024), of: new Map(), vs: new Map() };
    if (P.slot.length < n) { P.slot = new Int32Array(2 * n); P.own = new Uint8Array(2 * n); P.vmove = new Uint8Array(2 * n); P.rec = new Float32Array(REC * 2 * n); }
    const U = new Uint32Array(P.rec.buffer), rec = P.rec; P.of.clear(); P.vs.clear(); P.nrec = P.njob = 0; P.tick++;
    for (let j = 0; j < n; j++) {
      const kind = !ok && B.kind[j] === MOVES ? WORLD : B.kind[j], a = B.a[j], i = ok ? B.to[j] : -1; P.own[j] = kind === HUD ? 1 : 0; P.vmove[j] = 0;
      if (kind === HUD) {
        const o = h[a + D_UOFF] >>> 4, key = -1 - o; let c = P.of.get(key);
        if (c === undefined) { P.of.set(key, c = this.slotOf(B.key[j])); const q = REC * P.nrec++; U[q] = o; U[q + 1] = 0xffffffff; U[q + 2] = 2; U[q + 3] = 0; rec[q + 29] = B.near.get(j) || 0; U[q + 30] = c; }
        P.slot[j] = c; continue;
      }
      const o = h[a + D_UOFF] >>> 4, key = o * 8192 + i + 1; let c = P.of.get(key);
      if (c === undefined) {
        P.of.set(key, c = this.slotOf(B.key[j])); const q = REC * P.nrec++, m = 12 * j, M = B.M, N = A.M, e = 12 * i;
        U[q] = o; U[q + 1] = i < 0 ? 0xffffffff : h[A.a[i] + D_UOFF] >>> 4; U[q + 2] = kind === MOVES ? 1 : 0; U[q + 3] = 0;
        for (let x = 0; x < 3; x++) for (let y = 0; y < 4; y++) {
          rec[q + 4 + 4 * x + y] = M[m + 3 * y + x];
          rec[q + 16 + 4 * x + y] = kind === MOVES ? N[e + 3 * y] * R[x] + N[e + 3 * y + 1] * R[3 + x] + N[e + 3 * y + 2] * R[6 + x] + (y === 3 ? T[x] : 0) : 0;
        }
        rec[q + 28] = B.z[2 * j]; rec[q + 29] = B.z[2 * j + 1]; U[q + 30] = c;
        if (B.skin[j]) { const two = i >= 0 && A.skin[i]; U[q + 2] = two ? 4 : 3; for (let x = 0; x < 3; x++) { rec[q + 16 + 4 * x] = R[x]; rec[q + 17 + 4 * x] = R[3 + x]; rec[q + 18 + 4 * x] = R[6 + x]; rec[q + 19 + 4 * x] = T[x]; } }
      }
      P.slot[j] = c;
      if (kind !== MOVES || h[a + D_VB_ID]) continue;
      let v = P.vs.get(h[a + D_VOFF]);
      if (v === undefined) {
        const st = h[a + D_STRIDE] >>> 2, nv = h[a + D_NVERT], o0 = h[a + D_VOFF] >>> 2, a0 = h[A.a[i] + D_VOFF] >>> 2, w = quad(h, a, nv);
        v = 1;
        if (!w) for (let k = 0, x = (A.pkt.vtx >>> 2) + a0, y = (B.pkt.vtx >>> 2) + o0; k < nv; k += h[a + D_NIDX] ? 7 : 1) { const p = x + k * st, q = y + k * st; if (!((f[q] - f[p]) ** 2 + (f[q + 1] - f[p + 1]) ** 2 + (f[q + 2] - f[p + 2]) ** 2 < JUMP * JUMP)) { v = 0; break; } }
        P.vs.set(h[a + D_VOFF], v);
        if (v) for (let k = 0; k < nv; k += 48) {
          if (JOB * (P.njob + 1) > P.job.length) { const b = new Uint32Array(2 * P.job.length); b.set(P.job); P.job = b; }
          const q = JOB * P.njob++; P.job[q] = o0 + k * st; P.job[q + 1] = a0 + k * st; P.job[q + 2] = st; P.job[q + 3] = Math.min(48, nv - k); P.job[q + 4] = w;
        }
      }
      P.vmove[j] = v;
    }
    for (const [k, e] of P.slots) if (e.tick !== P.tick) { P.slots.delete(k); P.free.push(e.slot); }   // not drawn in this packet
    return P;
  }
  slotOf(key) {
    const P = this.pl; for (;; key += .5) {                   // the same mesh again in one packet: the next place (keys are whole numbers)
      let e = P.slots.get(key); if (!e) { P.slots.set(key, e = { slot: P.free.length ? P.free.pop() : P.nslot++, tick: 0 }); }
      if (e.tick !== P.tick) { e.tick = P.tick; return e.slot; }
      if (key > 4503599627370495) key = -Math.random();
    }
  }
  // The picture at s for the WGSL's Cam, into out.
  frame(s, look, out) {
    const { A, B } = this; this.camera(s, look); const O = this.O, Q = this.Q;
    for (let k = 0; k < 3; k++) { out[4 * k] = O[k]; out[4 * k + 1] = O[3 + k]; out[4 * k + 2] = O[6 + k]; out[4 * k + 3] = Q[k]; }
    out[12] = A.P00 && this.ok ? A.P00 + (B.P00 - A.P00) * s : B.P00; out[13] = A.P11 && this.ok ? A.P11 + (B.P11 - A.P11) * s : B.P11; out[14] = B.w; out[15] = B.h; out[16] = s;
  }
  // vps: 4 numbers per draw of B in drawing order, the viewport it gets (0 wide: its own).
  build(f, s, look, uni, vtx, vps) {
    const { A, B } = this; this.camera(s, look);
    const O = this.O, Q = this.Q, R = this.R, T = this.T, seen = this.seen ||= new Set(), run = this.run ||= new Set(), h = this.heap;
    seen.clear(); run.clear();
    const P00 = A.P00 && this.ok ? A.P00 + (B.P00 - A.P00) * s : B.P00, P11 = A.P11 && this.ok ? A.P11 + (B.P11 - A.P11) * s : B.P11;
    for (let j = 0; j < B.n; j++) {
      const kind = this.ok ? B.kind[j] : B.kind[j] === MOVES ? WORLD : B.kind[j]; vps[4 * j + 2] = 0; if (kind === HUD) { const z = B.near.get(j); if (z) uni[(h[B.a[j] + D_UOFF] >>> 2) + 11] = f[(B.pkt.uni + h[B.a[j] + D_UOFF] >>> 2) + 11] + z; continue; }
      const a = B.a[j], o = h[a + D_UOFF] >>> 2, i = B.to[j];
      vps[4 * j] = vps[4 * j + 1] = 0; vps[4 * j + 2] = B.w; vps[4 * j + 3] = B.h;
      if (!seen.has(o)) {                                     // draws share blocks (host/d3d8.c removes repeats): change each once
        seen.add(o);
        uni[o + 4 * HP] = 1 / B.w; uni[o + 4 * HP + 1] = 1 / B.h;      // GpuU.hp: half a pixel
        const m = 12 * j, M = B.M, N = A.M, n = 12 * i;
        if (B.skin[j]) {
          uni.fill(0, o, o + 16); uni[o] = P00; uni[o + 5] = P11; uni[o + 10] = B.z[2 * j]; uni[o + 11] = B.z[2 * j + 1]; uni[o + 14] = 1;
          const y0 = (B.pkt.uni >>> 2) + o, two = i >= 0 && A.skin[i] && s < 1, x0 = two ? (A.pkt.uni + h[A.a[i] + D_UOFF]) >>> 2 : 0, v = [0, 0, 0];
          for (let k = 4 * BONES; k < 4 * (BONES + 3 * NBONE); k += 12) for (let r = 0; r < 4; r++) {
            const w = r === 3 ? 1 : 0; for (let c = 0; c < 3; c++) { v[c] = f[y0 + k + 4 * c + r]; if (two) { const e = f[x0 + k + r] * R[c] + f[x0 + k + 4 + r] * R[3 + c] + f[x0 + k + 8 + r] * R[6 + c] + w * T[c]; v[c] = e + (v[c] - e) * s; } }
            for (let c = 0; c < 3; c++) uni[o + k + 4 * c + r] = v[0] * O[c] + v[1] * O[3 + c] + v[2] * O[6 + c] + w * Q[c];
          }
        } else for (let r = 0; r < 4; r++) {
          let x = M[m + 3 * r], y = M[m + 3 * r + 1], z = M[m + 3 * r + 2];
          if (kind === MOVES) {
            const e = N[n + 3 * r], g = N[n + 3 * r + 1], l = N[n + 3 * r + 2], w = r === 3 ? 1 : 0;
            const ax = e * R[0] + g * R[3] + l * R[6] + w * T[0], ay = e * R[1] + g * R[4] + l * R[7] + w * T[1], az = e * R[2] + g * R[5] + l * R[8] + w * T[2];
            x = ax + (x - ax) * s; y = ay + (y - ay) * s; z = az + (z - az) * s;
          }
          const w = r === 3 ? 1 : 0, X = x * O[0] + y * O[3] + z * O[6] + w * Q[0], Y = x * O[1] + y * O[4] + z * O[7] + w * Q[1], Z = x * O[2] + y * O[5] + z * O[8] + w * Q[2];
          uni[o + r] = X * P00; uni[o + 4 + r] = Y * P11; uni[o + 12 + r] = Z; uni[o + 8 + r] = Z * B.z[2 * j] + w * B.z[2 * j + 1];
        }
        if (i >= 0 && s < 1) {                                // lights, normals, fog, colors: between the two steps
          const x = (A.pkt.uni + h[A.a[i] + D_UOFF]) >>> 2, y = (B.pkt.uni >>> 2) + o;
          for (let k = 16; k < ROWS; k++) {
            if (k === 44) { k = 47; continue; }                   // vc[11]: Uber-VS u32 flags (never float-interpolate)
            if (k === 4 * BONES) { k = 4 * (BONES + 3 * NBONE); }
            if (k >= 980) break;                                  // pc[1..7]: Uber-PS u32 flags
            const v = f[y + k], d = v - f[x + k];
            if (d && !(k >= TEXM && k < 336 && (d > .5 || d < -.5))) uni[o + k] = v - d * (1 - s);
          }   // a scrolling texture that wrapped stays
        }
      }
      if (kind === MOVES && !h[a + D_VB_ID] && s < 1 && !run.has(h[a + D_VOFF])) {
        run.add(h[a + D_VOFF]);
        const st = h[a + D_STRIDE] >>> 2, nv = h[a + D_NVERT], x0 = (A.pkt.vtx + h[A.a[i] + D_VOFF]) >>> 2, o0 = h[a + D_VOFF] >>> 2, y0 = (B.pkt.vtx >>> 2) + o0, w = 1 - s;
        const quads = !h[a + D_NIDX] || nv < 400 && h[a + 22], g = quad(h, a, nv) || nv;
        for (let v = 0; v < nv; v += g) {
          const e = Math.min(nv, v + g); let far = 0;
          for (let k = v; k < e; k += quads ? 1 : 7) { const x = x0 + k * st, y = y0 + k * st, d = (f[y] - f[x]) ** 2 + (f[y + 1] - f[x + 1]) ** 2 + (f[y + 2] - f[x + 2]) ** 2; if (d > far) far = d; }
          if (!(far < JUMP * JUMP)) continue;
          for (let k = v; k < e; k++) { const x = x0 + k * st, y = y0 + k * st, q = o0 + k * st; for (let c = 0; c < 3; c++) vtx[q + c] = f[y + c] + (f[x + c] - f[y + c]) * w; }
        }
      }
    }
  }
}
// Sprites: one that died hands its place to another, so each one is checked alone. Vertices per sprite; 0: the draw is one body.
const quad = (h, a, nv) => h[a + D_NIDX] ? (nv < 400 && h[a + 22] ? 4 : 0) : h[a] === 4 ? 6 : 0;
const SLACK = 2 * Math.PI / 180;            // the game culls this much wider than the look may go
const REC = 32, JOB = 8;                    // words of a record and of a job
MidFrame.SLACK = SLACK; MidFrame.REC = REC; MidFrame.JOB = JOB; MidFrame.CAM = 20; MidFrame.BLOCK = BLOCK; MidFrame.HP = HP;
// build() as two compute shaders. a, b: the arenas of the packet before and of this one; o: what the draws read.
MidFrame.WGSL = `
struct Cam { o: array<vec4f, 3>, p: vec4f, s: vec4f }
struct Rec { b0: u32, a0: u32, moves: u32, pad0: u32, b: array<vec4f, 3>, a: array<vec4f, 3>, z: vec2f, slot: u32, pad: u32 }
struct Job { b0: u32, a0: u32, stride: u32, n: u32, quad: u32, p0: u32, p1: u32, p2: u32 }
@group(0) @binding(0) var<uniform> cam: Cam;
@group(0) @binding(1) var<storage, read> a: array<vec4u>;
@group(0) @binding(2) var<storage, read> b: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> o: array<vec4u>;
@group(0) @binding(4) var<storage, read> recs: array<Rec>;
@compute @workgroup_size(64) fn uni(@builtin(workgroup_id) w: vec3u, @builtin(local_invocation_index) l: u32) {
  let r = w.y * 64 + l;
  let c = &recs[w.x]; var v = b[(*c).b0 + r]; let s = cam.s.x;
  if ((*c).moves == 2) { if (r == 2) { v.w = bitcast<u32>(bitcast<f32>(v.w) + (*c).z.y); } }   // the HUD: as it is, the crosshair nearer
  else if ((*c).moves > 2 && r < 4) {        // a body with bones: the projection of this picture
    v = bitcast<vec4u>(select(select(select(vec4f(0, 0, 1, 0), vec4f(0, 0, (*c).z), r == 2), vec4f(0, cam.p.y, 0, 0), r == 1), vec4f(cam.p.x, 0, 0, 0), r == 0));
  } else if ((*c).moves > 2 && r >= ${BONES} && r < ${BONES + 3 * NBONE}) {     // each bone between its two places, then under this picture's camera
    let k = (r - ${BONES}) / 3 * 3 + ${BONES}; let q = r - k; let i = (*c).b0 + k;
    var x = bitcast<vec4f>(b[i]); var y = bitcast<vec4f>(b[i + 1]); var z = bitcast<vec4f>(b[i + 2]);
    if ((*c).moves == 4 && s < 1) {
      let j = (*c).a0 + k; let e = bitcast<vec4f>(a[j]); let g = bitcast<vec4f>(a[j + 1]); let l = bitcast<vec4f>(a[j + 2]); let m = (*c).a;
      x = mix(e * m[0].x + g * m[0].y + l * m[0].z + vec4f(0, 0, 0, m[0].w), x, s); y = mix(e * m[1].x + g * m[1].y + l * m[1].z + vec4f(0, 0, 0, m[1].w), y, s); z = mix(e * m[2].x + g * m[2].y + l * m[2].z + vec4f(0, 0, 0, m[2].w), z, s);
    }
    let o3 = select(select(cam.o[2], cam.o[1], q == 1), cam.o[0], q == 0);
    v = bitcast<vec4u>(x * o3.x + y * o3.y + z * o3.z + vec4f(0, 0, 0, o3.w));
  }
  else if (r < 4) {
    var x = (*c).b[0]; var y = (*c).b[1]; var z = (*c).b[2];
    if ((*c).moves != 0) { x = mix((*c).a[0], x, s); y = mix((*c).a[1], y, s); z = mix((*c).a[2], z, s); }
    let k = select(select(cam.o[2], cam.o[1], r == 1), cam.o[0], r == 0);
    let Z = x * cam.o[2].x + y * cam.o[2].y + z * cam.o[2].z + vec4f(0, 0, 0, cam.o[2].w);
    let X = x * k.x + y * k.y + z * k.z + vec4f(0, 0, 0, k.w);
    var c4 = Z;
    if (r == 0) { c4 = X * cam.p.x; }
    if (r == 1) { c4 = X * cam.p.y; }
    if (r == 2) { c4 = Z * (*c).z.x + vec4f(0, 0, 0, (*c).z.y); }
    v = bitcast<vec4u>(c4);
  } else if (r == ${HP}) { v = vec4u(bitcast<vec2u>(1 / cam.p.zw), v.zw); }
  else if (r < 245 && r != 11 && (*c).a0 != 0xffffffffu && s < 1) {
    let n = bitcast<vec4f>(v); let was = a[(*c).a0 + r]; let d = n - bitcast<vec4f>(was);   // the same bits stay, an infinite or missing number too
    v = select(bitcast<vec4u>(n - d * (1 - s)), v, (v == was) | ((abs(d) > vec4f(.5)) & vec4<bool>(r >= 76 && r < 84)));
  }
  o[(*c).slot * ${BLOCK} + r] = v;
}
@group(0) @binding(1) var<storage, read> va: array<u32>;
@group(0) @binding(2) var<storage, read> vb: array<u32>;
@group(0) @binding(3) var<storage, read_write> vo: array<u32>;
@group(0) @binding(4) var<storage, read> jobs: array<Job>;
fn at(a0: u32) -> vec3f { return bitcast<vec3f>(vec3u(va[a0], va[a0 + 1], va[a0 + 2])); }
fn bt(b0: u32) -> vec3f { return bitcast<vec3f>(vec3u(vb[b0], vb[b0 + 1], vb[b0 + 2])); }
@compute @workgroup_size(48) fn vtx(@builtin(workgroup_id) w: vec3u, @builtin(local_invocation_index) v: u32) {
  let j = jobs[w.x]; if (v >= j.n) { return; }
  var t = 1 - cam.s.x; let p = v * j.stride;
  if (j.quad > 0) {
    let q = v / j.quad * j.quad;
    for (var k = q; k < min(q + j.quad, j.n); k++) { let d = bt(j.b0 + k * j.stride) - at(j.a0 + k * j.stride); if (!(dot(d, d) < ${(JUMP * JUMP).toFixed(4)})) { t = 0; } }
  }
  let e = bt(j.b0 + p); var q = vec3u(vb[j.b0 + p], vb[j.b0 + p + 1], vb[j.b0 + p + 2]); if (t != 0) { q = bitcast<vec3u>(e + (at(j.a0 + p) - e) * t); }
  vo[j.b0 + p] = q.x; vo[j.b0 + p + 1] = q.y; vo[j.b0 + p + 2] = q.z;
  for (var k = 3u; k < j.stride; k++) { vo[j.b0 + p + k] = vb[j.b0 + p + k]; }
}`;
const norm = (r, i) => { const l = 1 / Math.hypot(r[i], r[i + 1], r[i + 2]); r[i] *= l; r[i + 1] *= l; r[i + 2] *= l; };
const ortho = (r, i, j) => { const d = r[i] * r[j] + r[i + 1] * r[j + 1] + r[i + 2] * r[j + 2]; for (let k = 0; k < 3; k++) r[i + k] -= d * r[j + k]; };
const cross = (r, i, j, o) => { r[o] = r[i + 1] * r[j + 2] - r[i + 2] * r[j + 1]; r[o + 1] = r[i + 2] * r[j] - r[i] * r[j + 2]; r[o + 2] = r[i] * r[j + 1] - r[i + 1] * r[j]; };
// Turns the three axes (rows of q) by `ang` about the unit vector x, y, z.
function spin(q, x, y, z, ang) {
  if (!ang) return;
  const c = Math.cos(ang), s = Math.sin(ang), t = 1 - c;
  for (let r = 0; r < 9; r += 3) {
    const a = q[r], b = q[r + 1], d = q[r + 2], k = (a * x + b * y + d * z) * t;
    q[r] = a * c + (y * d - z * b) * s + x * k; q[r + 1] = b * c + (z * a - x * d) * s + y * k; q[r + 2] = d * c + (x * b - y * a) * s + z * k;
  }
}
// Look right (yaw > 0, about world up) and down (pitch > 0, about the camera's own right axis).
function turn(q, u, yaw, pitch) { spin(q, q[0], q[1], q[2], pitch); spin(q, u[0], u[1], u[2], yaw); }
// The rotation q (rows = axes) taken a part s of the way to no rotation.
function slerpToI(q, s) {
  const c = Math.min(1, Math.max(-1, (q[0] + q[4] + q[8] - 1) / 2)), a = Math.acos(c), k = 2 * Math.sin(a);
  if (s === 1 || a < 1e-7) { q.fill(0); q[0] = q[4] = q[8] = 1; return; }
  const x = (q[5] - q[7]) / k, y = (q[6] - q[2]) / k, z = (q[1] - q[3]) / k;
  q.fill(0); q[0] = q[4] = q[8] = 1; spin(q, x, y, z, a * (1 - s));
}
// How far B's camera has turned from A's: yaw about world up u, pitch down (radians, B minus A), u in B's view space.
function turned(R, u) {
  const l = Math.hypot(u[0], u[2]) || 1, down = f => -Math.asin(Math.min(1, Math.max(-1, f[0] * u[0] + f[1] * u[1] + f[2] * u[2])));
  // Horizontal axes in B's view space: h ahead (z less its part along u), r = u x h.
  const zu = u[2]; let h = [-zu * u[0], -zu * u[1], 1 - zu * u[2]]; const n = Math.hypot(...h) || 1; h = h.map(v => v / n);
  const r = [u[1] * h[2] - u[2] * h[1], u[2] * h[0] - u[0] * h[2], u[0] * h[1] - u[1] * h[0]], f = [R[6], R[7], R[8]];
  return [-Math.atan2(f[0] * r[0] + f[1] * r[1] + f[2] * r[2], f[0] * h[0] + f[1] * h[1] + f[2] * h[2]), down([0, 0, 1]) - down(f), l];
}

// The newest mouse movement on the picture. The page counts every count it sends (web/input.js, MP_LOOK); what is no longer in the ring
// (host/input.c words 2, 3) the game has taken. X_InputDeviceMouse::update 0x519370 gives the view half of what it holds each step, and a
// count is 0.0025 pi (1.4 slider + 0.1) radians (rea/map/look_move.md). The factor is read off the pictures: how far the camera turned
// against what the filter let out. While the two do not go together (a scripted camera, no control, a limit) nothing is added.
const NOWHERE = [0, 0, 0];
class Look {
  constructor() { this.band = [.35, .35]; this.reach = 0; this.u = [0, 1, 0]; this.k = [.00628, .00628]; this.even = [0, 0]; this.q = [[], []]; this.reset(); }
  reset() { this.taken = this.pa = this.pb = null; this.acc = [0, 0]; this.out = [0, 0]; this.next = [0, 0]; this.w = [0, 0]; this.psi = 0; this.d = [0, 0]; this.c0 = [0, 0]; this.c1 = [0, 0]; this.ld = [0, 0]; this.lm = [0, 0]; this.pd = [0, 0]; this.po = [0, 0]; }
  // A packet arrived: k the MidFrame that holds it and the one before (null: a cut), the game stands still.
  step(k, h, f, at, tot) {
    const c = at.cam + 2, u = [f[c + 4], f[c + 5], f[c + 6]];
    if (at.cam && Math.abs(Math.hypot(...u) - 1) < .01) this.u = u;
    this.pa = this.pb; this.pb = null;
    if (at.band && f[at.band + 11]) this.pb = [f[at.band + 9], f[at.band + 10], f[at.band + 11]];   // the shoulders, for this step's camera (host/band.c)
    const taken = tot && at.ring ? [Atomics.load(tot, 0) - (h[at.ring + 2] | 0) | 0, Atomics.load(tot, 1) - (h[at.ring + 3] | 0) | 0] : null, last = this.taken;
    this.taken = taken; this.d = [0, 0];
    if (k) this.d = turned(k.R, this.u);
    this.psi += this.d[0];                                  // for ?midlog=1
    if (!taken || !last || (h[at.gs + 351] & 7) !== 1) { this.w = [0, 0]; this.c0 = this.c1; this.c1 = [0, 0]; this.ld = [0, 0]; this.lm = [0, 0]; this.acc = [0, 0]; this.next = [0, 0]; this.pd = [...this.d]; this.po = [0, 0]; return; }   // a scene: the mouse does not turn it
    for (let i = 0; i < 2; i++) {
      // The camera a step draws is the one the step before turned: out is what this picture shows, next what the following one will.
      const got = taken[i] - last[i], out = this.out[i] = this.next[i]; this.acc[i] += got;
      this.next[i] = got ? this.acc[i] / 2 : this.acc[i]; this.acc[i] -= this.next[i];
      if (!k) { this.w[i] = this.c0[i] = this.c1[i] = this.ld[i] = this.lm[i] = this.pd[i] = this.po[i] = 0; continue; }
      // The game also turns the camera by itself (along a wall, behind the player), slowly: what changes from one step to the next is the
      // mouse. The factor is the middle one of the last 15 changes.
      const dd = this.d[i] - this.pd[i], dout = out - this.po[i]; this.pd[i] = this.d[i]; this.po[i] = out;
      if (Math.abs(dout) >= 2 && Math.abs(this.d[i]) < .6) {
        const q = this.q[i]; q.push(dd / dout); if (q.length > 15) q.shift();
        const v = [...q].sort((x, y) => x - y), m = v[v.length >> 1];
        if (v.length > 6 && Math.abs(m) > 5e-4 && Math.abs(m) < .015 && Math.abs(v[v.length * 3 >> 2] - v[v.length >> 2]) < .15 * Math.abs(m)) this.k[i] = m;
      }
      // Judged over two steps: the game now and then puts part of a step's counts into the next one. Not following (a limit, a wall): out at once.
      const mine = this.k[i] * out, d2 = this.d[i] + this.ld[i], m2 = mine + this.lm[i]; this.ld[i] = this.d[i]; this.lm[i] = mine;
      const still = Math.abs(m2) > .012 && Math.abs(d2) < .3 * Math.abs(m2), big = still || Math.abs(d2 - m2) > .04 + .5 * Math.abs(m2);
      this.w[i] = still ? 0 : big ? Math.max(0, this.w[i] - .34) : Math.min(1, this.w[i] + .34);
      // The camera's turn that is not the mouse (a swing by itself, a step's uneven share) reaches the picture over a few steps, not as a jolt.
      this.c0[i] = this.c1[i]; this.c1[i] = Math.max(-.1, Math.min(.1, .6 * (this.c1[i] - (this.d[i] - mine)))) * this.w[i];
    }
  }
  // For the picture drawn now. The counts come in lumps (a mouse report every 1 to 8 ms against the screen's beat) and the game evens them out
  // with its half per step; here the same half goes per 11 ms, whatever the screen's rate: 8 ms late on average, against the game's 33.
  at(tot, now, s) {
    const a = 1 - .5 ** (Math.min(50, now - (this.when ?? 0)) / 11); this.when = now;
    for (let i = 0; tot && i < 2; i++) { const e = Atomics.load(tot, i) - this.even[i]; this.even[i] += Math.abs(e) < .1 || Math.abs(e) > 2000 ? e : e * a; }
    const p = i => this.taken && this.w[i] ? this.w[i] * this.k[i] * (this.even[i] - this.taken[i] + this.acc[i] + this.next[i]) : 0;
    const lim = (x, i) => Math.max(-this.band[i], Math.min(this.band[i], x));   // what the game's list was made for
    const c = i => this.c0[i] + (this.c1[i] - this.c0[i]) * s;
    return { band: this.reach ? this.band : null, reach: this.reach, u: this.u, piv: this.pb || NOWHERE, piva: this.pb && this.pa || this.pb || NOWHERE, yaw: lim(p(0) + c(0), 0), pitch: lim(p(1) + c(1), 1), myaw: this.w[0] * this.k[0] * this.out[0], mpitch: this.w[1] * this.k[1] * this.out[1] };
  }
  state() { return { k: this.k.map(x => +x.toFixed(6)), w: this.w, d: this.d.map(x => +x.toFixed(5)), out: this.out, piv: (this.pb || NOWHERE).map(x => +x.toFixed(3)), u: this.u.map(x => +x.toFixed(3)) }; }
}
root.MidFrame = MidFrame; root.MidLook = Look; MidFrame.turned = turned;
})(globalThis);
