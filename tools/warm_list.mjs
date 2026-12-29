// Which lifted functions a frame of the game runs: writes census/warm_frame.txt (every-frame ones first), which the build turns into
// table slots (web/out/maxpayne.warm.bin) and web/warm.js compiles ahead of a woken world's first frame.
//   RN_BR=0 RN_TRACE_INST=1 .venv/bin/python tools/recomp/build.py web; node tools/warm_list.mjs [port] [level ...]; then build again without it.
import { spawn } from 'node:child_process'; import { homedir } from 'node:os'; import { readFileSync, writeFileSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const [, , PORT = '6188', ...L] = process.argv, LEVELS = L.length ? L : ['part1_level1', 'part2_level1', 'part3_level3', 'part1_level4'], base = `http://localhost:${PORT}`;
const names = new Map(readFileSync('web/out/maxpayne.wasm.map.tsv', 'utf8').trim().split('\n').map(l => l.split('\t')).map(([i, n]) => [+i, n]));
const srv = spawn('python3', ['tools/serve.py', homedir() + '/Games/maxpayne-cc', PORT], { stdio: 'ignore' });
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
const first = new Map(), later = new Set();
await Promise.all(LEVELS.map(async (lv, n) => {
  await sleep(n * 1500);
  const b = await launchGate(base, { profileTag: '-warm-' + lv }), p = b.pages()[0];
  await p.addInitScript(j => sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j } })), `maxpayne_gamemode->gm_init(${lv});|x_modeswitch->s_modeswitch(game);|!@skipcomic`);
  await p.goto(base + '/?nolauncher&profile=medium', { waitUntil: 'commit' });
  let s = null; for (const e = Date.now() + 80000; Date.now() < e; await sleep(100)) { s = await p.evaluate(() => { const s = window.RN_M && MPFF?.read?.(); return s && s.mode === 3 && (s.flags >> 8 & 15) === 1 && s.control & 1 && s.health > 0; }).catch(() => 0); if (s) break; }
  if (!s) { console.log(lv + ': never played'); await b.close(); return; }
  const clear = () => p.evaluate(() => { const q = RN_M._rn_fn_hits_ptr() >>> 0; RN_M.HEAPU8.fill(0, q, q + 163840); }), take = () => p.evaluate(() => { const q = RN_M._rn_fn_hits_ptr() >>> 0, h = RN_M.HEAPU8, o = []; for (let i = 0; i < 163840; i++) if (h[q + i]) o.push(i); return o; });
  await sleep(1500); await clear(); await sleep(150); for (const i of await take()) first.set(i, (first.get(i) || 0) + 1);
  for (const k of ['w', 'a', 's', 'd']) { await p.keyboard.down(k); await sleep(900); await p.keyboard.up(k); }
  await p.mouse.down(); await sleep(300); await p.mouse.up(); await sleep(500);
  const t = await take(); for (const i of t) later.add(i);
  console.log(`${lv}: ${first.size} at rest so far, ${t.length} while moving`); await b.close();
}));
srv.kill();
const a = [...first].sort((x, y) => y[1] - x[1]).map(x => x[0]), z = [...later].filter(i => !first.has(i));
if (a.length < 300) { console.log('too few: is this the RN_TRACE_INST=1 build?'); process.exit(1); }
writeFileSync('census/warm_frame.txt', [...a, ...z].map(i => names.get(i)).filter(Boolean).join('\n') + '\n');
console.log(`census/warm_frame.txt: ${a.length} every frame, ${z.length} more while moving`); process.exit(0);
