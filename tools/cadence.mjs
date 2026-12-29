// What the eye gets against what the 'perf' beacon says: time between two pictures on the screen, and between two packets of the game.
// argv: package port device(phone|desktop) cpu-throttle secs [query]
import { spawn } from 'node:child_process'; import { launchGate } from './webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , D, P, DEV = 'phone', X = '1', S = '20', Q = ''] = process.argv; const srv = spawn('node', ['tools/startup_weight.mjs', D, '--serve', '--port', P], { stdio: 'ignore' }); await sleep(1500);
const b = await launchGate(`http://localhost:${P}`, { profileTag: `-cad-${P}` }), p = b.pages()[0]; let perf = '';
p.on('console', m => { const s = m.text(); if (/perf2?: |^STOP|adapter/.test(s)) { console.log(s.slice(0, 200)); if (/perf: /.test(s)) perf = s; } });
await p.goto(`http://localhost:${P}/?nolauncher&level=part1_level1&step=1&device=${DEV}&capture=1&perfms=${+S * 1000}${Q}`, { waitUntil: 'commit' });
const ctl = () => p.evaluate(() => { const s = window.MPFF?.read?.(); return s?.mode === 3 && (s.control & 1); }).catch(() => 0);
for (const e = Date.now() + 120000; Date.now() < e && !(await ctl()); await sleep(300)); await sleep(3000);
if (+X > 1) await (await p.context().newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: +X });
await p.keyboard.down('KeyW');
// The drawing thread's own clock at each picture (?capture=1): the page's rAF reading a counter aliases against the worker's.
const r = await p.evaluate(ms => new Promise(ok => { const d = []; let last = 0; Object.defineProperty(window, 'RN_SCREEN_FRAME', { configurable: true, set(f) { if (last) d.push(f.t - last); last = f.t; } }); setTimeout(() => ok(d), ms); }), +S * 1000);
await p.keyboard.up('KeyW'); const a = r.slice().sort((x, y) => x - y), q = f => a[Math.min(a.length - 1, a.length * f | 0)]?.toFixed(1), h = {}; for (const x of r) { const k = Math.round(x / 16.67); h[k] = (h[k] || 0) + 1; }
console.log(`screen ${DEV} x${X}: ${r.length} pictures, p50 ${q(.5)} p95 ${q(.95)} p99 ${q(.99)} max ${q(1)} ms; by 60 Hz ticks ${JSON.stringify(h)}`);
for (const e = Date.now() + 25000; Date.now() < e && !perf; await sleep(300)); await b.close(); srv.kill(); process.exit(0);
