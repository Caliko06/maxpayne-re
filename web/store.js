// The running game on disk, always a few seconds old: only what changed is written, and the game stands still a few milliseconds.
// A worker of web/born.js; three more of this file help it to look for changes. OPFS born/:
//   world.<s>  4 KB pages of the guest and of the host tables (host/moment.c op 6), in the order of head.runs
//   gpu.<s>    texture and buffer bytes, where head.gpu says     code.<n>  shaders, declarations, pipelines
//   hd.<n>     the largest texture levels, written by the renderer itself (web/gpu_worker.js keep.far); head.gpu.hd names it
//   wal        the last change, whole, before it goes into world.<s>: a page closed half way through a write loses nothing
//   head0/1    what is in the other files; the one with the higher seq counts
//   engine0/1/2  the engine and web/out/maxpayne.warm.bin: a world is only good for its own engine
// A new level changes everything: it is copied while the game runs, over and over until little is left to change, into the other <s>.
'use strict';
const PAGE = 4096, META = 1 << 20, METAPAGES = 8192, STAGE = 4096, HELP = 3, MAGIC = 0x4d505731;
const J = 0, DONE = 1, NEXT = 2, STAGED = 3, OVER = 4, CHUNKS = 5, EXACT = 6;           // words of S.ctl
const HASH = 'AGFzbQEAAAABBgFgAX8BfAISAQNlbnYGbWVtb3J5AgMBgIAEAwIBAAcFAQFoAAAKnwcBnAcDAX4EewJ//QwBAAAAAgAAAAMAAAAEAAAAIQL9DAUAAAAGAAAABwAAAAgAAAAhA/0MCQAAAAoAAAALAAAADAAAACEE/QwNAAAADgAAAA8AAAAQAAAAIQVBgH8hBwNAIAAgB2oiBkHwAWr9AAAA/Qx3yuuFd8rrhXfK64V3yuuF/bUBIAZBsAFq/QAAAP0Md8rrhXfK64V3yuuFd8rrhf21ASAF/a4BIgVBDf2rASAFQRP9rQH9UP0MsXk3nrF5N56xeTeesXk3nv21Af2uASIFQQ39qwEgBUET/a0B/VD9DLF5N56xeTeesXk3nrF5N579tQEhBSAGQeABav0AAAD9DHfK64V3yuuFd8rrhXfK64X9tQEgBkGgAWr9AAAA/Qx3yuuFd8rrhXfK64V3yuuF/bUBIAT9rgEiBEEN/asBIARBE/2tAf1Q/QyxeTeesXk3nrF5N56xeTee/bUB/a4BIgRBDf2rASAEQRP9rQH9UP0MsXk3nrF5N56xeTeesXk3nv21ASEEIAZB0AFq/QAAAP0Md8rrhXfK64V3yuuFd8rrhf21ASAGQZABav0AAAD9DHfK64V3yuuFd8rrhXfK64X9tQEgA/2uASIDQQ39qwEgA0ET/a0B/VD9DLF5N56xeTeesXk3nrF5N579tQH9rgEiA0EN/asBIANBE/2tAf1Q/QyxeTeesXk3nrF5N56xeTee/bUBIQMgBkHAAWr9AAAA/Qx3yuuFd8rrhXfK64V3yuuF/bUBIAZBgAFq/QAAAP0Md8rrhXfK64V3yuuFd8rrhf21ASAC/a4BIgJBDf2rASACQRP9rQH9UP0MsXk3nrF5N56xeTeesXk3nv21Af2uASICQQ39qwEgAkET/a0B/VD9DLF5N56xeTeesXk3nrF5N579tQEhAiAHQYABaiIHQYAfSQ0ACyAC/R0AQsXP2bLx5brqJ4VCh5Wvr5i23puef34iAUIdiCAC/R0BhSABhUKHla+vmLbem55/fiIBQh2IIAP9HQCFIAGFQoeVr6+Ytt6bnn9+IgFCHYggA/0dAYUgAYVCh5Wvr5i23puef34iAUIdiCAE/R0AhSABhUKHla+vmLbem55/fiIBQh2IIAT9HQGFIAGFQoeVr6+Ytt6bnn9+IgFCHYggBf0dAIUgAYVCh5Wvr5i23puef34iAUIdiCAF/R0BhSABhUKHla+vmLbem55/fiIBQiiIIAFCC4iFQgF8ugsApgEPdGFyZ2V0X2ZlYXR1cmVzCisHYXRvbWljcysPbXV0YWJsZS1nbG9iYWxzKxNub250cmFwcGluZy1mcHRvaW50KwdzaW1kMTI4KwtidWxrLW1lbW9yeSsIc2lnbi1leHQrD3JlZmVyZW5jZS10eXBlcysKbXVsdGl2YWx1ZSsPYnVsay1tZW1vcnktb3B0KxZjYWxsLWluZGlyZWN0LW92ZXJsb25n';
let S = null, h = null, hs = null;
async function share(m) {                                 // {memory, ctl, chunks, hashes, stage (a memory), pno, pages}
  const bytes = Uint8Array.from(atob(HASH), c => c.charCodeAt(0));
  if (m.scalar) importScripts('wasm_scalar.js');
  const mod = await WebAssembly.compile(m.scalar ? MPScalarWasm(bytes) : bytes);
  h = new WebAssembly.Instance(mod, { env: { memory: m.memory } }).exports.h;
  hs = new WebAssembly.Instance(mod, { env: { memory: m.stageMem } }).exports.h;
  S = { ...m, mem: new Uint8Array(m.memory.buffer), stage: new Uint8Array(m.stageMem.buffer) };
}
// One worker's part of a look at every page: those that are not as on disk go to the stage. EXACT: the game stands still, so the
// fingerprint is the copy's; else the copy may be of a later moment than the look, and gets its own.
function look() {
  const { ctl, chunks, hashes, mem, stage, pno, pages } = S, exact = ctl[EXACT];
  for (let k; (k = Atomics.add(ctl, NEXT, 1)) < ctl[CHUNKS];) {
    let a = chunks[3 * k], p = chunks[3 * k + 1], n = chunks[3 * k + 2];
    for (; n--; a += PAGE, p++) {
      const i = p < META ? p : pages + p - META, x = h(a);
      if (x === hashes[i]) continue;
      const s = Atomics.add(ctl, STAGED, 1);
      if (s >= STAGE) { Atomics.store(ctl, OVER, 1); return; }
      stage.set(mem.subarray(a, a + PAGE), s * PAGE); pno[s] = p; hashes[i] = exact ? x : hs(s * PAGE);
    }
  }
}
// Idle, a helper stands in its event loop: a worker that blocks there keeps the files locked for 2 s after its page has gone. For 80 ms
// after a round it does block, so that the round of a standing game starts at once.
async function helper() {
  for (let last = 0;;) {
    if (Atomics.wait(S.ctl, J, last, 80) === 'timed-out') { const w = Atomics.waitAsync?.(S.ctl, J, last); if (!w) Atomics.wait(S.ctl, J, last); else if (w.async) await w.value; }
    last = Atomics.load(S.ctl, J); look(); Atomics.add(S.ctl, DONE, 1); Atomics.notify(S.ctl, DONE);
  }
}

