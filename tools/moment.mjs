// The running game saved in memory and put back (host/moment.c): save, play, die, go back. Serves the dev build itself.
// NEXT=<level>: instead of dying, the game loads that level and then jumps back to the first one from memory.
// node tools/moment.mjs [port] [level] [times] [seconds alive]   Prints ms per restore; exit 1 when a value changed, it took over MAX_MS (100), or the game stopped.
import { spawn } from 'node:child_process'; import { homedir } from 'node:os'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const [, , PORT = '6180', LEVEL = 'part1_level1', N = '3', ALIVE = '60', Q = ''] = process.argv, MAX = +(process.env.MAX_MS || 100), tag = `${LEVEL}${/webgl2/.test(Q) ? '_gl' : ''}`;
mkdirSync('build/moment', { recursive: true });
const srv = spawn('python3', ['tools/serve.py', homedir() + '/Games/maxpayne-cc', PORT], { stdio: 'ignore' }), base = `http://localhost:${PORT}`;
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
const b = await launchGate(base, { profileTag: '-mom' }), p = b.pages()[0]; let stop = '', bad = 0;
const end = async c => { await b.close().catch(() => {}); srv.kill(); rmSync(`build/chrome-gate-${PORT}-mom`, { recursive: true, force: true }); process.exit(c); };
p.on('console', m => { const s = m.text(); if (/^STOP|STK|moment|halt|RuntimeError|Aborted|gpu\.js|device/i.test(s)) console.log('  ' + s.slice(0, /STK/.test(s) ? 1400 : 260)); if (/^STOP|RuntimeError|Aborted/.test(s)) stop ||= s; });
p.on('pageerror', e => { console.log('  pageerror ' + e.message); stop ||= e.message; });
await p.addInitScript(j => { sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j } })); }, `maxpayne_gamemode->gm_init(${LEVEL});|x_modeswitch->s_modeswitch(game);|!@skipcomic`);
await p.goto(`${base}/?nolauncher${Q}`, { waitUntil: 'commit' });
const st = () => p.evaluate(() => {
  const M = window.RN_M, s = window.MPFF?.read?.(); if (!M || !s) return {};
  const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32;
  // The words of the player and of every enemy: what must be equal after going back.
  return { mode: s.mode, fade: s.flags >> 8 & 15, ctl: s.control, hp: s.health, level: s.level, pos: s.pos.map(x => +x.toFixed(3)), frame: u[b + 2], shown: window.RN_PACE?.shown, words: [...u.subarray(b + 6, b + 32), ...u.subarray(b + 48, b + 48 + 6 * Math.min(48, s.enemies))] };
}).catch(() => ({}));
const op = (n, ms = 15000) => p.evaluate(async ([n, ms]) => {
  const M = window.RN_M, x = M._rn_moment_box() >>> 2, u = M.HEAPU32, t0 = performance.now(), q = (u[x] + 1) >>> 0; u[x + 2] = n; Atomics.store(u, x, q);
  while (Atomics.load(u, x + 1) !== q && performance.now() - t0 < ms) await new Promise(r => setTimeout(r, 2));
  return { ok: Atomics.load(u, x + 1) === q, result: u[x + 3], ms: u[x + 4] / 1000, mb: u[x + 5] >> 20, tries: u[x + 6], why: u[x + 7], stack: u[x + 8], dirtyMB: u[x + 9] / 256, total: Math.round(performance.now() - t0) };
}, [n, ms]);
const say = l => p.evaluate(l => MPFF.send([l], 5000, true), l).catch(e => String(e));
const shot = n => p.screenshot({ path: `build/moment/${tag}_${n}.png` }).catch(() => {});
let s = {};
for (const e = Date.now() + 90000; Date.now() < e && !stop; await sleep(100)) { s = await st(); if (s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0) break; }
if (!(s.hp > 0)) { console.log(`NEVER PLAYED ${JSON.stringify({ ...s, words: 0 })} ${stop}`); await end(2); }
await sleep(3000);
const sv = await op(1), a = await st(); await shot('saved'); console.log(`save: ${JSON.stringify(sv)} at ${a.pos} hp ${a.hp}`);
if (!sv.ok || sv.result) await end(1);
const play = async () => { await p.keyboard.down('w'); await sleep(1500); await p.keyboard.down('d'); await sleep(1500); await p.keyboard.up('d'); await p.keyboard.up('w'); for (let k = 0; k < 3; k++) { await p.mouse.down(); await sleep(60); await p.mouse.up(); await sleep(300); } };
for (let k = 1; k <= +N && !stop; k++) {
  await play(); const m = await st(); let load = '';
  if (process.env.NEXT) {
    const t0 = Date.now(); await p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);'], 40000, true).catch(e => String(e)), process.env.NEXT);
    let q = {}; while (Date.now() - t0 < 30000 && !stop && !(q.level === process.env.NEXT && q.hp > 0)) { await sleep(20); q = await st(); }
    load = `, ${process.env.NEXT} loaded the old way in ${Date.now() - t0} ms (now in ${q.level})`; await sleep(2500);
  } else { await say('player->C_Kill(1);'); await sleep(1500 + 1500 * (k % 2)); }
  const d = await st(); await shot(`dead${k}`);
  const df = await op(4); const r = await op(5); await sleep(120); const z = await st(); await shot(`back${k}`);
  const words = z.words && a.words ? z.words.reduce((n, w, i) => n + (w !== a.words[i]), 0) + Math.abs(z.words.length - a.words.length) : -1;
  await sleep(1000); const l = await st();
  const why = [stop && 'stopped', !(r.ok && r.result === 0) && `result ${r.result} why ${r.why}`, r.ms > MAX && 'slow', r.dirtyMB && `${r.dirtyMB * 256} pages differ after the restore`, Math.hypot(...z.pos.map((x, i) => x - a.pos[i])) > 0.05 && 'moved', z.level !== a.level && `level ${z.level}`, !(l.shown > z.shown + 20) && 'no pictures'].filter(Boolean); bad ||= why.length;
  console.log(`${why.length ? 'FAIL' : 'PASS'} ${tag} ${k}: walked to ${m.pos} hp ${m.hp}, died hp ${d.hp}, back in ${r.ms} ms (${r.total} ms seen by the page, ${r.tries} tries) at ${z.pos} hp ${z.hp}; state words changed ${words}/${a.words.length}, stack words ${r.stack}, memory that had changed ${df.dirtyMB} of ${r.mb} MB${load}, level ${z.level} ${why.join(', ')}`);
}
if (!stop) {
  let q = await st(), least = 1e9; const n = +ALIVE / 5;
  for (let k = 0; k < n && !stop; k++) { if (k % 3 === 0) await play(); else await sleep(5000); const z = await st(); least = Math.min(least, z.shown - q.shown); q = z; }
  await shot('alive'); const ok = !stop && least > 30; bad ||= !ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${tag} alive ${ALIVE} s: fewest pictures in a step ${least}, hp ${q.hp} at ${q.pos} ${stop}`);
}
await end(bad ? 1 : 0);
