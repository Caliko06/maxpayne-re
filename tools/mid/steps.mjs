// 30 against 60 game steps, one page, one place, modes in turn (A B C C B A): node tools/mid/steps.mjs <port> [rounds=3] [level]   (own server, empty save dir)
// Modes are RN_PACE.fit of web/gpu.js: 30 = pictures between 30 steps, 60 = between 60, plain = the game's own 60. SLOW=4: page and workers 4 times slower.
// Delays from an input put in the page's ring at a random moment: key to the player's place in the game state, key to picture, mouse to picture, shot to rounds in the clip.
// AUTO=1: no modes; web/index.html deskWatch decides for WATCH seconds (30) and what it did is printed. Q=<extra query>.
import { spawn, execFileSync } from 'node:child_process'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate, gateStop } from '../webgate.mjs'; import { playing } from './play.mjs';
const [, , P, R = '3', LEVEL = 'part1_level1'] = process.argv, port = +P, AUTO = !!process.env.AUTO, tag = '-steps', key = `chrome-gate-${port}${tag}`, save = `save-${port}`;
if (!(port >= 5186 && port < 6200)) throw new Error('a test port, never 5181');
rmSync(save, { recursive: true, force: true }); mkdirSync(save);
const srv = spawn('python3', ['tools/serve.py', 'game', String(port)], { stdio: 'ignore' }); await sleep(2500);
const b = await launchGate(`http://127.0.0.1:${port}/`, { profileTag: tag }), page = b.pages()[0] || await b.newPage(); let logs = [], costs = [], stop = '', slow = null;
const end = async code => { slow?.kill(); await b.close().catch(() => 0); srv.kill(); rmSync(save, { recursive: true, force: true }); process.exit(code); };
page.on('console', m => { const s = m.text(); if (s.includes('mid: {')) { const l = JSON.parse(s.slice(s.indexOf('mid: ') + 5)); if (l.cost) costs.push(l.cost); logs.push(...l.pt); } else if (/fit: |gpu\.js: (adapter|mid off|self)/.test(s)) console.log('  ' + s.slice(0, 200)); if (gateStop.test(s)) { stop = s; console.log(s.slice(0, 300)); } });
page.on('pageerror', e => { stop = e.message; console.log('pageerror', stop); });
await page.goto(`http://127.0.0.1:${port}/?nolauncher&files=server&level=${LEVEL}&step=1&born=0${AUTO ? '' : '&fit=0&midlog=1'}${process.env.Q || ''}`);
await playing(page).catch(e => { stop ||= 'no control: ' + e.message.slice(0, 90); }); if (stop) { console.log('STOP', stop); await end(1); }
await page.evaluate(() => { window.__mpCoop?.setCheat?.(0, true);
  const M = RN_M, r = M._rn_input_ring() >>> 2, g = M._rn_gamestate_addr() >>> 2, D = M._rn_telem_addr() >>> 3, F = new Float32Array(M.HEAPU32.buffer), spin = new MessageChannel(); let next = null; spin.port1.onmessage = () => next?.();
  const tick = () => new Promise(ok => { next = ok; spin.port2.postMessage(0); });
  window.S = { put(e) { const h = M.HEAP32, at = Atomics.load(h, r); h[r + 8 + at % 1024] = e; Atomics.store(h, r, at + 1); return performance.now(); },
    turn(n) { Atomics.add(M.HEAP32, r + 2, n); if (window.MP_LOOK) Atomics.add(MP_LOOK, 0, n); return performance.now(); },
    pos: () => [F[g + 6], F[g + 8]], clip: () => M.HEAP32[g + 25],
    async until(f, ms) { const t = performance.now(); while (performance.now() - t < ms) { if (f()) return performance.now(); await tick(); } return 0; },
    async key(k) { const a = S.pos(), t = S.put(0x100 | k), e = await S.until(() => { const p = S.pos(); return Math.hypot(p[0] - a[0], p[1] - a[1]) > .001; }, 400); await new Promise(ok => setTimeout(ok, 220)); S.put(k); return [t, e ? e - t : 0]; },
    async shot() { const c = S.clip(), t = S.put(0x80000100 | 0), e = await S.until(() => S.clip() < c, 400); S.put(0x80000000 | 0); return e ? e - t : 0; },
    sweep(secs, amp) { const t0 = performance.now(); let was = 0; const f = () => { const t = (performance.now() - t0) / 1000; if (t > secs) return; const x = Math.round(amp * Math.sin(t * 2.1)); S.turn(x - was); was = x; setTimeout(f, 8); }; f(); },
    count: () => { const f = M.HEAPF64, u = M.HEAPU32; return { steps: u[(M._rn_gpu_mailbox() >>> 2) + 2], shown: RN_PACE.shown, late: RN_PACE.late || 0, wait: f[D] + f[D + 1] + f[D + 7], t: performance.now() }; } }; });