// ---- the disk ------------------------------------------------------------------------------------------------------------------------------
let dir = null, broken = ''; const open_ = new Map(), text = new TextEncoder(), untext = new TextDecoder();
// The page before this one may still hold the file for a moment (a reload), so it is asked for again for up to 2 s.
async function lock(h) { for (let k = 0; ; k++) try { return await h.createSyncAccessHandle(); } catch (e) { if (k > 200 || !/NoModificationAllowed|InvalidState/.test(e.name)) throw e; await new Promise(r => setTimeout(r, 10)); } }
const file = async name => { let f = open_.get(name); if (!f) open_.set(name, f = await lock(await dir.getFileHandle(name, { create: true }))); return f; };
const shut = name => { open_.get(name)?.close(); open_.delete(name); };
const write = (f, d, at) => { for (let o = 0; o < d.length;) { const n = f.write(d.subarray(o, o + (16 << 20)), { at: at + o }); if (n <= 0) throw new Error('short write'); o += n; } };
let said = 0;                                             // bytes read since the page was last told (web/born.js read)
const tell = n => { if (n === 0 || (said += n) >= 8 << 20) { postMessage({ op: 'read', n: said }); said = 0; } };
const read = (f, d, at) => { for (let o = 0; o < d.length;) { const n = f.read(d.subarray(o, o + (8 << 20)), { at: at + o }); if (n <= 0) throw new Error('short read'); o += n; } return d; };
const put = async (name, d) => { const f = await file(name); f.truncate(0); write(f, d, 0); f.flush(); shut(name); };
const sum = d => { let x = 0x811c9dc5; for (let k = 0; k < d.length; k++) x = Math.imul(x ^ d[k], 16777619); return x >>> 0; };
// [length, sum, JSON]
const pack = o => { const j = text.encode(JSON.stringify(o)), d = new Uint8Array(8 + j.length); new Uint32Array(d.buffer, 0, 2).set([j.length, sum(j)]); d.set(j, 8); return d; };
function unpack(d) {
  if (d.length < 8) return null;
  const [n, x] = new Uint32Array(d.buffer.slice(d.byteOffset, d.byteOffset + 8)), j = d.subarray(8, 8 + n);
  return n && j.length === n && sum(j) === x ? JSON.parse(untext.decode(j)) : null;
}

