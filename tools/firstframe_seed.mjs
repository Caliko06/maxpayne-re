// Ship a running game with a package: a first visitor wakes in it (web/born.js seed), with no boot, menu or level load.
//   [KIND=desktop|phone] [SEED_ON=1] node tools/firstframe_seed.mjs <dump of tools/seed_dump.mjs, taken on this very package> <package> [brotli quality, 11]
// Writes <package>/packs/seed[-phone]-<level>-<hash>/{head,code,gpu,world,late}.br, which every server and tools/upload_r2.py treat as the level packs they stand beside,
// and window.RN_SEED (desktop) or window.RN_SEED_PHONE (phone) in index.html.
// SEED_ON=1: every first visitor who fits gets it; without it only ?seed=1 does. It takes the place of the menu and the opening story on a first visit: the OWNER's call.
// Lossless: pages of zeros are left out (new memory is zero); the large texture files go to late.bin, which the renderer reads behind the first picture (tools/lab/seed_late.mjs).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { createHash } from 'node:crypto';
import { brotliCompress, constants, gzipSync } from 'node:zlib'; import { promisify } from 'node:util'; import { lateOf } from './lab/seed_late.mjs';
const [, , dump, dist, Q = '11'] = process.argv, PAGE = 4096, kind = process.env.KIND === 'phone' ? 'phone' : 'desktop', isPhone = kind === 'phone';
const readHead = p => { const d = readFileSync(p); return JSON.parse(d.subarray(8, 8 + d.readUInt32LE(0)).toString()); };
const head = ['head0', 'head1'].map(f => join(dump, f)).filter(f => existsSync(f) && statSync(f).size > 8).map(readHead).sort((a, b) => b.seq - a.seq)[0], v = /RN_V="([^"]+)"/.exec(readFileSync(join(dist, 'index.html'), 'utf8'))?.[1];
if (!head || head.page.build !== v) throw new Error(`the dump is of engine ${head?.page.build}, the package of ${v}`);
if (isPhone) {
  head.page.profile = 'compact';
  head.page.video = { up: 'rcas', sharp: 0.35, aniso: 8, fps: 30, gamma: 1, hidpi: true };
}
const runsOf = o => { const r = []; for (const p of o) { const l = r[r.length - 1]; if (l && l[0] + l[1] === p) l[1]++; else r.push([p, 1]); } return r; };
const world = readFileSync(join(dump, `world.${head.slot}`)), zero = Buffer.alloc(PAGE), META = 1 << 20;
const list = head.runs.flatMap(([p, c]) => Array.from({ length: c }, (_, k) => p + k)), live = p => p >= META ? (p - META) * PAGE < head.nmeta : head.spans.some(([a, l]) => p * PAGE >= a && p * PAGE < a + l);
// What the guest has freed is no part of the game: the inside of every free heap block (host/win32.c: 16 bytes of tags [size|used, size before, links]) goes as zeros,
// as in a heap not used before. Only when the walk over all blocks is whole. Handles both desktop (0x11000000) and compact below-DLL heaps (0x008e0000..0x10000000).
const place = new Map(list.map((p, i) => [p, i])), word = a => { const i = place.get(a >>> 12); return i === undefined ? 0 : world.readUInt32LE(i * PAGE + (a & 4095)); };
let freed = 0, blocks = 0;
const span = head.spans.find(x => x[0] === 0x11000000) || head.spans.find(x => x[0] >= 0x00800000 && x[0] < 0x10000000), HEAP = span ? span[0] : 0, holes = [];
for (let b = HEAP, was = 0, end = span ? HEAP + span[1] : 0; b < end;) { const v = word(b), n = (v & ~1) >>> 0; if (!n || n & 15 || b + n > end || word(b + 4) !== was) { if (end - b > PAGE) { console.log(`heap walk broke at ${b.toString(16)}: nothing is emptied`); holes.length = 0; } break; } if (!(v & 1)) holes.push([b + 16, b + n]); blocks++; was = n; b += n; }
for (const [a, e] of holes) for (let x = a; x < e;) { const y = Math.min(e, (x & ~4095) + PAGE), i = place.get(x >>> 12); if (i !== undefined) world.fill(0, i * PAGE + (x & 4095), i * PAGE + (x & 4095) + y - x); freed += y - x; x = y; }
console.log(`heap (${HEAP.toString(16)}): ${blocks} blocks, ${holes.length} free ones emptied, ${(freed / 1e6).toFixed(1)} MB`);
const pages = list.map((p, i) => [p, world.subarray(i * PAGE, (i + 1) * PAGE)]).filter(([p, d]) => live(p) && !d.equals(zero)).sort((a, b) => a[0] - b[0]);
const worldOut = Buffer.concat(pages.map(x => x[1]));
const gpu = readFileSync(join(dump, `gpu.${head.slot}`)), parts = []; let end = 0;
const add = (at, n) => { const d = gpu.subarray(at, at + n), pad = -n & 3; if (d.length !== n) throw new Error('the dump is cut'); parts.push(d, Buffer.alloc(pad)); end += n + pad; return end - n - pad; };
const make = url => {
  parts.length = end = 0;
  const { tex: later, late } = lateOf(head, dump, url), bufs = head.gpu.bufs.map(([id, [size, idx, at, n]]) => [id, [size, idx, add(at, n), n]]);
  const tex = head.gpu.tex.map(([id, k]) => {
    if (k.target) return [id, k];
    const l = later.get(id), mips = (k.mips || []).map((m, i) => !m || l?.drop.includes(i) ? 0 : [m[0], m[1], add(m[2], m[3]), m[3]]);
    return [id, { ...k, mips, far: undefined, ...(l ? { late: l.late } : {}) }];
  });
  return { late, gpuOut: Buffer.concat(parts), head: { ...head, slot: 0, code: 'code.1', runs: runsOf(pages.map(x => x[0])), gpu: { ...head.gpu, tex, bufs, end, hd: undefined } } };
};
const code = readFileSync(join(dump, head.code)), h = createHash('sha256').update(worldOut).update(gpu).update(code).update(make('').late).digest('hex').slice(0, 10), level = head.page.level, prefix = isPhone ? 'seed-phone-' : 'seed-', id = `${level}-${h}`, url = `/packs/${prefix}${id}/`, x = make(url + 'late.br');
x.head.sizes = { world: worldOut.length, gpu: x.gpuOut.length, code: code.length };
x.head.page.bytes = worldOut.length + x.gpuOut.length + 32e6;       // for the bar: world + gpu streamed once + engine
const out = join(dist, url), br = promisify(brotliCompress), rows = [], files = { head: Buffer.from(JSON.stringify(x.head)), code, gpu: x.gpuOut, world: worldOut, late: x.late };
mkdirSync(join(dist, 'packs'), { recursive: true });
for (const n of readdirSync(join(dist, 'packs'))) {
  if (isPhone ? n.startsWith('seed-phone-') : (n.startsWith('seed-') && !n.startsWith('seed-phone-')))
    rmSync(join(dist, 'packs', n), { recursive: true });
}
mkdirSync(out); await Promise.all(Object.entries(files).map(async ([n, d]) => {
  const b = await br(d, { params: { [constants.BROTLI_PARAM_QUALITY]: n === 'late' ? Math.min(5, +Q) : +Q, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: d.length } });      // late is JPEG for the most part
  writeFileSync(join(out, n + '.br'), b); rows.push([n, d.length, b.length]);
}));
const varName = isPhone ? 'RN_SEED_PHONE' : 'RN_SEED';
const index = join(dist, 'index.html'), page = readFileSync(index, 'utf8').replace(new RegExp(`<script>window\\.${varName}=.*?<\\/script>`), ''), note = JSON.stringify({ ...x.head.page, seed: url, ...(process.env.SEED_ON === '1' ? { on: true } : {}) }).replace(/</g, '\\u003c');
writeFileSync(index, page.replace('<head>', `<head><script>window.${varName}=${note}</script>`)); if (existsSync(index + '.gz')) writeFileSync(index + '.gz', gzipSync(readFileSync(index)));
const mb = n => (n / 1e6).toFixed(2);
for (const [n, a, b] of rows.sort()) console.log(`${n.padEnd(6)} ${mb(a).padStart(8)} MB -> ${mb(b).padStart(7)} MB sent`);
console.log(`${url} (${kind}): before the first picture ${mb(rows.filter(r => r[0] !== 'late').reduce((s, r) => s + r[2], 0))} MB + engine; ${list.length} pages kept by the page, ${pages.length} sent; textures ${head.gpu.tex.length}, behind it ${mb(rows.find(r => r[0] === 'late')[2])} MB`);
