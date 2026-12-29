// As a player meets it: play, the world is kept by itself (web/store.js), the page dies with no warning, the next visit opens on the last
// picture, standing still, and one click goes on.   node tools/born_auto.mjs [port] [level] [seconds of play] [query]
// Prints how long the game stood still for each save and the largest gap between pictures; exit 1 on any failure.
// DIST=build/public-cdn tests a package.
import { spawn } from 'node:child_process'; import { homedir } from 'node:os'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const [, , PORT = '6188', LEVEL = 'part1_level1', PLAY = '30', Q = ''] = process.argv, prof = `build/chrome-gate-${PORT}-auto`;
mkdirSync('build/moment', { recursive: true }); rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', process.env.DIST ? ['tools/static_server.py', PORT, process.env.DIST] : ['tools/serve.py', homedir() + '/Games/maxpayne-cc', PORT], { stdio: 'ignore' }), base = `http://localhost:${PORT}`;
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
let b, p, stop = '', bad = 0;
const check = (ok, s) => { console.log((ok ? 'PASS ' : 'FAIL ') + s + (stop ? ' ' + stop : '')); if (!ok || stop) bad = 1; };
const open = async (url, init) => {
  b = await launchGate(base, { profileTag: '-auto' }); p = b.pages()[0]; stop = '';
  p.on('console', m => { const s = m.text(); if (/^STOP|born|RuntimeError|Aborted|JS error/i.test(s)) console.log('  ' + s.slice(0, 300)); if (/^STOP|RuntimeError|Aborted/.test(s)) stop ||= s; });
  p.on('pageerror', e => { stop ||= e.message; });
  if (init) await p.addInitScript(j => { sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j } })); }, init);
  await p.goto(base + url, { waitUntil: 'commit' });
};
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return s ? { mode: s.mode, fade: s.flags >> 8 & 15, ctl: s.control, hp: s.health, level: s.level, pos: s.pos, shown: window.RN_PACE?.shown, saves: MPBorn.saves || 0, last: MPBorn.last } : {}; }).catch(() => ({}));
const far = (a, c) => Math.hypot(...a.pos.map((x, i) => x - c.pos[i]));
await open(`/?nolauncher&born_every=5${Q}`, `maxpayne_gamemode->gm_init(${LEVEL});|x_modeswitch->s_modeswitch(game);|!@skipcomic`);
let s = {}; for (const e = Date.now() + 60000; Date.now() < e && !stop; await sleep(50)) { s = await st(); if (s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0) break; }
// Every save of the play: what it cost, and the gaps between pictures around it against those of the rest.
await p.evaluate(() => { window.T_SAVE = []; window.T_GAP = []; let n = RN_PACE.shown, t = performance.now(), k = MPBorn.saves || 0; setInterval(() => { const m = RN_PACE.shown, u = performance.now(); if (m !== n) { T_GAP.push([Math.round(u), +(u - t).toFixed(1)]); n = m; t = u; } if ((MPBorn.saves || 0) !== k) { k = MPBorn.saves; T_SAVE.push([Math.round(u), MPBorn.last]); } }, 1); });
let trail = [s]; const keys = ['w', 'a', 's', 'd'];
for (const e = Date.now() + PLAY * 1000, k = { n: 0 }; Date.now() < e && !stop; k.n++) { const c = keys[k.n % 4]; await p.keyboard.down(c); await sleep(900); await p.keyboard.up(c); trail.push(await st()); }
const { save, gap } = await p.evaluate(() => ({ save: T_SAVE, gap: T_GAP }));
for (const [at, r] of save) console.log(`  save at ${at}: stood still ${r.frozen.join(' + ')} ms, ${r.pages} pages (${(r.pages / 256).toFixed(1)} MB), ${r.gpu_kb} KB of pictures, ${r.ms.toFixed(0)} ms in all${r.whole ? ', whole' : ''}`);
const near = gap.filter(([t]) => save.some(([a, r]) => t > a - r.ms - 60 && t < a + 30)).map(x => x[1]), rest = gap.map(x => x[1]).filter(x => !near.includes(x)), pc = (l, q) => l.sort((x, y) => x - y)[Math.floor(q * (l.length - 1))] ?? 0;
const small = save.filter(x => !x[1].whole);
check(small.length >= 1, `${small.length} small saves in ${PLAY} s of play; still at most ${Math.max(...small.flatMap(x => x[1].frozen))} ms; gap between pictures while saving p50 ${pc(near, .5)} p99 ${pc(near, .99)} max ${Math.max(...near)} ms, otherwise p50 ${pc(rest, .5)} p99 ${pc(rest, .99)} max ${Math.max(...rest)} ms`);
await p.screenshot({ path: `build/moment/auto_${LEVEL}_before.png` });
const a = await st(); spawn('pkill', ['-9', '-f', `chrome-gate-${PORT}-auto`]); await sleep(1500); await b.close().catch(() => {});      // no warning at all: the browser is killed
await open(`/?born_every=5${Q}`);
for (const e = Date.now() + 15000; Date.now() < e && !await p.evaluate(() => !!window.MPBorn?.glassAt && !document.getElementById('borngate').hidden).catch(() => 0); await sleep(30));
const g = await p.evaluate(() => ({ glass: MPBorn.glassAt, on: MPBorn.on, gate: !document.getElementById('borngate').hidden, shown: RN_PACE.shown })).catch(() => ({}));
const w = await st(); await p.screenshot({ path: `build/moment/auto_${LEVEL}_open.png` });
await sleep(2500); const w2 = await st();
const back = Math.min(...trail.filter(t => t.pos).map(t => far(t, w)));
if (!g.on) console.log('  not woken: ' + JSON.stringify(await p.evaluate(() => ({ url: location.href, key: (localStorage.getItem('mp.born') || '').length, keys: Object.keys(localStorage), ses: Object.keys(sessionStorage) })).catch(e => e.message)));
check(g.on && g.gate && g.glass > 0, `after the kill: first picture drawn ${g.glass?.toFixed(0)} ms after the page opens, waiting for the player`);
check(w.level === a.level && w.hp > 0 && back < 2.5, `the world is of the last seconds: ${back.toFixed(2)} m from where Max was seen, hp ${w.hp} (${a.hp} at the kill)`);
check(w2.shown - g.shown <= 1 && far(w, w2) === 0, `it stands still: ${w2.shown - g.shown} pictures in 2.5 s`);
if (bad) { await b.close(); srv.kill(); process.exit(1); }
const t0 = Date.now(); await p.click('#borngate .go'); let r = {}; for (; Date.now() - t0 < 5000 && !((r = await st()).shown > w2.shown + 2);) await sleep(5);
check(r.shown > w2.shown + 2, `goes on ${Date.now() - t0} ms after the click`);
await p.keyboard.down('w'); await sleep(1200); await p.keyboard.up('w'); let m = await st(); await p.keyboard.down('s'); await sleep(1500); await p.keyboard.up('s'); const m2 = await st();
check(Math.max(far(m, w), far(m2, w)) > 0.2, `Max walks ${Math.max(far(m, w), far(m2, w)).toFixed(2)} m`);
for (const e = Date.now() + 30000; Date.now() < e && !((await st()).saves > 1); await sleep(300)); const z = await st();
check(z.last && !z.last.whole && (z.saves > 1 || z.hp <= 0), `and is kept again: ${z.saves} saves, the last ${z.last?.pages} pages, still ${z.last?.frozen} ms`);
await p.screenshot({ path: `build/moment/auto_${LEVEL}_on.png` });
await b.close(); srv.kill(); rmSync(prof, { recursive: true, force: true }); process.exit(bad);