// ---- what is on it ---------------------------------------------------------------------------------------------------------------------------
let disk = null, head = null, slotOf = null, order = [], hashed = false;           // the committed world, and the same once S.hashes are its own; page -> place in world.<s>, and back
let gfree = new Map(), gfreeing = [], port = null, onTake = null;      // room in gpu.<s> by size; what the last head still names
const runsOf = o => { const r = []; for (const p of o) { const l = r[r.length - 1]; if (l && l[0] + l[1] === p) l[1]++; else r.push([p, 1]); } return r; };
function places(o) { order = o; slotOf = new Map(); o.forEach((p, k) => slotOf.set(p, k)); }
async function readHead() {
  dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('born', { create: true });
  const all = await Promise.all(['head0', 'head1'].map(async n => { const f = await file(n); return unpack(read(f, new Uint8Array(f.getSize()), 0)); }));
  let best = all.filter(Boolean).sort((a, b) => b.seq - a.seq)[0] || null, wal = null;
  const f = await file('wal'), top = new Uint32Array(3);
  if (f.getSize() > 12) { read(f, new Uint8Array(top.buffer), 0); if (top[0] === MAGIC) { const o = unpack(read(f, new Uint8Array(top[2]), 12 + top[1] * (PAGE + 4))); if (o && o.seq > (best?.seq || 0)) { best = o; wal = top[1]; } } }
  return [best, wal];
}
const wal = n => { const f = open_.get('wal'); return [read(f, new Uint8Array(4 * n), 12), i => read(f, new Uint8Array(PAGE), 12 + 4 * n + i * PAGE)]; };

