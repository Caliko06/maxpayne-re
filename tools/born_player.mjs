// The whole visit of a player on a package: main menu, a level, close the tab in the pause menu, come back to the last picture, Menu, reload,
// go on, pause, another level, reload.   node tools/born_player.mjs [port] [dist] [level] [query]
import { spawn } from 'node:child_process'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const NEXT = 'part1_level4', [, , PORT = '6189', DIST = 'build/public-cdn', LEVEL = 'part1_level1', QUERY = ''] = process.argv, prof = `build/chrome-gate-${PORT}-player`;
mkdirSync('build/moment', { recursive: true }); rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', ['tools/static_server.py', PORT, DIST], { stdio: 'ignore' }), base = `http://localhost:${PORT}`;
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
let bad = 0, stop = ''; let t; const b = await launchGate(base, { profileTag: '-player' }); let p;
const check = (ok, s) => { console.log((ok ? 'PASS ' : 'FAIL ') + s + (stop ? ' ' + stop : '')); if (!ok || stop) bad = 1; };
const tab = async () => { p = await b.newPage(); p.on('console', m => { const s = m.text(); if (/^STOP|born: /.test(s)) console.log('  ' + s.slice(0, 260)); if (/^STOP/.test(s)) stop ||= s; }); p.on('pageerror', e => { stop ||= e.message; }); await p.goto(`${base}/${QUERY && '?' + QUERY}`, { waitUntil: 'commit' }); };
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return { phase: window.appFsm?.phase, mode: s?.mode, fade: s?.flags >> 8 & 15, ctl: s?.control, hp: s?.health, pos: s?.pos, level: s?.level, saves: window.MPBorn?.saves || 0, gate: !document.getElementById('borngate')?.hidden, glass: window.MPBorn?.glassAt, shown: window.RN_PACE?.shown }; }).catch(() => ({}));
const until = async (f, ms) => { let s = {}; for (const e = Date.now() + ms; Date.now() < e && !stop; await sleep(50)) { s = await st(); if (f(s)) return s; } return null; };
const shot = n => p.screenshot({ path: `build/moment/player_${n}.png` }).catch(() => {});
const playing = s => s.level && s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0;
const enter = l => p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 90000), l).catch(() => {});      // what the menu's New Game does
t = Date.now(); await tab(); let s = await until(x => x.mode === 1, 40000); check(s && !s.gate, `first visit: the game's main menu after ${((Date.now() - t) / 1000).toFixed(1)} s`);
enter(LEVEL); s = await until(x => playing(x) && x.level === LEVEL, 90000); check(s, `in ${LEVEL} ${((Date.now() - t) / 1000).toFixed(1)} s after the visit began`);
await p.mouse.click(640, 450); await p.keyboard.down('w'); await sleep(1500); await p.keyboard.up('w');
check(await until(x => x.saves > 0, 40000), 'the world is kept while playing');
await sleep(600); await p.keyboard.down('d'); await sleep(700); await p.keyboard.up('d'); const at = await st(); t = Date.now(); await p.keyboard.press('Escape'); s = await until(x => x.mode === 1, 5000); const esc = Date.now() - t; check(s && esc < 200, `Esc: the pause menu after ${esc} ms`); await sleep(1500); await shot('left'); const n = (await st()).saves;
await p.close(); await tab(); s = await until(x => x.gate && x.glass, 15000); await sleep(200); await shot('back');
const off = s?.pos ? Math.hypot(...s.pos.map((x, i) => x - at.pos[i])) : 99;
check(s?.level === LEVEL && s.mode === 3 && off < 0.3, `closed in the pause menu (${n} saves) and opened again: drawn at ${s?.glass?.toFixed(0)} ms in ${s?.level}, ${off.toFixed(2)} m from where Esc was pressed, in the game (mode ${s?.mode})`);
await p.click('#borngate .menu'); t = Date.now(); s = await until(x => !x.gate && x.mode === 1 && x.shown > 60, 40000); await sleep(1500); await shot('menu'); check(s, `Menu brings the main menu after ${((Date.now() - t) / 1000).toFixed(1)} s`);
await p.reload({ waitUntil: 'commit' }); s = await until(x => x.gate && x.glass, 15000); check(s, `reload from the menu: the world is still there, drawn at ${s?.glass?.toFixed(0)} ms`);
await p.keyboard.press('Enter'); check(await until(x => !x.gate && playing(x), 3000), 'Enter goes on'); await p.keyboard.down('w'); await sleep(1000); await p.keyboard.up('w'); await shot('on');
await p.keyboard.press('Escape'); check(await until(x => x.mode === 1, 5000), 'Esc opens the pause menu'); await sleep(800); await shot('pause'); await p.keyboard.press('Escape'); check(await until(playing, 5000), 'and closes it');
enter(NEXT); check(await until(x => playing(x) && x.level === NEXT, 90000), 'another level loads from the woken game'); check(await until(x => x.saves > 1, 45000), 'and is kept');
await p.reload({ waitUntil: 'commit' }); s = await until(x => x.gate && x.glass, 15000); check(s?.level === NEXT, `reload: ${s?.level} drawn at ${s?.glass?.toFixed(0)} ms`);
// A PC that no longer has that much memory in one piece: the usual start with a smaller size, never a STOP (live, 2026-12-25), nor at the visit after.
await p.addInitScript(() => { const real = WebAssembly.Memory; let mb = 0; try { mb = JSON.parse(localStorage.getItem('mp.born')).mb || +sessionStorage.nomem; } catch { mb = +sessionStorage.nomem; } if (!mb) return; sessionStorage.nomem = mb;
  WebAssembly.Memory = new Proxy(real, { construct(t, [d]) { if (d.shared && d.initial >= mb * 16) throw new RangeError('WebAssembly.Memory(): could not allocate memory'); return new t(d); } }); });
for (const n of ['no memory for the world', 'the visit after']) { t = Date.now(); await p.reload({ waitUntil: 'commit' }).catch(() => {}); s = await until(x => x.mode === 1 && !x.gate, 45000); check(s, `${n}: the main menu after ${((Date.now() - t) / 1000).toFixed(1)} s`); }
console.log(bad ? "FAIL" : "PASS all"); await b.close(); srv.kill(); rmSync(prof, { recursive: true, force: true }); process.exit(bad);
