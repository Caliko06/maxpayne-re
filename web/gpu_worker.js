// Dedicated OffscreenCanvas WebGPU worker wrapper for web/gpu.js (ported from Mafia II).
// Moves WebGPU command-ring consumption, shader/pipeline compilation, texture/buffer uploads and
// swapchain presentation off the browser UI main thread onto its own worker thread, waking directly
// on the shared GpuBox sequence counter (Atomics.wait / Atomics.waitAsync).
// Falls back cleanly to main-thread startGpu() for WebGL 2, Safari/browsers without OffscreenCanvas WebGPU,
// or ?gpuworker=0.
'use strict';

// gpu.js keep (what a new device needs) goes to disk as it changes, and comes back from there (web/store.js, at the other end of port).
const newKeep = () => ({ tex: new Map(), bufs: new Map(), shaders: new Map(), decls: new Map(), gamma: null, rebuilds: 0, bytes: 0, side: Infinity, dead: [], reads: new Set(), pkt: -1 });
function keepPort(port, keep, gpu) {
  port.onmessage = ({ data: m }) => {
    const d = keep.dirty ||= { tex: new Set(), bufs: new Set(), code: true };
    if (m.type === 'all') { for (const id of keep.tex.keys()) d.tex.add(id); for (const id of keep.bufs.keys()) d.bufs.add(id); d.code = true; return; }
    if (m.type === 'done') { keep.far?.done(); return; }
    if (m.type === 'yield') { keep.far?.drop(); keep.far = null; for (const k of keep.tex.values()) k.far = null; port.postMessage({}); return; }      // the disk is full
    if (m.type !== 'take') return;
    const parts = [], tex = [], bufs = []; let at = 0;
    const add = x => { const o = at; parts.push(x); at += (x.length + 3) & ~3; return [o, x.length]; };
    for (const id of d.bufs) { if (at > m.max) break; d.bufs.delete(id); const b = keep.bufs.get(id); bufs.push([id, b ? [b.size, b.isIdx, ...add(b.data)] : null]); }
    for (const id of d.tex) { if (at > m.max) break; d.tex.delete(id); const k = keep.tex.get(id); tex.push([id, !k ? null : k.target ? { ...k } : { w: k.w, h: k.h, levels: k.levels, bc: k.bc, raw: k.raw, jpg: k.jpg, rough: k.rough, late: k.late, mips: Array.from(k.mips, x => x ? [x.w, x.th, ...add(x.data)] : 0), far: k.far }]); }
    const out = new Uint8Array(at); let o = 0;
    for (const x of parts) { out.set(x, o); o += (x.length + 3) & ~3; }
    const more = d.tex.size + d.bufs.size > 0, code = d.code && !more ? { shaders: [...keep.shaders], decls: [...keep.decls], pipes: [...keep.pipes || []] } : null;
    if (code) d.code = false;
    port.postMessage({ tex, bufs, data: out.buffer, more, code, gamma: keep.gamma ? [...keep.gamma] : null, side: keep.side === Infinity ? 0 : keep.side, bytes: keep.bytes, first: gpu()?.recent?.(), over: !!keep.over, hd: keep.far?.asked(m.max !== Infinity) }, [out.buffer]);
  };
}
// keep.far: the texture levels that do not fit in memory (gpu.js KEEP_MAX), in OPFS born/hd.<n>. A place is used again only when no world on disk
// names it: what was let go before a 'take' is free once web/store.js says that take is 'done'. used: the places a woken world names.
// It may take FAR_MAX and a quarter of what the browser still gives us: raw texels of one HD level are 1.7 GB, and a game save needs room too.
const FAR_MAX = 256 << 20;
async function openFar(name, used = []) {
  const { quota = 0, usage = 0 } = await navigator.storage.estimate().catch(() => ({})), most = Math.min(FAR_MAX, Math.max(0, quota - usage) / 4);
  const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born', { create: true }), h0 = await d.getFileHandle(name, { create: true });
  let h; for (let k = 0; !h; k++) try { h = await h0.createSyncAccessHandle(); } catch (e) { if (k > 200) throw e; await new Promise(r => setTimeout(r, 10)); }
  const room = n => (n + 4095) & ~4095, holes = new Map(), hole = (at, n) => holes.get(n)?.push(at) ?? holes.set(n, [at]);
  let end = 0, gone = [], asked = [], dirty = false;
  for (const [, , at, n] of used.sort((a, b) => a[2] - b[2])) { if (at > end) hole(end, at - end); end = at + room(n); }
  return { name,
    put(d) { let at = holes.get(room(d.length))?.pop(); if (at === undefined) { if (end + room(d.length) > most) return -1; at = end; end += room(d.length); } dirty = true;
      try { return h.write(d, { at }) === d.length ? at : -1; } catch { return -1; } },      // a full disk: that level comes back smaller, as without the file
    get(at, n) { const o = new Uint8Array(n); h.read(o, { at }); return o; },
    free: ([, , at, n]) => gone.push([at, room(n)]),
    drop() { h.truncate(0); h.close(); },
    asked(still) { if (dirty && still) { h.flush(); dirty = false; } asked.push(...gone.splice(0)); return name; },
    done() { for (const [at, n] of asked.splice(0)) hole(at, n); } };
}
// The rest of a seed's textures (web/gpu.js lateStart), away from the thread that draws: one file read as it comes, each texture handed over in the form it
// goes to the card. as: 'words' (coefficients, the normal load's own way), 'chain' (guest texels of every level), 'pic' (WebGL 2), '' (blocks as they are).
// Not more than LATE_OUT at a time wait for the renderer.
const LATE_OUT = 6, lateSrc = typeof document === 'undefined' ? self.location.href : document.currentScript?.src, lateGpu = () => typeof document === 'undefined' ? gpuSrc : document.querySelector('script[src$="gpu.js"]')?.src;
let gpuSrc = '';
const lateWorker = () => { const w = new Worker(lateSrc), post = w.postMessage.bind(w); w.postMessage = m => post(m ? { ...m, gpu: lateGpu() } : { type: 'room' }); return w; };
globalThis.lateWorker = lateWorker;
let lateRoom = LATE_OUT, lateWake = null;
async function lateMain({ url, list, gpu }) {
  if (list.some(x => x.as === 'chain' || x.as === 'pic')) importScripts(new URL(gpu, self.location.href).href);
  let k = 0, why = '';
  for (let turn = 0; k < list.length && turn < 6; turn++) {
    if (turn) await new Promise(ok => setTimeout(ok, 500 << turn));
    try {
      const r = await fetch(url, { credentials: 'same-origin' }); if (!r.ok) { why = 'HTTP ' + r.status; if (r.status === 404 || r.status === 410) break; continue; }
      const rd = r.body.getReader(); let c = new Uint8Array(0), at = 0;                         // c: the piece in hand, at: its place in the file
      const read = async (lo, d) => { for (let o = 0; o < d.length;) { if (at + c.length <= lo + o) { at += c.length; const x = await rd.read(); if (x.done) throw new Error('the file is short'); c = x.value; continue; } const s = c.subarray(lo + o - at, lo + d.length - at); d.set(s, o); o += s.length; } };
      for (; k < list.length; k++) {
        const x = list[k], parts = x.parts.map(([, n]) => new Uint8Array(n)); for (const [i, [o]] of x.parts.entries()) await read(o, parts[i]);
        const m = { id: x.id, parts }, give = parts.map(d => d.buffer);
        if (x.as === 'words') { m.words = parts.map(jpegWords); if (m.words.includes(null)) { delete m.words; x.as = 'chain'; if (typeof jpegPics === 'undefined') importScripts(new URL(gpu, self.location.href).href); } else give.push(...m.words.map(w => w.buffer)); }
        if (x.as === 'chain' || x.as === 'pic') {
          const pics = await jpegPics({ mips: parts.map(data => ({ data })) });
          if (x.as === 'pic') { m.pic = pics[0]; give.push(m.pic); }
          else { let px = await jpegTexels(pics, x.w, x.h); m.chain = []; for (let l = 0; l < x.levels; l++) { if (l) px = halve(px, Math.max(1, x.w >> l - 1), Math.max(1, x.h >> l - 1)); m.chain.push(new Uint8Array(px.buffer)); give.push(px.buffer); } }
        }
        while (!lateRoom) await new Promise(ok => { lateWake = ok; });
        lateRoom--; self.postMessage(m, give);
      }
      rd.cancel().catch(() => {});
    } catch (e) { why = String(e?.message || e); }
  }
  self.postMessage({ end: k < list.length ? why || 'gave up' : '' });
}
// A baseline JPEG taken apart: host/jcoef.c jc_unpack in JavaScript, word for word the same (host/jcoef.h has the layout). null: not a file it takes.
// All components of one size, as host/jtex.c asks, but that size may be 1x2 (most of the game's HD pictures): an MCU then holds two positions.
const ZZ = Uint8Array.of(0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63);
function jpegWords(d) {
  const len = d.length, q = [0, 1, 2, 3].map(() => new Uint32Array(64)), ht = [], cq = [0, 0, 0], cid = [0, 0, 0], cd = [], ca = []; let W = 0, H = 0, ri = 0, at = 2, hs = 0, vs = 0;
  if (len < 4 || d[0] !== 255 || d[1] !== 216) return null;
  for (;;) {
    while (at + 1 < len && d[at] === 255 && d[at + 1] === 255) at++;
    if (at + 4 > len || d[at] !== 255) return null;
    const m = d[at + 1], n = d[at + 2] << 8 | d[at + 3], e = at + 2 + n; let s = at + 4; if (n < 2 || e > len) return null; at = e;
    if (m === 0xdb) while (s < e) { const id = d[s] & 15, wide = d[s++] >> 4; if (id > 3 || wide > 1 || s + 64 * (1 + wide) > e) return null; for (let i = 0; i < 64; i++, s += 1 + wide) q[id][ZZ[i]] = wide ? d[s] << 8 | d[s + 1] : d[s]; }
    else if (m === 0xc4) while (s < e) {      // look: the next 16 bits -> code length << 8 | symbol, 0 = no such code
      if (s + 17 > e) return null; const id = d[s] & 15, cl = d[s] >> 4; let v = s + 17, code = 0; const look = new Uint16Array(65536); if (id > 3 || cl > 1) return null;
      for (let l = 1; l <= 16; l++, code <<= 1) for (let i = d[s + l]; i--; code++) { if (v >= e || code >= 1 << l) return null; look.fill(l << 8 | d[v++], code << 16 - l, code + 1 << 16 - l); }
      ht[cl * 4 + id] = look; s = v;
    } else if (m === 0xc0 || m === 0xc1) {
      if (e - s < 15 || d[s] !== 8 || d[s + 5] !== 3) return null; H = d[s + 1] << 8 | d[s + 2]; W = d[s + 3] << 8 | d[s + 4]; hs = d[s + 7] >> 4; vs = d[s + 7] & 15;
      for (let i = 0; i < 3; i++) { cid[i] = d[s + 6 + 3 * i]; cq[i] = d[s + 8 + 3 * i] & 3; if (d[s + 7 + 3 * i] !== d[s + 7]) return null; }
    } else if (m === 0xdd) { if (n !== 4) return null; ri = d[s] << 8 | d[s + 1]; } else if (m >= 0xc2 && m <= 0xcf) return null;
    else if (m === 0xda) { if (!W || !H || n < 12 || d[s] !== 3) return null; for (let i = 0; i < 3; i++) { if (d[s + 1 + 2 * i] !== cid[i]) return null; cd[i] = ht[d[s + 2 + 2 * i] >> 4 & 3]; ca[i] = ht[4 + (d[s + 2 + 2 * i] & 3)]; if (!cd[i] || !ca[i]) return null; } break; }
  }
  if (!hs || !vs || hs * vs > 4 || W > 8192 || H > 8192) return null;
  const mx = Math.ceil(W / (8 * hs)), my = Math.ceil(H / (8 * vs)), bw = mx * hs, bh = my * vs, np = bw * bh, nb = hs * vs, rec = new Uint32Array(2 * np + 2), cnt = nb > 1 ? new Uint32Array(np) : null;
  let ac = new Uint16Array(len + 4096), nac = 0, buf = 0, bits = 0, end = len, ok = true, left = ri; const dc = [0, 0, 0], dcs = new Int32Array(12), part = new Uint16Array(12 * 126), np1 = new Uint32Array(12);
  const fill = () => { while (bits <= 24) { let v = 0; if (at < end) { v = d[at]; if (v === 255) { if (at + 1 < end && d[at + 1] === 0) at += 2; else { v = 0; end = at; } } else at++; } buf = buf << 8 | v; bits += 8; } };      // at a marker or past the end: zeros
  const sym = t => { if (bits < 16) fill(); const e = t[buf >>> bits - 16 & 65535]; if (!e) { ok = false; return 0; } bits -= e >> 8; return e & 255; };
  const ext = s => { if (bits < s) fill(); bits -= s; const r = buf >>> bits & (1 << s) - 1; return r < 1 << s - 1 ? r - (1 << s) + 1 : r; };
  for (let mcu = 0; mcu < mx * my; mcu++) {
    if (ri && !left--) { while (at + 1 < len && !(d[at] === 255 && (d[at + 1] & 0xf8) === 0xd0)) at++; if (at + 1 >= len) return null; at += 2; end = len; buf = bits = 0; dc.fill(0); left = ri - 1; }
    for (let c = 0; c < 3; c++) for (let k = 0; k < nb; k++) {
      const x = 3 * k + c, o = 126 * x; let n = o, s = sym(cd[c]); if (s > 15) return null; if (s) dc[c] += ext(s); dcs[x] = dc[c];
      for (let i = 1, t = ca[c]; i < 64; i++) { const rs = sym(t); s = rs & 15; if (!s) { if (rs >> 4 !== 15) break; i += 15; continue; } i += rs >> 4; if (i > 63) return null; const v = ext(s), tag = ZZ[i] << 8 | c << 14; if (v > -128 && v < 128) part[n++] = tag | v & 255; else { part[n++] = tag | 128; part[n++] = v; } }
      np1[x] = n - o;
    }
    if (!ok) return null;
    const y = mcu / mx | 0, x = mcu % mx;
    for (let k = 0; k < nb; k++) {
      if (nac + 400 > ac.length) { const x = new Uint16Array(ac.length * 2); x.set(ac); ac = x; }
      const p = (y * vs + (k / hs | 0)) * bw + x * hs + k % hs, n0 = nac; for (let c = 0; c < 3; c++) for (let i = 126 * (3 * k + c), e = i + np1[3 * k + c]; i < e;) ac[nac++] = part[i++];
      if (cnt) cnt[p] = nac - n0; rec[2 * p] = n0 | dcs[3 * k] << 28; rec[2 * p + 1] = dcs[3 * k] >> 4 & 255 | (dcs[3 * k + 1] & 4095) << 8 | dcs[3 * k + 2] << 20;
    }
  }
  if (cnt) { const o = new Uint16Array(nac); let n = 0; for (let p = 0; p < np; p++) { const a = rec[2 * p] & 0xfffffff; o.set(ac.subarray(a, a + cnt[p]), n); rec[2 * p] = rec[2 * p] & 0xf0000000 | n; n += cnt[p]; } ac = o; }      // positions row by row again
  rec[2 * np] = nac; const acw = 200 + rec.length, out = new Uint32Array(acw + (nac + 1 >> 1)); out.set([W, H, bw, bh, acw, out.length]); for (let c = 0; c < 3; c++) out.set(q[cq[c]], 8 + 64 * c);
  out.set(rec, 200); new Uint16Array(out.buffer, 4 * acw).set(ac.subarray(0, nac)); return out;
}
const hasFar = typeof document === 'undefined' && typeof FileSystemSyncAccessHandle !== 'undefined';
async function bornKeep(on, port, search = '') {
  const keep = newKeep(), canFar = hasFar && !/[?&]hdfile=0/.test(search);      // ?hdfile=0: as a browser without it (test)
  if (!on) { if (port && canFar) keep.far = await openFar('hd.' + Date.now().toString(36)).catch(() => null); return keep; }
  keep.tl = [];
  const { gpu: x, slot, code, codeData, gpuBuf } = await new Promise(ok => { port.onmessage = ({ data }) => ok(data); });
  let c, data;
  if (gpuBuf && codeData) {
    c = codeData; data = gpuBuf;
  } else {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'), f = await d.getFileHandle('gpu.' + slot);
    const bytes = async () => {                 // a worker reads it whole in one call; the page only has the Blob way
      if (!f.createSyncAccessHandle || typeof document !== 'undefined') return (await f.getFile()).arrayBuffer();
      let h; for (let k = 0; !h; k++) try { h = await f.createSyncAccessHandle(); } catch (e) { if (k > 200) throw e; await new Promise(r => setTimeout(r, 10)); }      // the page before a reload may still hold it
      const out = new Uint8Array(h.getSize());
      try { for (let o = 0; o < out.length;) { const n = h.read(out.subarray(o, o + (8 << 20)), { at: o }); if (n <= 0) throw new Error('short read'); o += n; self.postMessage({ type: 'read', n }); } } finally { h.close(); }
      return out.buffer;
    };
    [c, data] = await Promise.all([d.getFileHandle(code).then(h => h.getFile()).then(h => h.text()).then(JSON.parse), bytes()]);
  }
  const cut = (at, n) => new Uint8Array(data, at, n);
  for (const [id, k] of x.tex) { if (!k.target) k.mips = k.mips.map(m => m ? { w: m[0], th: m[1], data: cut(m[2], m[3]) } : undefined); keep.tex.set(id, k); }
  for (const [id, [size, isIdx, at, n]] of x.bufs) keep.bufs.set(id, { size, isIdx, data: cut(at, n) });
  keep.pipes = new Map(c.pipes); keep.shaders = new Map(c.shaders); keep.decls = new Map(c.decls); keep.bytes = x.bytes; keep.side = x.side || Infinity;
  keep.dirty = { tex: new Set(), bufs: new Set(), code: false };
  if (x.tex.some(([, k]) => k.late)) { keep.bytes = 0; for (const k of keep.tex.values()) for (const m of k.mips || []) if (m) keep.bytes += m.data.length; for (const b of keep.bufs.values()) keep.bytes += b.data.length; }      // the head counts what a seed leaves out
  if (x.first) keep.first = { tex: new Set(x.first.tex), bufs: new Set(x.first.bufs) };
  for (const id of keep.first?.tex || []) { const k = keep.tex.get(id); if (k?.jpg && !k.mips[2]) k.pics = jpegPics(k); }      // decoded while the device starts
  if (x.gamma) keep.gamma = Uint8Array.from(x.gamma);
  if (canFar) keep.far = await openFar(x.hd || 'hd.' + Date.now().toString(36), x.hd ? x.tex.flatMap(([, k]) => (k.far || []).filter(Boolean)) : []).catch(() => null);
  return keep;
}