// Waking in the world the package brings (a first visit): gpu.br and code.br stream straight to the renderer over port (zero OPFS I/O,
// works in private browsing too), and the guest's pages go straight to their place as they arrive. Pages of zeros were left out.
async function loadSeed(seed) {
  const t0 = performance.now(), get = async n => { const r = await fetch(seed + n, { credentials: 'same-origin' }); if (!r.ok) throw new Error(`${n}: HTTP ${r.status}`); return r; };
  let fresh = 0; const came = n => { if ((fresh += n) >= 1 << 18) { postMessage({ op: 'read', n: fresh }); fresh = 0; } };
  const stream = async (n, size, sink) => { const r = (await get(n)).body.getReader(); let at = 0; for (let x; !(x = await r.read()).done; at += x.value.length) { if (at + x.value.length > size) throw new Error(n + ': too long'); sink(x.value, at); came(x.value.length); } if (at !== size) throw new Error(`${n}: ${at} of ${size} bytes`); };
  const headP = get('head.br').then(r => r.json()), codeP = get('code.br').then(r => r.json()); codeP.catch(() => {});
  const o = await headP;
  if (o.page.mb * 1048576 !== S.mem.length) throw new Error('seed: other memory size');
  const metaAt = tablesAt(o), to = [];
  for (const [p, c] of o.runs) { const m = p >= META; to.push([o.mem + (m ? metaAt + (p - META) * PAGE : p * PAGE), c * PAGE]); }
  const gpu = (async () => {
    const buf = new Uint8Array(o.sizes.gpu);
    await stream('gpu.br', o.sizes.gpu, (d, at) => buf.set(d, at));
    const codeData = await codeP;
    port.postMessage({ type: 'world', gpu: o.gpu, slot: o.slot, code: o.code, codeData, gpuBuf: buf.buffer }, [buf.buffer]);
  })();
  let k = 0, done = 0;
  await Promise.all([gpu, stream('world.br', o.sizes.world, d => {
    for (let i = 0; i < d.length;) { const [a, n] = to[k], m = Math.min(n - done, d.length - i); S.mem.set(d.subarray(i, i + m), a + done); i += m; if ((done += m) === n) { k++; done = 0; } }
  })]);
  if (fresh) postMessage({ op: 'read', n: fresh });
  hashed = true; postMessage({ op: 'loaded', at: [o.mem, metaAt, o.nmeta].join(','), seq: o.seq, ms: performance.now() - t0 });
}
// The tables go to the free middle of the guest block.
function tablesAt(o) {
  const top = o.spans[o.spans.length - 1][0], brk = Math.max(...o.spans.slice(0, -1).map(s => s[0] + s[1])), at = (brk + (1 << 20) + 4095) & ~4095;
  if (at + o.nmeta > top) throw new Error('no room for the tables');
  return at;
}
// Waking: straight to its place, the engine has not been instantiated yet. The renderer gets its index first and reads its own file.
async function load(build) {
  const t0 = performance.now(), [o, n] = await readHead();
  if (!o) throw new Error('no world');
  if (o.page.build !== build) throw new Error('world belongs to another engine');
  if (o.page.mb * 1048576 !== S.mem.length) { postMessage({ op: 'other', page: o.page }); return new Promise(() => {}); }      // the page's note is of an older world
  disk = head = o;
  port.postMessage({ type: 'world', gpu: o.gpu, slot: o.slot, code: o.code });
  const metaAt = tablesAt(o);
  const mem = S.mem, live = p => p >= META ? (p - META) * PAGE < o.nmeta : o.spans.some(([a, l]) => p * PAGE >= a && p * PAGE < a + l), to = p => o.mem + (p < META ? p * PAGE : metaAt + (p - META) * PAGE);
  const f = await file('world.' + o.slot); let at = 0; const list = [];
  for (const [p, c] of o.runs) {
    let a = p; const e = p + c;
    while (a < e) { const on = live(a); let b = a + 1; while (b < e && live(b) === on) b++; if (on) for (let o = a; o < b; o += 2048) { const n = Math.min(2048, b - o); read(f, mem.subarray(to(o), to(o) + n * PAGE), at + (o - p) * PAGE); tell(n * PAGE); } a = b; }
    at += c * PAGE; for (let k = p; k < e; k++) list.push(k);
  }
  tell(0); places(list);
  if (n) { const [no, page] = wal(n), pno = new Uint32Array(no.buffer); pno.forEach((p, i) => { if (live(p)) mem.set(page(i), to(p)); }); }
  postMessage({ op: 'loaded', at: [o.mem, metaAt, o.nmeta].join(','), seq: o.seq, ms: performance.now() - t0 });
}
// After waking: the last change goes in (it is still whole in the wal), and the fingerprints are those of the disk.
async function settle() {
  if (hashed || !head) return;
  await ensureSave();
  const [o, n] = await readHead();
  if (o && n) await apply(o, n);
  const f = await file('world.' + head.slot), st = S.stage;
  for (let k = 0; k < order.length; k += STAGE) {
    const m = Math.min(STAGE, order.length - k); read(f, st.subarray(0, m * PAGE), k * PAGE);
    for (let i = 0; i < m; i++) { const p = order[k + i]; S.hashes[p < META ? p : S.pages + p - META] = hs(i * PAGE); }
    await new Promise(r => setTimeout(r, 0));
  }
  hashed = true;
}
// wal -> world.<s>, then the head. Until the head is down the wal still holds it all.
async function apply(o, n) {
  const [no, page] = wal(n), pno = new Uint32Array(no.buffer), f = await file('world.' + o.slot);
  if (o.runs.length) places(o.runs.flatMap(([p, c]) => Array.from({ length: c }, (_, k) => p + k)));
  for (let i = 0; i < n; i++) write(f, page(i), slotOf.get(pno[i]) * PAGE);
  f.flush(); await commit(o);
  const w = open_.get('wal'); w.truncate(0); w.flush();
}
async function commit(o) {
  const f = await file('head' + (o.seq & 1)), d = pack(o);
  f.truncate(d.length); write(f, d, 0); f.flush();
  if (disk && disk.code !== o.code) dir.removeEntry(disk.code).catch(() => {});
  disk = head = o;
}