const mine = () => execFileSync('ps', ['-Aww', '-o', 'pid=,command=']).toString().split('\n').filter(l => l.includes(key) && !/steps\.mjs/.test(l)), pids = f => mine().filter(l => f.test(l)).map(l => l.trim().split(' ')[0]);
const use = () => Object.values(JSON.parse(execFileSync('python3', ['tools/mid/rusage.py', ...pids(/./)]).toString())).reduce((a, x) => ({ mj: a.mj + x.mj, gi: a.gi + x.ginstr }), { mj: 0, gi: 0 });
if (process.env.SLOW) { slow = spawn('python3', ['tools/mid/slow.py', process.env.SLOW, ...pids(/--type=renderer/)], { stdio: 'inherit' }); await sleep(3000); }
const walk = async ms => { const e = Date.now() + ms; for (let k = 'KeyS'; Date.now() < e; k = k === 'KeyW' ? 'KeyS' : 'KeyW') { await page.keyboard.down(k); await sleep(700); await page.keyboard.up(k); } };
const count = () => page.evaluate(() => S.count()), rates = (c, d) => { const s = (d.t - c.t) / 1000, n = d.steps - c.steps; return { steps: n / s, pictures: (d.shown - c.shown) / s, late: 100 * (d.late - c.late) / Math.max(1, d.shown - c.shown), cpuStep: (d.t - c.t - d.wait + c.wait) / n }; };
const q = (v, p) => { const a = v.filter(x => x >= 0).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, a.length * p | 0)] : NaN; }, show = v => `${q(v, .5).toFixed(1)} (${q(v, .1).toFixed(1)}-${q(v, .9).toFixed(1)}, n ${v.length})`;
if (AUTO) {
  const secs = +process.env.WATCH || 30; await page.evaluate(s => S.sweep(s, 170), secs); let c = await count(); const line = [];
  for (let i = 0; i < secs / 2; i++) { await walk(1900); const d = await count(), x = rates(c, d); c = d; line.push(`${x.steps.toFixed(0)}/${x.pictures.toFixed(0)}/${x.late.toFixed(0)}%${await page.evaluate(() => RN_PACE.fit)}`); }
  console.log(`slow ${process.env.SLOW || 1}, every 2 s steps/pictures/late, fit: ${line.join(' ')}`); await end(stop ? 1 : 0);
}
const MODES = { 30: -1, 60: -3, plain: -2 }, names = (process.env.MODES || '30,60,plain').split(','), A = Object.fromEntries(names.map(n => [n, { key: [], keyPic: [], mouse: [], shot: [], steps: [], pictures: [], late: [], cpuStep: [], mW: [], gi: [], uneven: [] }]));
// The first picture whose camera has moved at all since the key: how far a step goes depends on its length and on what Max stands against.
const moved = (pt, t) => (pt.find(p => p[0] > t && p[0] < t + 400 && p[6] > .0002)?.[0] || t) - t;
await page.evaluate(async () => { await MPFF.send(['player->c_pickupweapon ( "beretta" );', 'player->c_pickupammo( "beretta", 1000 );']); S.put(0x103); await new Promise(ok => setTimeout(ok, 120)); S.put(3); }); await sleep(2500); console.log('weapon, clip, reserve', await page.evaluate(() => S.clip())); await page.evaluate(() => S.shot());      // the first one only raises the gun
await sleep(6000);
for (let i = 0; i < 2 * +R; i++) for (const n of i & 1 ? names.toReversed() : names) {
  const o = A[n]; await page.evaluate(v => { RN_PACE.fit = v; }, MODES[n]); await sleep(1200);
  await page.evaluate(() => S.sweep(5.2, 170)); const w = walk(5000), c = await count(), u = use(); await sleep(4500); const v = use(), d = await count(), x = rates(c, d); await w;
  for (const k in x) o[k].push(x[k]); o.mW.push((v.mj - u.mj) / (d.t - c.t) * 1000); o.gi.push((v.gi - u.gi) / (d.t - c.t) * 1000); await sleep(900);
  const keys = [], turns = []; for (let k = 0; k < 8; k++) { keys.push(await page.evaluate(k => S.key(k), k & 1 ? 0x11 : 0x1f)); await sleep(450 + Math.random() * 60); }
  for (let k = 0; k < 8; k++) { turns.push(await page.evaluate(n => S.turn(n), k & 1 ? -60 : 60)); await sleep(330 + Math.random() * 60); }
  for (let k = 0; k < 6; k++) { o.shot.push(await page.evaluate(() => S.shot())); await sleep(450 + Math.random() * 60); }
  await sleep(1100); const pt = logs.sort((x, y) => x[0] - y[0]); logs = [];
  if (process.env.DUMP) for (const [t, e] of keys.slice(0, 3)) console.log(n, 'state', e.toFixed(0), 'cost', costs.slice(-4).join(' '), pt.filter(p => p[0] > t - 40 && p[0] < t + 170).map(p => `${(p[0] - t).toFixed(0)}:${p[1] % 100}/${p[2]}/${(1000 * p[6]).toFixed(1)}`).join('  '));
  for (const [t, e] of keys) { o.key.push(e); o.keyPic.push(moved(pt, t)); }
  for (const t of turns) { const a = pt.filter(p => p[0] < t).at(-1), z = pt.find(p => p[0] > t + 250); if (a && z && Math.abs(z[3] - a[3]) > .1) o.mouse.push((pt.find(p => p[0] > t && (p[3] - a[3]) / (z[3] - a[3]) >= .5)?.[0] || t) - t); }
  const sw = pt.filter(p => p[0] > c.t && p[0] < d.t), s = sw.slice(1).map((p, k) => (p[3] - sw[k][3]) / Math.max(1, Math.round((p[5] - sw[k][5]) / 16.667))), av = a => a.reduce((x, y) => x + Math.abs(y), 0) / a.length; if (s.length > 9) o.uneven.push(100 * av(s.slice(1).map((x, k) => x - s[k])) / av(s));
  if (stop) { console.log('STOP', stop); break; }
}
console.log(`${LEVEL}, ${2 * +R} rounds a mode, slow ${process.env.SLOW || 1}; median (10%-90%)`);
for (const n of names) for (const k of ['key', 'keyPic', 'mouse', 'shot']) A[n][k] = A[n][k].filter(x => x > 0);
for (const k of Object.keys(A[names[0]])) console.log(`${k.padEnd(9)} ` + names.map(n => `${n}: ${show(A[n][k])}`).join('  |  '));
await page.screenshot({ path: `build/steps-${port}.png` }).catch(() => 0); await end(stop ? 1 : 0);
