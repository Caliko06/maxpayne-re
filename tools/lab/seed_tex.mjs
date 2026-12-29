// Do a seed's textures end as the pixels of a normal load?   node tools/lab/seed_tex.mjs [port] [level] [Mbit/s]     (repo root of a built copy; serves itself, headless)
// 1. A normal load of the level in a new profile; every texture is read back from the graphics card and hashed, the running game is kept.
// 2. That kept world becomes a stand-in for a seed: its JPEG files and its levels in hd.<n> are taken out and put in late.bin (tools/lab/seed_late.mjs).
// 3. The page wakes from it, plays on while late.bin arrives at Mbit/s, and every texture is read back again: each level must be the same bytes.
// Also the longest waits between pictures while textures are swapped, against a wake of the whole world (CONTROL). Dump: build/seedtex/.
// Q=<query> takes the place of born_every=9999 (no save of the page's own beside the test's).
// PACK=build/packs/<level>-hd-<id>: with tools/lab/seed_jpeg.mjs in between. CONTROL=0 leaves the control out, CUT=<bytes> breaks the first download there.
// GL=1: the seed wakes on WebGL 2 instead; no hashes then, look at SEED.png beside CONTROL.png.
import { execFileSync, spawn } from 'node:child_process'; import { createServer } from 'node:http'; import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from '../webgate.mjs'; import { lateOf } from './seed_late.mjs';
const [, , PORT = '5520', LEVEL = 'part0_level1', MBIT = '40'] = process.argv, IN = +PORT + 1, base = `http://localhost:${PORT}`, DIR = 'build/seedtex', Q = process.env.Q ?? 'born_every=9999';
if (+PORT === 5181) throw new Error('a test port'); mkdirSync(DIR, { recursive: true }); for (const n of readdirSync(DIR)) if (!n.startsWith('sums-')) rmSync(`${DIR}/${n}`);
const srv = spawn(process.env.PYTHON || 'python3', ['tools/serve.py', 'game', String(IN)], { stdio: 'ignore' }); process.on('exit', () => srv.kill());
let late = Buffer.alloc(0), cut = 0, asked = 0;
// In front of tools/serve.py: late.bin at MBIT, and a gpu.js that shows its textures to this test.
createServer(async (q, s) => {
  if (q.url === '/late.bin') {
    asked++; s.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': late.length, 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' });
    for (let o = 0; o < late.length; o += 65536) { if (cut && o > cut) { cut = 0; s.destroy(); return; } s.write(late.subarray(o, o + 65536)); await sleep(65536 * 8 / (+MBIT * 1000)); } return s.end();
  }
  const body = []; for await (const x of q) body.push(x);
  const h = { ...q.headers, host: `localhost:${IN}` }, js = q.url.split('?')[0] === '/gpu.js'; if (js) { delete h['if-none-match']; delete h['accept-encoding']; }
  const r = await new Promise((ok, no) => import('node:http').then(({ request }) => { const x = request({ port: IN, path: q.url, method: q.method, headers: h }, ok); x.on('error', no); x.end(Buffer.concat(body)); })).catch(() => null);
  if (!r) { s.writeHead(502); return s.end(); }
  if (!js) { s.writeHead(r.statusCode, r.headers); return r.pipe(s); }
  const src = readFileSync('web/gpu.js', 'utf8'), mark = '  env.onHandle?.(handle);'; if (!src.includes(mark)) throw new Error('gpu.js changed: no ' + mark);
  const o = { ...r.headers }; for (const k of ['content-length', 'content-encoding', 'etag', 'transfer-encoding']) delete o[k];
  r.resume(); s.writeHead(200, { ...o, 'cache-control': 'no-store' }); s.end(src.replace(mark, '  globalThis.__gpu = { res, keep, blocks: (t, l, w, h) => t.bc ? blocks(t, l, w, h) : raw(t, l, w, h), idle: () => !saves.size && !packing.size && !packed.length && !owed };\n' + mark
    + `\n  async function raw(t, l, w, h) { const row = 4 * w + 255 & ~255, buf = device.createBuffer({ size: row * h, usage: 9 }), e = device.createCommandEncoder(); e.copyTextureToBuffer({ texture: t.tex, mipLevel: l }, { buffer: buf, bytesPerRow: row }, [w, h]); device.queue.submit([e.finish()]); await buf.mapAsync(1); const s = new Uint8Array(buf.getMappedRange()), x = new Uint8Array(4 * w * h); for (let y = 0; y < h; y++) x.set(s.subarray(y * row, y * row + 4 * w), 4 * y * w); buf.destroy(); return x; }`));
}).listen(+PORT);
for (let k = 0; k < 80 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
let stop = '', log = [], p; const t0 = Date.now(), say = s => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} ${s}`);
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return { mode: s?.mode, fade: s?.flags >> 8 & 15, ctl: s?.control, hp: s?.health, level: s?.level, saves: window.MPBorn?.saves || 0, glass: window.MPBorn?.glassAt, shown: window.RN_PACE?.shown }; }).catch(() => ({}));
const until = async (f, ms, what) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(50)) { const s = await st(); if (stop) throw new Error(stop); if (await f(s)) return s; } throw new Error('never: ' + what + ' ' + JSON.stringify(await st())); };
const playing = s => s.level === LEVEL && s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0;
const open = async (b, q) => { log = []; p = await b.newPage(); p.on('console', m => { const s = m.text(); log.push(s); if (process.env.LOG) console.log('   ' + s.slice(0, 300)); if (gateStop.test(s)) stop ||= s; }); p.on('pageerror', e => { stop ||= e.message; });
  await p.addInitScript(() => { let last = 0, at = 0; window.gaps = []; setInterval(() => { const n = window.RN_PACE?.shown || 0, t = performance.now(); if (n === last) return; if (at) window.gaps.push([Math.round(at), Math.round(t - at)]); last = n; at = t; }, 2); });
  await p.goto(`${base}/?${q}${Q && '&' + Q}`, { waitUntil: 'commit' }); };
const gpu = async f => { for (const w of p.workers()) if (/gpu_worker/.test(w.url()) && await w.evaluate(() => !!globalThis.__gpu).catch(() => false)) return w.evaluate(f); throw new Error('no renderer worker'); };
// id -> { size, kind, one hash per level }; textures with levels missing say so
const sums = () => gpu(async () => { const { res, keep, blocks } = __gpu, out = {}; for (const [id, k] of [...keep.tex]) { if (k.target) continue; const t = res.get(id); if (!t) { out[id] = { none: 1 }; continue; }
  const lv = []; for (let l = 0; l < t.tex.mipLevelCount; l++) { const d = await blocks(t, l, Math.max(1, t.tex.width >> l), Math.max(1, t.tex.height >> l)); lv.push([...new Uint8Array(await crypto.subtle.digest('SHA-1', d))].slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join('')); }
  out[id] = { w: k.w, h: k.h, at: `${t.tex.width}x${t.tex.height}`, kind: (k.jpg ? k.rough ? 'rough' : 'jpg' : k.bc ? 'packed' : 'pixels') + (k.mips[1] && k.jpg ? '+alpha' : ''), bc: !!t.bc, lv }; } return out; });
const compare = (a, b) => { const r = { same: 0, differ: [], gone: 0, new: 0 }; for (const id in a) { const x = a[id], y = b[id]; if (!y) { r.gone++; continue; } if (x.none || y.none) { r.differ.push(`${id} not on the card`); continue; } if (x.at === y.at && x.lv.join() === y.lv.join()) r.same++; else r.differ.push(`${id} ${x.kind} ${x.at} bc=${x.bc} -> ${y.kind} ${y.at} bc=${y.bc}, levels ${x.lv.map((v, l) => v === y.lv[l] ? '' : l).filter(v => v !== '')}`); } for (const id in b) if (!a[id]) r.new++; return r; };
const waits = async from => { const g = (await p.evaluate(() => window.gaps)).filter(([t]) => t >= from).map(x => x[1]).sort((a, b) => b - a); const at = (await p.evaluate(() => window.gaps)).filter(([t, n]) => t >= from && n > 45).map(([t, n]) => `${((t - from) / 1000).toFixed(1)}s:${n}`).slice(0, 14).join(' '); return `[when s:ms ${at}] ${g.length} pictures, longest ${g.slice(0, 6).join(' ')} ms, over 25 ms: ${g.filter(x => x > 25).length}`; };
const fnv = d => { let x = 0x811c9dc5; for (const v of d) x = Math.imul(x ^ v, 16777619); return x >>> 0; };
const born = `build/chrome-gate-${PORT}`; rmSync(born, { recursive: true, force: true });
let bad = 0;
try {
  let b = await launchGate(base); await open(b, ''); await until(x => x.mode === 1, 60000, 'menu'); say('menu');
  p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 90000), LEVEL).catch(() => {});
  await until(playing, 120000, 'playing'); say('playing'); await sleep(4000); await until(async () => gpu(() => __gpu.idle()), 30000, 'packed');
  const A = await sums(); say(`${Object.keys(A).length} textures hashed`); await p.evaluate(() => MPBorn.save()); say('kept');
  const page = await p.evaluate(() => localStorage.getItem('mp.born')); await p.close();
  // the dump, out of a page of the same origin that starts nothing
  p = await b.newPage(); await p.goto(base + '/robots.txt'); mkdirSync(DIR, { recursive: true });
  const names = await p.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'), o = []; for await (const [n, f] of d) o.push([n, (await f.getFile()).size]); return o; }); say(JSON.stringify(names));
  const get = async n => { const o = [], size = names.find(x => x[0] === n)[1]; for (let a = 0; a < size; a += 24 << 20) o.push(Buffer.from(await p.evaluate(async ([n, a]) => { const f = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('born')).getFileHandle(n)).getFile(); const u = new Uint8Array(await f.slice(a, a + (24 << 20)).arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); }, [n, a]), 'base64')); return Buffer.concat(o); };
  const heads = []; for (const n of ['head0', 'head1']) { if (!(names.find(x => x[0] === n)?.[1] > 8)) continue; const d = await get(n); writeFileSync(`${DIR}/${n}`, d); heads.push([n, JSON.parse(d.subarray(8, 8 + d.readUInt32LE(0)))]); }
  let [hn, head] = heads.sort((a, b) => b[1].seq - a[1].seq)[0]; for (const n of ['gpu.' + head.slot, head.gpu.hd, 'world.' + head.slot, head.code]) if (names.some(x => x[0] === n && x[1])) writeFileSync(`${DIR}/${n}`, await get(n));
  // whole wake first: the control for the waits, and what a wake alone changes
  const visit = async (name, done) => { await open(b, 'born=1' + (process.env.GL && name.startsWith('SEED') ? '&gl=webgl2' : '')); const s = await until(x => x.glass && playing(x), 60000, name + ' awake'); const from = s.glass; await done(); say(`${name}: ${await waits(from)}`); if (process.env.GL && name.startsWith('SEED')) { await p.screenshot({ path: `${DIR}/SEED.png` }); return { differ: [] }; } const B = await sums(), c = compare(A, B); c.B = B; say(`${name}: ${c.same} textures the same bytes, ${c.differ.length} differ, ${c.gone} gone, ${c.new} new`); for (const d of c.differ.slice(0, 12)) say('   ' + d); await p.screenshot({ path: `${DIR}/${name.split(' ')[0]}.png` }); return c; };
  await p.close(); if (process.env.CONTROL !== '0') { await visit('CONTROL (the whole world wakes)', () => sleep(20000)); await p.goto(base + '/robots.txt'); } else { p = await b.newPage(); await p.goto(base + '/robots.txt'); }
  // the stand-in: same world, without what late.bin has. The wake above may have kept a newer one: ours goes back whole.
  const names_ = readdirSync(DIR).filter(n => n.startsWith('sums-')), normal = names_.map(n => JSON.parse(readFileSync(`${DIR}/${n}`))); writeFileSync(`${DIR}/sums-${Date.now()}.json`, JSON.stringify(A));      // other normal loads
  if (process.env.PACK) { console.log(execFileSync(process.execPath, ['tools/lab/seed_jpeg.mjs', DIR, process.env.PACK, `http://localhost:${IN}/`, ...names_.map(n => `${DIR}/${n}`)]).toString()); const d = readFileSync(`${DIR}/${hn}`); head = JSON.parse(d.subarray(8, 8 + d.readUInt32LE(0))); }
  const L = lateOf(head, DIR, '/late.bin'); late = L.late; writeFileSync(`${DIR}/late.bin`, late);
  head.gpu.tex = head.gpu.tex.map(([id, k]) => { const x = L.tex.get(id); return x ? [id, { ...k, mips: k.mips.map((m, l) => x.drop.includes(l) ? 0 : m), far: undefined, late: x.late }] : [id, k]; }); delete head.gpu.hd; head.seq += 100;
  const kinds = {}; for (const x of L.tex.values()) { const n = x.late.jpg ? 'jpg' : 'far'; kinds[n] ||= [0, 0]; kinds[n][0]++; kinds[n][1] += (x.late.jpg || x.late.far).reduce((s, y) => s + y.at(-1), 0); } say(`late.bin ${(late.length / 1e6).toFixed(1)} MB: ${JSON.stringify(kinds)}`);
  const j = Buffer.from(JSON.stringify(head)), hd = Buffer.alloc(8 + j.length); hd.writeUInt32LE(j.length, 0); hd.writeUInt32LE(fnv(j), 4); j.copy(hd, 8);
  const files = [['head0', Buffer.alloc(0)], ['head1', hd], ['wal', Buffer.alloc(0)], ...['gpu.' + head.slot, 'world.' + head.slot, head.code].map(n => [n, readFileSync(`${DIR}/${n}`)])];
  await p.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'); for await (const n of d.keys()) if (/^(hd|gpu|world)\./.test(n)) await d.removeEntry(n); });
  for (const [n, d] of files) for (let a = 0; a === 0 || a < d.length; a += 24 << 20) await p.evaluate(async ([n, a, s]) => { const f = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('born')).getFileHandle(n, { create: true }), w = await f.createWritable({ keepExistingData: a > 0 }); await w.write({ type: 'write', position: a, data: Uint8Array.from(atob(s), c => c.charCodeAt(0)) }); await w.close(); }, [n, a, d.subarray(a, a + (24 << 20)).toString('base64')]);
  await p.evaluate(x => { localStorage.setItem('mp.born', x); localStorage.setItem('mp.born.try', '0'); }, page); await p.close();
  if (process.env.CUT) cut = +process.env.CUT;
  const c = await visit('SEED (stand-in)', async () => { await p.screenshot({ path: `${DIR}/early.png` }); await until(() => log.some(s => /seed's textures: all/.test(s)), 60000 + late.length * 8 / (+MBIT * 1000), 'all textures'); if (!process.env.GL) await until(async () => gpu(() => __gpu.idle()), 30000, 'idle'); await sleep(500); });
  for (const s of log.filter(s => /seed's textures|born: kept/.test(s))) say(s);
  // One that differs from this load (its file met the other decoder) must be byte for byte what another normal load made of the same file.
  const as = new Set(normal.flatMap(n => Object.values(n).filter(x => !x.none).map(x => x.at + x.lv.join()))), other = c.differ.filter(d => { const x = c.B[d.split(' ')[0]]; return x && !x.none && as.has(x.at + x.lv.join()); }).length; if (c.differ.length) say(`${other} of the ${c.differ.length} are as another of ${normal.length} normal loads made them`);
  if (c.differ.length > other || asked < 1) bad = 1; say(`late.bin asked for ${asked} times`); say(bad ? 'FAIL' : 'PASS');
  await b.close();
} catch (e) { bad = 1; say('FAIL ' + (e?.stack || e)); say(log.slice(-15).join('\n       ')); }
process.exit(bad);
