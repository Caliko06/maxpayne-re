// A normal load sends some of its largest JPEG pictures through the game's own decoder (host/jtex.c), so a kept world holds them as blocks: 110 to 130 MB of 27
// textures of part0_level1. Some meet it each time, for others it is chance (too many at once). This finds the files of the second kind in the level's pack and writes
// the dump as if they had come the usual way, before tools/firstframe_seed.mjs reads it: a file is 1/25 of its blocks.
//   node tools/lab/seed_jpeg.mjs <dump dir> <pack dir, build/packs/<level>-hd-*> <url of any server of the page> <sums-*.json>...     (needs WebGPU: on the Air)
// The two decoders do not give the same bytes (0 of 28), so only what a normal load has really shown may go in: the picture that web/jtex.js makes of the file must
// be, in every level, that of a texture in one of the normal loads whose hashes tools/lab/seed_tex.mjs wrote (sums-*.json, same graphics card). More loads, more files.
// The nearest file (read at up to 512 px, mean squared step under MAX and ten times nearer than the next) says which it is.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { createHash } from 'node:crypto'; import { brotliDecompressSync } from 'node:zlib';
import { launchGate } from '../webgate.mjs'; const MAX = 4;
const [, , DUMP, PACK, URL_ = 'http://localhost:5521/', ...SUMS] = process.argv, seen_ = new Set(SUMS.flatMap(f => Object.values(JSON.parse(readFileSync(f))).filter(x => !x.none).map(x => x.at + x.lv.join()))), sha = d => createHash('sha1').update(d).digest('hex');
const [hn, head] = ['head0', 'head1'].flatMap(n => { try { const d = readFileSync(join(DUMP, n)); return d.length > 8 ? [[n, JSON.parse(d.subarray(8, 8 + d.readUInt32LE(0)))]] : []; } catch { return []; } }).sort((a, b) => b[1].seq - a[1].seq)[0], hd = readFileSync(join(DUMP, head.gpu.hd));
const segs = +readFileSync(join(PACK, 'index.tsv'), 'utf8').split(' ', 2)[1].split('\n')[0], blob = Buffer.concat(Array.from({ length: segs }, (_, k) => brotliDecompressSync(readFileSync(join(PACK, `${k}.br`)))));
const want = head.gpu.tex.filter(([, k]) => k.bc && k.far?.some(Boolean)).map(([id, k]) => ({ id, w: k.w, h: k.h, levels: k.levels, n: k.far.reduce((s, f) => s + (f?.[3] || 0), 0), l: Math.max(0, Math.ceil(Math.log2(Math.max(k.w, k.h) / 512))), k, best: [] }));
const gpu = readFileSync(join(DUMP, `gpu.${head.slot}`)); for (const x of want) { const f = x.k.far[x.l], m = x.k.mips[x.l]; x.data = f ? hd.subarray(f[2], f[2] + f[3]) : gpu.subarray(m[2], m[2] + m[3]); }
const files = [], seen = new Set();
for (let i = -1; (i = blob.indexOf(Buffer.from([255, 216, 255]), i + 1)) >= 0;) for (let at = i + 2, sized = false; at + 9 < blob.length && blob[at] === 255;) {      // its headers, then to the end mark
  const m = blob[at + 1]; if (m === 0xc0 || m === 0xc1) { const h = blob.readUInt16BE(at + 5), w = blob.readUInt16BE(at + 7); if (blob[at + 9] !== 3 || !want.some(x => x.w === w && x.h === h)) break; sized = { w, h }; }
  at += 2 + blob.readUInt16BE(at + 2); if (m !== 0xda) continue;
  if (sized) { let e = at; do e = blob.indexOf(255, e) + 1; while (e && (blob[e] === 0 || blob[e] === 255 || blob[e] >= 0xd0 && blob[e] <= 0xd7)); if (e && blob[e] === 0xd9) { const d = blob.subarray(i, e + 1), s = sha(d); if (!seen.has(s)) { seen.add(s); files.push({ ...sized, d }); } } } break;
}
console.log(`${want.length} textures kept as blocks, ${(want.reduce((s, x) => s + x.n, 0) / 1e6).toFixed(1)} MB; ${files.length} JPEG files of their sizes in the pack`);
const b = await launchGate(URL_, { profileTag: '-jpeg' }), p = await b.newPage(); await p.goto(new URL('robots.txt', URL_).href);
const src = readFileSync('web/gpu_worker.js', 'utf8'), a = src.indexOf('const ZZ ='); await p.evaluate(readFileSync('web/jtex.js', 'utf8')); await p.evaluate(`globalThis.jpegWords = (() => { ${src.slice(a, src.indexOf('const hasFar'))} return jpegWords; })(); 0`);
await p.evaluate(async () => { const ad = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility' }); globalThis.dev = await ad.requestDevice({ requiredFeatures: [...(ad.features.has('core-features-and-limits') ? ['core-features-and-limits'] : []), 'texture-compression-bc'] }); globalThis.J = createJtex(dev);
  globalThis.ref = {}; globalThis.make = async (list, levels, l, ids) => { const words = list.map(s => jpegWords(Uint8Array.from(atob(s), c => c.charCodeAt(0)))); if (words.includes(null)) return null; let done; const p = new Promise(ok => { done = ok; });
    J.put(words, levels, Object.assign((buf, lv) => buf.mapAsync(1).then(async () => { const mem = buf.getMappedRange(), o = []; const tight = m => { const row = 4 * (m.w + 3 & ~3), x = new Uint8Array(row * m.rows); for (let y = 0; y < m.rows; y++) x.set(new Uint8Array(mem, m.off + y * m.row, row), y * row); return x; }, m = lv[l], x = tight(m); o.sum = `${lv[0].w}x${lv[0].h}` + (await Promise.all(lv.map(async m => [...new Uint8Array(await crypto.subtle.digest('SHA-1', tight(m)))].slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join('')))).join(); const px = bc7Pixels(x, m.w, m.h); for (const id of ids) { const r = bc7Pixels(ref[id], m.w, m.h); let e = 0; for (let i = 0; i < px.length; i++) e += (px[i] - r[i]) ** 2; o.push(e / px.length); } buf.destroy(); done({ e: o, sum: o.sum }); }), { from: 0 })).destroy(); return p; }; });
