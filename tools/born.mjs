// A world saved in one browser and woken in another (host/moment.c, web/born.js). Serves the dev build itself.
// node tools/born.mjs [port] [level] [seconds alive] [query]   KEEP=1 leaves the browser's profile, WAKE=n then only wakes it n times (same engine build).   Exit 1 when the woken world is not the saved one, or stops.
import { spawn } from 'node:child_process'; import { homedir } from 'node:os'; import { mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const [, , PORT = '6180', LEVEL = 'part1_level1', ALIVE = '20', Q = ''] = process.argv, tag = `${LEVEL}${/webgl2/.test(Q) ? '_gl' : ''}`, prof = `build/chrome-gate-${PORT}-born`;
const WAKE = +process.env.WAKE || 0, KEEP = process.env.KEEP || WAKE; mkdirSync('build/moment', { recursive: true }); if (!WAKE) rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', ['tools/serve.py', homedir() + '/Games/maxpayne-cc', PORT], { stdio: 'ignore' }), base = `http://localhost:${PORT}`;
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
let b, p, stop = '';
const end = async c => { await b?.close().catch(() => {}); srv.kill(); if (!KEEP) rmSync(prof, { recursive: true, force: true }); process.exit(c); };
const open = async (url, init) => {
  b = await launchGate(base, { profileTag: '-born' }); p = b.pages()[0]; stop = '';
  p.on('console', m => { const s = m.text(); if (/^STOP|born|moment|halt|RuntimeError|Aborted|gpu\.js|webgpu|JS error|eax=|stack:|thread|fetch|file|\[boot\]/i.test(s)) console.log('  ' + s.slice(0, 600)); if (/^STOP|RuntimeError|Aborted/.test(s)) stop ||= s; });
  p.on('pageerror', e => { console.log('  pageerror ' + e.message); stop ||= e.message; });
  if (init) await p.addInitScript(j => { sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j } })); }, init);
  await p.addInitScript(() => { const t = setInterval(() => { const n = window.RN_PACE?.shown; if (n > 0) { window.T_FIRST = performance.now(); clearInterval(t); } }, 2); });
  await p.goto(base + url, { waitUntil: 'commit' });
};
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return s ? { mode: s.mode, fade: s.flags >> 8 & 15, ctl: s.control, hp: s.health, level: s.level, pos: s.pos.map(x => +x.toFixed(3)), enemies: s.enemies, shown: window.RN_PACE?.shown, first: window.T_FIRST } : {}; }).catch(() => ({}));
const shot = n => p.screenshot({ path: `build/moment/born_${tag}_${n}.png` }).catch(() => {});
// Parts of the saved picture that are black in the woken one, % of 32x24 cells: a wall that is not drawn, whatever moved or flashed meanwhile.
const holes = (one, two) => p.evaluate(async pics => {
  const [x, y] = await Promise.all(pics.map(async s => { const i = await createImageBitmap(await (await fetch('data:image/png;base64,' + s)).blob()), c = new OffscreenCanvas(32, 24).getContext('2d'); c.imageSmoothingQuality = 'high'; c.drawImage(i, 0, 0, 32, 24); const d = c.getImageData(0, 0, 32, 24).data; return Array.from({ length: 768 }, (_, k) => d[4 * k] + d[4 * k + 1] + d[4 * k + 2]); }));
  let lit = 0, gone = 0; x.forEach((v, k) => { if (v > 24) { lit++; if (y[k] < v / 6) gone++; } }); return lit ? 100 * gone / lit : 0;
}, [one, two].map(f => readFileSync(f).toString('base64'))).catch(e => 'not compared: ' + e.message.slice(0, 80));
let a, usual = 0;
if (WAKE) a = JSON.parse(readFileSync(`build/moment/born_${tag}.json`)); else {
await open(`/?nolauncher${Q}`, `maxpayne_gamemode->gm_init(${LEVEL});|x_modeswitch->s_modeswitch(game);|!@skipcomic`);
let s = {}; for (const e = Date.now() + 60000; Date.now() < e && !stop; await sleep(50)) { s = await st(); if (s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0) break; }
if (!(s.hp > 0)) { console.log('NEVER PLAYED ' + JSON.stringify(s) + stop); await end(2); }
usual = await p.evaluate(() => performance.now()); await sleep(2500);
await p.keyboard.down('w'); await sleep(1200); await p.keyboard.up('w'); await sleep(500);
a = await st(); writeFileSync(`build/moment/born_${tag}.json`, JSON.stringify(a)); await shot('saved');
const r = await p.evaluate(() => MPBorn.save()).catch(e => ({ error: e.message })); console.log('save: ' + JSON.stringify(r, (k, v) => typeof v === 'number' ? +v.toFixed(1) : v));
await sleep(1000); const z = await st(); console.log(`the game goes on: ${z.shown - a.shown} pictures since, ${stop || 'no stop'}`);
if (r.error || stop) await end(1);
await b.close(); }
let bad = 0; const N = WAKE || 2, firsts = [];
for (let k = 1; k <= N && !bad; k++) {            // 1: the first visit of a new browser; 2: again, its code cache warm
  await open(`/?nolauncher&born=1${process.env.NOSHOT ? "" : "&born_shot=1"}${Q}`);
  let w = {}; for (const e = Date.now() + 25000; Date.now() < e && !stop; await sleep(20)) { w = await st(); if (w.first && w.hp > 0) break; }
  for (const e = Date.now() + 3000; Date.now() < e && !await p.evaluate(() => !!window.MPBorn?.gtl && !!MPBorn.glassAt).catch(() => 0); await sleep(50));
  const pic = await p.evaluate(async () => MPBorn.blob && Array.from(new Uint8Array(await MPBorn.blob.arrayBuffer()))).catch(() => null); if (pic) writeFileSync(`build/moment/born_${tag}_first${k}.png`, Buffer.from(pic)); await shot(`woken${k}`);
  const hole = await holes(`build/moment/born_${tag}_saved.png`, `build/moment/born_${tag}_${pic ? 'first' : 'woken'}${k}.png`);   // no exact first picture: the page's, moments later
  w.first = await p.evaluate(() => MPBorn.glassAt).catch(() => 0);        // drawn by the card, not only sent to it
  const left = await p.evaluate(() => +(/(\d+) draws left out/.exec(MPBorn.gtl?.join(' '))?.[1] ?? -1)).catch(() => -1);
  const same = w.level === a.level && Math.hypot(...(w.pos || [9, 9, 9]).map((x, i) => x - a.pos[i])) < 0.3 && w.hp === a.hp;
  await sleep(500); await p.keyboard.down('w'); await sleep(1200); await p.keyboard.up('w'); const m = await st(); await shot(`walked${k}`);
  let least = 1e9, q = m; for (let i = 0; i < (k === N ? +ALIVE / 5 : 1) && !stop; i++) { await p.keyboard.down(i % 2 ? 'a' : 's'); await sleep(2500); await p.keyboard.up(i % 2 ? 'a' : 's'); await sleep(2500); const n = await st(); least = Math.min(least, n.shown - q.shown); q = n; }
  await shot(`alive${k}`); const moved = m.pos ? Math.max(...[m, q].map(n => Math.hypot(...n.pos.map((x, i) => x - w.pos[i])))) : 0, ok = same && !stop && left === 0 && hole <= 2 && least > 100 && moved > 0.2; bad ||= !ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${tag} wake ${k}: page open -> first picture drawn ${w.first?.toFixed(0)} ms (the usual way, to control: ${usual.toFixed(0)} ms, ${(usual / w.first).toFixed(1)}x), at ${w.pos} hp ${w.hp} ${w.level} (saved ${a.pos} hp ${a.hp} ${a.level}), ${left} draws left out, ${hole.toFixed?.(1) ?? hole}% of the picture missing, walked ${moved.toFixed(2)} m, fewest pictures in 5 s ${least} ${stop}`);
  firsts.push(+w.first?.toFixed(0)); await b.close();
}
console.log(`first whole picture, ms: ${firsts.join(' ')}`); b = null; await end(bad ? 1 : 0);
