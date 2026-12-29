// The device dies while a level's textures arrive (?jtex=1), or for good (WebGL 2 from the same JPEGs).
// node tools/jtex_lose.mjs [port] [dist] [case]   cases: load (twice inside one load, AT=ms after the level's name changes), gl (?gpuhang=1: goes on in WebGL 2), nofile (no OPFS file), ref (no loss)
// Picture build/moment/jtex_<case>.png of the same standing place: compare with ref. Fails on a STOP, a reload, a texture that never comes back, or a level that does not come up.
import { spawn } from 'node:child_process'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from './webgate.mjs';
const [, , PORT = '6420', DIST = 'build/public-cdn', CASE = 'load', Q = 'jtex=1'] = process.argv, tag = `-jl${CASE}`, prof = `build/chrome-gate-${PORT}${tag}`; mkdirSync('build/moment', { recursive: true }); rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', ['tools/static_server.py', PORT, DIST], { stdio: 'ignore' }), base = `http://localhost:${PORT}`; for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(100);
const b = await launchGate(base, { profileTag: tag }), p = b.pages()[0] || await b.newPage(); let stop = '', loads = 0, last = '', bad = 0; const T = Date.now(), log = [];
p.on('load', () => loads++); p.on('pageerror', e => { stop ||= e.message; });
p.on('console', m => { const s = m.text(); log.push(s); if (/^gpu.js: textures/.test(s)) last = s; if (/^STOP|device (lost|rebuilt)|rebuild|webgpu:|not kept|not decoded|WebGL|whole again/i.test(s)) console.log(`  ${((Date.now() - T) / 1000).toFixed(1)} ${s.slice(0, 190)}`); if (gateStop.test(s)) stop ||= s; });
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return { mode: s?.mode, fade: s?.flags >> 8 & 15, ctl: s?.control, hp: s?.health, level: s?.level, shown: window.RN_PACE?.shown || 0 }; }).catch(() => ({}));
const until = async (f, ms) => { for (const e = Date.now() + ms; Date.now() < e && !stop; await sleep(20)) { const s = await st(); if (f(s)) return s; } return null; }, up = l => s => s.level === l && s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0;
const order = l => p.evaluate(l => { const M = window.RN_M, b = M._rn_jump_box(), e = new TextEncoder().encode(`maxpayne_gamemode->gm_init(${l});|@skipcomic\0`); M.HEAPU8.set(e, b + 20); Atomics.add(M.HEAPU32, b >>> 2, 1); }, l), lose = () => p.evaluate(() => MPGpuLose());
const check = (ok, s) => { console.log(`${ok && !stop ? 'PASS' : 'FAIL'} ${CASE}: ${s} ${stop}`); if (!ok || stop) bad = 1; };
await p.goto(`${base}/?nolauncher=1&nomovies=1&gpulose=1&texlog=1${CASE === 'nofile' ? '&born=0&hdfile=0' : '&born=0'}${CASE === 'gl' ? '&gpuhang=1' : ''}&level=part1_level1${Q && '&' + Q}`);
check(await until(up('part1_level1'), 60000), 'first level'); await sleep(1500);
const t0 = Date.now(); if (CASE === 'load') { order('part1_level4'); await until(s => s.level === 'part1_level4', 20000); await sleep(+process.env.AT || 250); await lose(); await sleep(700); await lose(); }
else { order('part1_level4'); }
check(await until(up('part1_level4'), 60000), `the level comes up, ${((Date.now() - t0) / 1000).toFixed(1)} s`); await sleep(3000);
if (CASE === 'gl' || CASE === 'nofile') { await lose(); await sleep(CASE === 'gl' ? 5000 : 1500); }
const a = await st(); await sleep(2000); const z = await st(); await p.screenshot({ path: `build/moment/jtex_${CASE}.png` });
check(up('part1_level4')(z) && z.shown - a.shown > 30 && loads === 1, `${z.shown - a.shown} pictures in 2 s, ${loads - 1} reloads`); check(/late 0/.test(last) || !/jtex=1/.test(Q), last);
await b.close(); srv.kill(); rmSync(prof, { recursive: true, force: true }); process.exit(bad);