for (const x of want) await p.evaluate(([id, s]) => { ref[id] = Uint8Array.from(atob(s), c => c.charCodeAt(0)); }, [x.id, x.data.toString('base64')]);
const got = new Map();
for (const f of files) {
  const mine = want.filter(x => x.w === f.w && x.h === f.h), e = await p.evaluate(a => make(...a), [[f.d.toString('base64')], mine[0].levels, mine[0].l, mine.map(x => x.id)]);
  if (e) mine.forEach((x, i) => x.best.push([e.e[i], f.d, seen_.has(e.sum)]));
}
for (const x of want) { const [a, b] = x.best.sort((a, b) => a[0] - b[0]); console.log(x.id, `${x.w}x${x.h}`, 'nearest', a?.[0].toFixed(2), 'next', b?.[0].toFixed(1), a?.[2] ? 'as in a normal load' : ''); if (!a || a[0] > MAX || b?.[0] < 10 * a[0] || !a[2]) continue; got.set(x.id, a[1]); }
await b.close();
const add = []; let at = gpu.length, files_ = 0; const put = d => { const o = at; add.push(d, Buffer.alloc(-d.length & 4095)); at += d.length + (-d.length & 4095); return [o, d.length]; };
const next = (k, l) => Math.min(k.w, k.h) >> l + 1 >= 4 && !((k.w | k.h) & (8 << l) - 1), smallFrom = k => { let l = 0; while (Math.max(k.w, k.h) >> l > 256 && l < k.levels - 1 && next(k, l)) l++; return l; };      // web/gpu.js
head.gpu.tex = head.gpu.tex.map(([id, k]) => {
  const d = got.get(id); if (!d) return [id, k]; const s = smallFrom(k), small = k.mips.slice(s); if (small.length !== k.levels - s || small.includes(0)) throw new Error('no small levels: ' + id); files_ += d.length;
  return [id, { w: k.w, h: k.h, levels: k.levels, jpg: true, mips: [[k.w, k.h, ...put(d)], 0, [Math.max(1, k.w >> s), Math.max(1, k.h >> s), ...put(Buffer.concat(small.map(m => gpu.subarray(m[2], m[2] + m[3]))))]] }];
});
head.gpu.end = at; appendFileSync(join(DUMP, `gpu.${head.slot}`), Buffer.concat(add)); const j = Buffer.from(JSON.stringify(head)), top = Buffer.alloc(8); let x = 0x811c9dc5; for (const v of j) x = Math.imul(x ^ v, 16777619); top.writeUInt32LE(j.length, 0); top.writeUInt32LE(x >>> 0, 4); writeFileSync(join(DUMP, hn), Buffer.concat([top, j]));
const miss = want.filter(x => !got.has(x.id)), mb = l => (l.reduce((s, x) => s + x.n, 0) / 1e6).toFixed(1); console.log(`${got.size} found: ${mb(want.filter(x => got.has(x.id)))} MB of blocks are ${(files_ / 1e6).toFixed(2)} MB of files; stay blocks ${miss.length}, ${mb(miss)} MB: ${miss.map(x => `${x.id} ${x.w}x${x.h}`).join(', ')}`);
