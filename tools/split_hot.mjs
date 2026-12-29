// Which lifted functions a visitor runs before playing: writes census/split_defer.txt, the functions web/split_loader.js
// streams after boot (tools/recomp/x2w_rs split). A function missing from the first half costs no correctness: the game
// waits there until the second half is in, so a miss on the way to the menu is boot time (1 s at 20 Mbit, 2026-12-15).
// Rerun it when the x2w_rs flags, patches.py HOST_FUNCS or the boot path change:
//   RN_BR=0 RN_TRACE_INST=1 .venv/bin/python tools/recomp/build.py web     (counts calls per function; slow, never ship it)
//   python3 tools/serve.py <game dir> 5198 & node tools/split_hot.mjs 5198
//   RN_BR=0 .venv/bin/python tools/recomp/build.py web
import { readFileSync, writeFileSync } from 'node:fs';
import { launchGate, gateStop, blankPicture } from './webgate.mjs';

const port = process.argv[2] || '5198', base = `http://127.0.0.1:${port}/?files=server&`;
const map = readFileSync('web/out/maxpayne.wasm.map.tsv', 'utf8').trim().split('\n').map(l => l.split('\t')).map(([i, n]) => [+i, n]);
const RUNS = [
  ['menu', 'nolauncher=1', { }, 'menu'],
  ['menu-phone', 'nolauncher=1&device=phone', { touch: true }, 'menu'],
  ['menu-webgl2', 'nolauncher=1&gl=webgl2', { }, 'menu'],
  ['prologue', 'level=part0_level1', { }, 'control'],
  ['level', 'level=part1_level1', { }, 'control'],
  ['level-phone', 'level=part1_level1&device=phone', { touch: true }, 'control'],
];
const hot = new Set();
for (const [name, query, opts, until] of RUNS) {
  const b = await launchGate(base + query, { ...opts, profileTag: '-hot-' + name }), page = b.pages()[0] || await b.newPage();
  let bad = '';
  page.on('console', m => { if (gateStop.test(m.text())) bad ||= m.text(); });
  page.on('pageerror', e => bad ||= e.message);
  await page.goto(base + query);
  await page.waitForFunction(until => { const s = window.MPFF?.read?.(); return s && (until === 'menu' ? s.mode === 1 : MPFF.inControl(s)); }, until, { timeout: 240000, polling: 250 });
  await new Promise(r => setTimeout(r, 4000));      // fades, the first steps of the menu or the level
  bad ||= await blankPicture(page);
  if (bad) throw new Error(`${name}: ${bad}`);
  const ran = await page.evaluate(() => { const p = RN_M._rn_fn_hits_ptr() >>> 0, h = RN_M.HEAPU8, out = []; for (let i = 0; i < 163840; i++) if (h[p + i]) out.push(i); return out; });
  const before = hot.size;
  for (const i of ran) hot.add(i);
  console.log(`${name}: ${ran.length} functions, ${hot.size - before} new`);
  await b.close();
}
const defer = map.filter(([i]) => !hot.has(i)).map(([, n]) => n);
if (hot.size < 2000 || !defer.length) throw new Error(`only ${hot.size} functions ran: is this the RN_TRACE_INST=1 build?`);
writeFileSync('census/split_defer.txt', defer.join('\n') + '\n');
console.log(`census/split_defer.txt: ${defer.length} of ${map.length} functions wait for the second half`);