// ---- saving --------------------------------------------------------------------------------------------------------------------------------------
// The renderer's changed textures and buffers (web/gpu_worker.js keepPort), about max bytes of them.
const take = max => new Promise((ok, no) => { const t = setTimeout(() => no(new Error('the renderer does not answer')), 3000); onTake = r => { clearTimeout(t); r.over ? no(new Error('the renderer keeps no copies')) : ok(r); }; port.postMessage({ type: 'take', max }); });
const box = () => ({ u: new Uint32Array(S.mem.buffer), i: new Int32Array(S.mem.buffer), x: S.box >>> 2 });
// The game stands still at the top of a frame until thaw(). Its answer: where its memory and tables are.
async function freeze(hurry) {
  const { u, i, x } = box(), q = (u[x + 1] + 1) >>> 0, t0 = performance.now();
  u[x + 2] = 6; u[x + 18] = +!!hurry; Atomics.store(u, x, q);
  while (Atomics.load(i, x + 15) !== 1) {
    if (Atomics.load(u, x + 1) === q) throw new Error(`refused, result ${u[x + 3]} why ${u[x + 7]}`);
    if (performance.now() - t0 > 15000) throw new Error('the game does not answer');
    const w = Atomics.waitAsync?.(i, x + 15, 0, 20);         // never blocked here: on a reload the engine is gone, and the next page needs the files
    if (!w) Atomics.wait(i, x + 15, 0, 20); else if (w.async) await w.value;
  }
  const sp = u[x + 11] >>> 2, g = S.gs >>> 2;              // host/gamestate.c: flags, health. Max may have died since the page asked
  if (g && ((u[g + 4] & 7) !== 3 || !(new Float32Array(S.mem.buffer, (g + 21) * 4, 1)[0] > 0))) { thaw(); throw new Error('no living Max'); }
  return { mem: u[x + 10], spans: Array.from({ length: u[x + 12] }, (_, k) => [u[sp + 2 * k], u[sp + 2 * k + 1]]), meta: u[x + 13], nmeta: u[x + 14] };
}
function thaw() { const { i, x } = box(); Atomics.store(i, x + 15, 2); Atomics.notify(i, x + 15); }
function round(k, exact) {
  const { ctl } = S;
  for (const j of [DONE, NEXT, STAGED, OVER]) ctl[j] = 0;
  ctl[CHUNKS] = k; ctl[EXACT] = +exact;
  Atomics.add(ctl, J, 1); Atomics.notify(ctl, J);
  look();
  for (let d; (d = Atomics.load(ctl, DONE)) < HELP;) Atomics.wait(ctl, DONE, d);
}
// Every page of w against the disk; returns how many are on the stage.
function scan(w, exact) {
  const { chunks } = S; let k = 0;
  const add = (a, p, n) => { for (; n > 0; n -= 64, a += 64 * PAGE, p += 64) { chunks[3 * k] = a; chunks[3 * k + 1] = p; chunks[3 * k + 2] = Math.min(64, n); k++; } };
  for (const [g, len] of w.spans) add(w.mem + g, g / PAGE, len / PAGE);
  if (exact) add(w.meta, META, Math.ceil(w.nmeta / PAGE));
  round(k, exact);
  return Math.min(STAGE, S.ctl[STAGED]);
}
// The stage by page number: neighbours stay neighbours on disk.
const staged = n => Array.from({ length: n }, (_, k) => k).sort((a, b) => S.pno[a] - S.pno[b]);
const ENGINE = 32e6;                                      // engine0 and engine1, near enough for a bar
class New {                                               // what the next head will say
  constructor(from) { Object.assign(this, { slot: from ? from.slot : disk ? 1 - disk.slot : 0, tex: new Map(from?.gpu.tex), bufs: new Map(from?.gpu.bufs), end: from?.gpu.end || 0, code: from?.code, whole: !from }); }
  async gpu(t) {
    const f = await file('gpu.' + this.slot), d = new Uint8Array(t.data);
    const drop = r => { if (r[1]) (this.whole ? this.free(r) : gfreeing.push(r)); }, gone = k => { for (const m of k?.mips || []) if (m) drop([m[2], m[3]]); };
    const room = (at, n) => { const l = gfree.get(n); let o = l?.pop(); if (o === undefined) { o = this.end; this.end += (n + 4095) & ~4095; } write(f, d.subarray(at, at + n), o); return o; };
    for (const [id, k] of t.tex) { gone(this.tex.get(id)); if (!k) { this.tex.delete(id); continue; } if (k.mips) k.mips = k.mips.map(m => m ? [m[0], m[1], room(m[2], m[3]), m[3]] : 0); this.tex.set(id, k); }
    for (const [id, b] of t.bufs) { const old = this.bufs.get(id); if (old) drop([old[2], old[3]]); if (!b) this.bufs.delete(id); else this.bufs.set(id, [b[0], b[1], room(b[2], b[3]), b[3]]); }
    if (t.code) this.words = t.code;
    this.rest = { first: t.first, gamma: t.gamma, side: t.side, bytes: t.bytes, hd: t.hd };
  }
  free([at, n]) { gfree.get(n)?.push(at) ?? gfree.set(n, [at]); }
  place(p) { let s = slotOf.get(p); if (s === undefined) { s = order.length; order.push(p); slotOf.set(p, s); } return s; }
  async pages(n) {                                        // not in any head yet: straight to its place
    const f = await file('world.' + this.slot), l = staged(n);
    for (let a = 0; a < n;) { const s = this.place(S.pno[l[a]]); let b = a + 1; while (b < n && l[b] === l[b - 1] + 1 && this.place(S.pno[l[b]]) === s + b - a) b++; write(f, S.stage.subarray(l[a] * PAGE, l[a] * PAGE + (b - a) * PAGE), s * PAGE); a = b; }
  }
  head(w, page) { return { v: 2, seq: (disk?.seq || 0) + 1, slot: this.slot, code: this.code, mem: w.mem, spans: w.spans, nmeta: w.nmeta, runs: runsOf(order), gpu: { tex: [...this.tex], bufs: [...this.bufs], end: this.end, ...this.rest }, page }; }
}
const later = ms => new Promise(r => setTimeout(r, ms));
async function save({ id, page: note, engine, hurry }) {
  const t0 = performance.now(), r = { frozen: [], pages: 0, gpu_kb: 0, rounds: 0 };
  await ensureSave();
  if (!dir) dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('born', { create: true });
  await settle();
  if (engine) await Promise.all(engine.map(async (u, k) => { const x = await fetch(u); if (x.ok) await put('engine' + k, new Uint8Array(await x.arrayBuffer())); }));
  let N = new New(head);
  const whole = () => { N = new New(null); S.hashes.fill(0); places([]); gfree = new Map(); gfreeing = []; r.whole = true; port.postMessage({ type: 'all' }); };
  try {
    if (!head) whole();
    for (let turn = 0; ; turn++) {
      if (turn > 8) throw new Error('changes faster than it can be written');
      const held = [];                                    // of a change: written once the game goes on, the disk may be busy
      for (let more = true; more;) { const t = await take(4 << 20); if (N.whole) await N.gpu(t); else held.push(t); r.gpu_kb += t.data.byteLength >> 10; if ((more = t.more)) await later(4); }      // the bulk while the game runs
      round(0, true);                                     // wakes the helpers
      const f0 = performance.now(), w = await freeze(hurry), f1 = performance.now(); let n, t;
      try { t = take(Infinity); n = scan(w, true); t = await t; } finally { thaw(); }
      r.frozen.push(+(performance.now() - f1).toFixed(1)); r.asked ??= f1 - f0; r.pages += n; r.gpu_kb += t.data.byteLength >> 10;
      const over = S.ctl[OVER];
      if (!over && !N.whole) postMessage({ op: 'still', id });      // the moment is taken: the game may go on to its pause menu
      if (!over) {                             // one moment of the whole game
        while (held.length) await N.gpu(held.shift());
        await N.gpu(t); (await file('gpu.' + N.slot)).flush();
        if (N.words) { N.code = 'code.' + ((disk?.seq || 0) + 1); await put(N.code, text.encode(JSON.stringify(N.words))); }      // no flush before the game goes on
        const l = staged(n), pno = new Uint32Array(n), o0 = order.length;
        l.forEach((k, i) => { pno[i] = S.pno[k]; N.place(pno[i]); });
        const o = N.head(w, note);
        if (N.whole) { await N.pages(n); (await file('world.' + N.slot)).flush(); const old = disk; await commit(o); if (old) for (const x of ['world.', 'gpu.']) { const f = await file(x + old.slot); f.truncate(0); shut(x + old.slot); } }
        else {
          const f = await file('wal'), d = pack(o), top = new Uint32Array([0, n, d.length]);
          write(f, new Uint8Array(top.buffer), 0); write(f, new Uint8Array(pno.buffer), 12);
          l.forEach((k, i) => write(f, S.stage.subarray(k * PAGE, (k + 1) * PAGE), 12 + 4 * n + i * PAGE)); write(f, d, 12 + n * (PAGE + 4)); f.flush();
          top[0] = MAGIC; write(f, new Uint8Array(top.buffer), 0); f.flush();                                    // from here on it counts
          const g = await file('world.' + o.slot);
          l.forEach((k, i) => write(g, S.stage.subarray(k * PAGE, (k + 1) * PAGE), slotOf.get(pno[i]) * PAGE)); g.flush();
          await commit(o); f.truncate(0); f.flush();
        }
        for (const x of gfreeing.splice(0)) N.free(x);
        port.postMessage({ type: 'done' }); if (r.whole) for await (const x of dir.keys()) if (x.startsWith('hd.') && x !== o.gpu.hd) dir.removeEntry(x).catch(() => { /* another tab's */ });
        Object.assign(r, { ms: performance.now() - t0, world_mb: order.length / 256, gpu_mb: N.end / 1048576, bytes: order.length * PAGE + N.end + ENGINE, seq: o.seq, new_pages: order.length - o0 });
        return r;
      }
      if (!N.whole) { whole(); r.pages = 0; continue; }     // too much for a change: a new level. The old world stays until this one is whole
      await N.pages(n); await N.gpu(t);
      for (let k = 0; k < 400; k++) {                       // the game runs: whatever is not on disk yet, until a round finds little
        const m = scan(w, false), t = await take(4 << 20); r.rounds++; r.pages += m; r.gpu_kb += t.data.byteLength >> 10;
        await N.pages(m); await N.gpu(t);
        if (m < STAGE / 4 && !t.more) break;
        await later(4);
      }
    }
  } catch (e) { head = null; hashed = true; throw e; }      // the disk still has the last whole world; the next save starts a new one beside it
}
let turn = Promise.resolve(), startCfg = null;            // one order after another; saving buffers/helpers allocated lazily
const helpers = [];
async function ensureSave() {
  if (S?.hashes || !startCfg) return;
  const m = startCfg, pages = m.memory.buffer.byteLength / PAGE, sab = n => new SharedArrayBuffer(n);
  const c = { memory: m.memory, box: m.box, gs: m.gs, scalar: m.scalar, pages, ctl: new Int32Array(sab(64)), chunks: new Float64Array(sab(24 * (pages / 32 + 1024 | 0))), hashes: new Float64Array(sab(8 * (pages + METAPAGES))), pno: new Uint32Array(sab(4 * STAGE)), stageMem: new WebAssembly.Memory({ initial: STAGE / 16, maximum: STAGE / 16, shared: true }) };
  await share(c);
  for (let k = 0; k < HELP; k++) { const w = new Worker(self.location.href); helpers.push(w); w.postMessage({ op: 'help', share: c }); }
}
onmessage = ({ data: m }) => { turn = turn.then(() => obey(m)); };
async function obey(m) {
  try {
    if (m.op === 'pic') { const c = new OffscreenCanvas(m.b.width, m.b.height), g = c.getContext('2d'); g.drawImage(m.b, 0, 0); m.b.close(); const j = await c.convertToBlob({ type: 'image/jpeg', quality: .6 }); postMessage({ op: 'pic', url: new FileReaderSync().readAsDataURL(j) }); return; }
    if (m.op === 'help') { await share(m.share); helper(); return; }
    if (m.op === 'start') {
      startCfg = { memory: m.memory, box: m.box, gs: m.gs, scalar: m.scalar };
      S = { ...startCfg, mem: new Uint8Array(m.memory.buffer) };
      port = m.port; port.onmessage = ({ data: t }) => { const f = onTake; onTake = null; f?.(t); };
      if (m.load) { if (m.seed) await loadSeed(m.seed); else await load(m.build); } else { [disk] = await readHead(); hashed = true; }
    } else if (m.op === 'settle') await settle();
    else if (m.op === 'save' && broken) throw new Error(broken);
    else if (m.op === 'save') postMessage({ op: 'saved', id: m.id, r: await save(m) });
    // The disk is full and the player's own save has no room: everything here goes.
    else if (m.op === 'yield') { broken = 'the room went to a game save'; head = null; for (const w of helpers.splice(0)) w.terminate(); for (const n of [...open_.keys()]) { open_.get(n).truncate(0); shut(n); } if (port) await new Promise(ok => { onTake = ok; port.postMessage({ type: 'yield' }); setTimeout(ok, 2000); }); const d = dir || await navigator.storage.getDirectory().then(r => r.getDirectoryHandle('born')).catch(() => null); dir = null; S = null; h = hs = null; const all = []; if (d) for await (const n of d.keys()) all.push(n); for (const n of all) await d.removeEntry(n).catch(() => { /* another tab's */ }); postMessage({ op: 'saved', id: m.id, r: {} }); }
  } catch (e) { if (m.op === 'start') broken = String(e?.message || e); postMessage({ op: m.op === 'save' || m.op === 'yield' ? 'saved' : 'failed', id: m.id, error: String(e?.message || e) }); }
}
