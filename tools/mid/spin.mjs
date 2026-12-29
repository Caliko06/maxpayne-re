// Pictures of the real page while the mouse turns fast, headless and muted: node tools/mid/spin.mjs <port 6130-6149> <level> <out dir> ["<extra query>"]
// Needs tools/serve.py on the port (tools/mid/live.sh starts one: LIVE=tools/mid/spin.mjs). Turns at 200, 600 and 1200 degrees a second and in jumps
// of 45 degrees, walking (STAND=1: not; PLAIN=1: the game's own pictures, to compare); 4 pictures of each. Look at them: walls, the ammo digits, the crosshair in the middle. Prints the band the game culls for.
import { mkdirSync } from 'node:fs';
import { launchGate, gateStop } from '../webgate.mjs';
import { playing } from './play.mjs';
const [, , P, LEVEL, OUT, EXTRA = ''] = process.argv, sleep = ms => new Promise(r => setTimeout(r, ms)); mkdirSync(OUT, { recursive: true });
const br = await launchGate(`http://127.0.0.1:${P}/?nolauncher&files=server&step=1&mid=1&midlog=1&level=${LEVEL}${EXTRA}`, { profileTag: '-mid' }), page = br.pages()[0] || await br.newPage(); let stop = '', logs = [];
page.on('console', m => { const s = m.text(); if (s.includes('mid: {')) logs.push(JSON.parse(s.slice(s.indexOf('mid: ') + 5))); else if (gateStop.test(s)) { stop = s; console.log('STOP', s.slice(0, 200)); } }); page.on('pageerror', e => { stop = e.message; console.log('STOP', stop); });
await page.goto(`http://127.0.0.1:${P}/?nolauncher&files=server&step=1&mid=1&midlog=1&level=${LEVEL}${EXTRA}`);
await playing(page, 4000);
await page.evaluate(() => { document.querySelector('canvas').focus(); const M = window.RN_M, b = M._rn_input_ring() >>> 2; window.__turn = x => { Atomics.add(M.HEAP32, b + 2, x); if (window.MP_LOOK) Atomics.add(MP_LOOK, 0, x); };
  let last = performance.now(), rest = 0; window.__speed = 0; setInterval(() => { const t = performance.now(), n = rest + __speed * (t - last) / 1000 / .36; last = t; rest = n % 1; if (n | 0) __turn(n | 0); }, 4); });   // .36 degrees a count
if (process.env.PLAIN) await page.evaluate(() => { MP_LOOK[2] = 1; });
const walk = !process.env.STAND; if (walk) await page.keyboard.down('KeyW'); let k = 0;
for (const [name, speed] of [['200', 200], ['600', 600], ['1200', 1200], ['jump', 0]]) {
  if (++k === 3 && walk) { await page.keyboard.up('KeyW'); await page.keyboard.down('KeyS'); }
  await page.evaluate(v => { __speed = v; clearInterval(window.__j); if (!v) window.__j = setInterval(() => __turn(Math.random() < .5 ? 125 : -125), 150); }, speed); await sleep(350);
  for (let i = 0; i < 4; i++) await playing(page, 300, 20000).catch(() => console.log('no control:', name, i)), await page.screenshot({ path: `${OUT}/${name}_${i}.jpg`, type: 'jpeg', quality: 80 });
}
await page.evaluate(() => { __speed = 0; clearInterval(__j); }); if (walk) await page.keyboard.up('KeyS'); await sleep(600); await page.screenshot({ path: `${OUT}/still.jpg`, type: 'jpeg', quality: 80 });
console.log(LEVEL, await page.evaluate(() => { const M = window.RN_M, b = M._rn_mid_band() >>> 2, u = M.HEAPU32, f = new Float32Array(u.buffer, 4 * b, 2); return `band ${[...f].map(x => (x * 57.2958).toFixed(0))}, rooms ${u[b + 4]}, repeats ${u[b + 7]}, bad ${u[b + 8]}`; }), 'packets shown as they are', logs.reduce((n, l) => n + (l.flat || 0), 0), 'of', logs.reduce((n, l) => n + (l.packets || 0), 0), stop ? 'STOP' : 'no error');
await br.close(); process.exit(stop ? 1 : 0);