// go: a promise, when the renderer starts before the engine (web/born.js); no packet is read until it resolves.
async function startGpuWorker(M, canvas, report, onFirst, onPacket, go) {
  const params = new URLSearchParams(location.search);
  let forceGl = false;
  try { forceGl = sessionStorage.getItem('mp.forceWebGL2') === '1'; } catch { /* storage off */ }
  // ?workerGl=1: opt in to the worker with the WebGL 2 shim (gpu.js gpuAdapter imports webgpu_gl.js there).
  const workerGl = params.get('workerGl') === '1';
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  let canWorker = (workerGl ? typeof OffscreenCanvas !== 'undefined'
      : !forceGl && params.get('gl') !== 'webgl2' && !(ios && params.get('gl') !== 'webgpu') && typeof navigator !== 'undefined' && !!navigator.gpu) &&
    params.get('gpuworker') !== '0' &&
    !navigator.gpu_js &&
    typeof Worker !== 'undefined' &&
    typeof SharedArrayBuffer !== 'undefined' &&
    M.HEAPU8.buffer instanceof SharedArrayBuffer &&
    typeof canvas?.transferControlToOffscreen === 'function';

  // Probe native WebGPU adapter before transferring the canvas off-thread: returning Windows players (MPBorn.on)
  // skip index.html's gpuAdapter() probe, and navigator.gpu can exist while requestAdapter() returns null.
  // Without this probe, the worker starts without workerGl and throws 'WebGPU: no adapter'.
  if (canWorker && !workerGl) {
    const native = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility' }).catch(() => null);
    if (!native) {
      canWorker = false;
      report('gpu_worker.js: WebGPU requestAdapter() returned null; falling back to main-thread WebGL 2');
    }
  }

  let off = null;
  const fallbackClone = canvas.cloneNode ? canvas.cloneNode(false) : null;
  if (canWorker) {
    try {
      off = canvas.transferControlToOffscreen();
    } catch (e) {
      canWorker = false;
      report('gpu_worker.js: transferControlToOffscreen failed (' + (e?.message || e) + '); main thread');
    }
  }

  // On the page (WebGL 2, or no worker) a rebuild draws on a new canvas under the first one, which keeps size, focus and input.
  let under = null;
  const born = !!go, port = globalThis.MPBorn?.keepPort, pageKeep = canWorker ? null : await bornKeep(born, port);      // the page holds what the worker holds below
  let pageGpu = null;
  if (!canWorker && port) keepPort(port, pageKeep, () => pageGpu);
  if (!canWorker) return startGpu(M, canvas, report, onFirst, onPacket, pageKeep, {
    ...(go ? { go, onWoken: (tl, c, done) => { globalThis.MPBorn?.woken(tl); done().then(() => globalThis.MPBorn?.glass(performance.now())); } } : {}),
    onHandle: g => { pageGpu = g; },
    onAspect: (w, h) => { canvas.gameW = w; canvas.gameH = h; },
    ...(fallbackClone ? { freshCanvas: async () => {
      const c = fallbackClone.cloneNode(false);
      c.removeAttribute('id');
      c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none';
      under?.remove(); canvas.before(c); under = c;
      canvas.style.opacity = '0';
      return c;
    } } : {}),
  });

  // Zero-copy shared pace counters so telemetry.js, touch.js, crash.js and blink_live.mjs read RN_PACE unchanged.
  const paceSab = new SharedArrayBuffer(20);
  const paceHdr = new Int32Array(paceSab, 0, 5);
  globalThis.RN_PACE = {
    worker: true,
    get shown() { return Atomics.load(paceHdr, 0); },
    get dropped() { return Atomics.load(paceHdr, 1); },
    get repeats() { return Atomics.load(paceHdr, 2); },
    get late() { return Atomics.load(paceHdr, 3); },
    get fit() { return Atomics.load(paceHdr, 4); }, set fit(v) { Atomics.store(paceHdr, 4, v); },
  };

  const workerUrl = document.querySelector('script[src$="gpu_worker.js"]')?.src || 'gpu_worker.js';
  const gpuUrl = document.querySelector('script[src$="gpu.js"]')?.src || 'gpu.js';
  const worker = new Worker(workerUrl);
  // The worker has no sessionStorage: a forced WebGL 2 travels in the search string.
  const search = new URLSearchParams(location.search);
  if (forceGl) search.set('gl', 'webgl2');
  go?.then(() => worker.postMessage({ type: 'go' }));
  const sendSize = () => {
    const r = canvas.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      worker.postMessage({ type: 'resize', w: r.width, h: r.height, dpr: window.devicePixelRatio || 1 });
    }
  };
  let ro = null, live = null;                  // live: the canvas a rebuild draws on
  const onVis = () => worker.postMessage({ type: 'hidden', hidden: document.hidden });

  const initOk = await new Promise((resolve, reject) => {
    let settled = false;
    worker.onmessage = ({ data }) => {
      if (!data) return;
      if (data.type === 'ready') {
        if (!settled) { settled = true; resolve(true); }
      } else if (data.type === 'init_error') {
        if (!settled) { settled = true; reject(new Error(data.message || 'worker init failed')); }
      } else if (data.type === 'log') {
        report(data.text);
      } else if (data.type === 'read') {
        globalThis.MPBorn?.read(data.n);
      } else if (data.type === 'drawn') {
        globalThis.MPBorn?.glass(data.at);
      } else if (data.type === 'woken') {
        globalThis.MPBorn?.woken(data.tl, data.blob);
      } else if (data.type === 'first') {
        onFirst?.();
      } else if (data.type === 'aspect') {
        canvas.gameW = data.w; canvas.gameH = data.h;
        sendSize();
      } else if (data.type === 'packet') {
        onPacket?.(data.pk, data.t, data.runMs);
      } else if (data.type === 'screen_frame') {
        globalThis.RN_SCREEN_FRAME = data.frame;
      } else if (data.type === 'lost') {
        MPResume.lost(data.stop, data.gl);
      } else if (data.type === 'fresh_canvas') {
        // The new canvas shows the picture; the first one stays above it, clear, with its size, focus and input listeners.
        const c = fallbackClone.cloneNode(false);
        c.removeAttribute('id');
        c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none';
        live?.remove();
        canvas.before(c); live = c;
        canvas.style.opacity = '0';
        const o = c.transferControlToOffscreen();
        worker.postMessage({ type: 'canvas', canvas: o }, [o]);
      } else if (data.type === 'force_webgl2') {
        try { sessionStorage.setItem('mp.forceWebGL2', '1'); } catch { /* storage off */ }
      }
    };
    worker.onerror = e => {
      const msg = e?.message || 'gpu_worker.js error';
      if (!settled) {
        e?.preventDefault?.();
        settled = true;
        reject(new Error(msg));
      } else {
        report('STOP gpu_worker.js: ' + msg);
      }
    };
    const r = canvas.getBoundingClientRect();
    worker.postMessage({
      type: 'init',
      canvas: off,
      memory: M.wasmMemory || null,
      sab: M.wasmMemory ? null : M.HEAPU8.buffer,
      boxAddr: M._rn_gpu_mailbox() >>> 0,
      gsAddr: M._rn_gamestate_addr ? (M._rn_gamestate_addr() >>> 0) : 0,
      paceSab,
      look: globalThis.MP_LOOK || null,
      camAddr: M._rn_coop_cam ? (M._rn_coop_cam() >>> 0) : 0,
      bandAddr: M._rn_mid_band ? (M._rn_mid_band() >>> 0) : 0,
      ringAddr: M._rn_input_ring ? (M._rn_input_ring() >>> 0) : 0,
      gpuUrl, pageUrl: location.href,
      pageTimeOrigin: performance.timeOrigin,
      search: search.toString(),
      workerGl,
      video: globalThis.MP_VIDEO || null,
      deviceKind: globalThis.MP_DEVICE || 'desktop',
      cssW: r.width,
      cssH: r.height,
      dpr: window.devicePixelRatio || 1,
      hidden: document.hidden,
      wantPacket: !!onPacket,
      born, port,
    }, port ? [off, port] : [off]);
  }).catch(async err => {
    worker.terminate();
    if (born) throw err;                          // the page starts over the usual way (web/born.js)
    report('gpu_worker.js: worker WebGPU init failed (' + (err?.message || err) + '); falling back to main thread');
    let target = canvas;
    if (fallbackClone && canvas.parentNode) {
      canvas.replaceWith(fallbackClone);
      target = fallbackClone;
    }
    return { fallback: await startGpu(M, target, report, onFirst, onPacket, newKeep()) };
  });

  if (initOk && initOk.fallback) return initOk.fallback;

  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(sendSize);
    ro.observe(canvas);
  } else {
    window.addEventListener('resize', sendSize);
  }
  window.addEventListener('orientationchange', sendSize);
  window.visualViewport?.addEventListener('resize', sendSize);
  document.addEventListener('visibilitychange', onVis);
  sendSize();
  report('gpu_worker.js: OffscreenCanvas ' + (workerGl ? 'worker active (workerGl=1)' : 'WebGPU worker active'));
  return { worker: true, lose: () => worker.postMessage({ type: 'lose' }), drainFor: ms => worker.postMessage({ type: 'drain', ms }) };
}
globalThis.startGpuWorker = startGpuWorker;

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let gpu = null, onCanvas = null, keep = null, onGo = null;
  const go = new Promise(ok => { onGo = ok; });
  self.onmessage = async ({ data }) => {
    if (!data) return;
    if (data.type === 'late') return lateMain(data);
    if (data.type === 'room') { lateRoom++; lateWake?.(); lateWake = null; return; }
    if (data.type === 'init') {
      try {
        gpuSrc = data.gpuUrl || 'gpu.js';
        importScripts(data.gpuUrl || 'gpu.js');
        const buf = data.memory ? data.memory.buffer : data.sab;
        const M = {
          wasmMemory: data.memory || null,
          HEAPU8: new Uint8Array(buf),
          HEAP32: new Int32Array(buf),
          HEAPU32: new Uint32Array(buf),
          HEAPF32: new Float32Array(buf),
          _rn_gpu_mailbox: () => data.boxAddr,
          _rn_gamestate_addr: () => data.gsAddr,
        };
        keep = await bornKeep(data.born, data.port, data.search);
        if (data.port) keepPort(data.port, keep, () => gpu);
        const onPacket = data.wantPacket ? (pk, t, runMs) => {
          self.postMessage({ type: 'packet', pk: { ...pk }, t, runMs });
        } : null;
        gpu = await startGpu(
          M,
          data.canvas,
          text => self.postMessage({ type: 'log', text }),
          () => self.postMessage({ type: 'first' }),
          onPacket,
          keep,
          {
            search: data.search, pageUrl: data.pageUrl,
            workerGl: !!data.workerGl,
            video: data.video,
            deviceKind: data.deviceKind,
            cssW: data.cssW,
            cssH: data.cssH,
            dpr: data.dpr,
            hidden: data.hidden,
            gsAddr: data.gsAddr,
            paceSab: data.paceSab,
            look: data.look, camAddr: data.camAddr, bandAddr: data.bandAddr, ringAddr: data.ringAddr,
            timeOriginDelta: performance.timeOrigin - data.pageTimeOrigin,
            onAspect: (w, h) => self.postMessage({ type: 'aspect', w, h }),
            onScreenFrame: frame => self.postMessage({ type: 'screen_frame', frame }),
            freshCanvas: () => new Promise(ok => { onCanvas = ok; self.postMessage({ type: 'fresh_canvas' }); }),
            go: data.born ? go : null,
            onWoken: (tl, canvas, done) => { done().then(() => self.postMessage({ type: 'drawn', at: performance.now() + performance.timeOrigin - data.pageTimeOrigin }), () => {}); const shot = /born_shot/.test(data.search) ? canvas.convertToBlob() : Promise.resolve(null); shot.then(blob => self.postMessage({ type: 'woken', tl, blob })); },
            onHandle: h => { gpu = h; },
            onLost: (stop, gl) => self.postMessage({ type: 'lost', stop, gl: !!gl }),
            onForceWebGL2: () => self.postMessage({ type: 'force_webgl2' }),
          }
        );
        self.postMessage({ type: 'ready' });
      } catch (e) {
        self.postMessage({ type: 'init_error', message: String(e?.stack || e?.message || e) });
      }
      return;
    }
    if (data.type === 'resize') {
      gpu?.setViewport(data.w, data.h, data.dpr);
      return;
    }
    if (data.type === 'go') { onGo(); return; }
    if (data.type === 'canvas') { onCanvas?.(data.canvas); onCanvas = null; return; }
    if (data.type === 'lose') { gpu?.lose(); return; }
    if (data.type === 'drain') { gpu?.drainFor(data.ms); return; }
    if (data.type === 'hidden') {
      gpu?.setHidden(data.hidden);
      return;
    }
  };
}
