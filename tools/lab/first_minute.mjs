// The first minute of play as a visitor sees it: every pause of the picture over 250 ms after the level is up, with what was being downloaded.
// BASE=package server (RN_RTT_MS=80 RN_MBIT=20 python3 tools/static_server.py <port> <dist>), LEVEL, Q, SECS. Walks and looks around.
import { chromium } from 'playwright';
const { BASE = 'http://localhost:5272/', LEVEL = 'part1_level1', Q = '', SECS = '35', NAME = 'a' } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms));
const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(process.env.RN_CHROME ? { executablePath: process.env.RN_CHROME } : {}) });
const p = await (await b.newContext({ viewport: { width: 1280, height: 720 } })).newPage(), t0 = Date.now(), T = () => (Date.now() - t0) / 1000, net = [], logs = [];
p.on('requestfinished', async r => { const s = r.timing(); net.push([T() - s.responseEnd / 1000, T(), new URL(r.url()).pathname.slice(0, 60), r.headers().range || '']); });
p.on('console', m => logs.push([T(), m.text().slice(0, 170)])); p.on('pageerror', e => logs.push([T(), 'PE ' + e.message]));
await p.goto(`${BASE}?crash=0&nolauncher=1&nomovies=1&level=${LEVEL}${Q}`);
let up = 0; while (T() < 90 && !up) { await sleep(100); up = await p.evaluate(() => { const s = MPFF?.read?.(); return !!(s && s.mode === 3 && (s.flags & 3) === 3); }).catch(() => 0); }
const start = T(); await p.evaluate(() => { window.__g = []; let n = -1, at = performance.now(); setInterval(() => { const s = window.RN_PACE?.shown || 0, t = performance.now(); if (s !== n) { if (t - at > 250 && n >= 0) __g.push([at, t]); n = s; at = t; } }, 10); window.__o = performance.now(); });
const end = T() + +SECS; let k = 0; while (T() < end) { await p.keyboard.down('w'); await sleep(900); await p.keyboard.up('w'); await p.keyboard.press(['a', 'd'][k++ % 2], { delay: 300 }); }
const g = await p.evaluate(() => __g.map(([a, b]) => [(a - __o) / 1000, (b - __o) / 1000])); const all = g.reduce((s, [a, b]) => s + b - a, 0);
console.log(NAME, `level up ${start.toFixed(1)} s | pauses ${g.length}, ${all.toFixed(1)} s of ${SECS}, longest ${Math.max(0, ...g.map(([a, b]) => b - a)).toFixed(2)} s`);
for (const [a, z] of g.sort((x, y) => (y[1] - y[0]) - (x[1] - x[0])).slice(0, 6)) { const A = a + start, Z = z + start;
  console.log(`  +${a.toFixed(1)} s for ${(z - a).toFixed(2)} s | net:`, net.filter(n => n[0] < Z && n[1] > A).slice(0, 5).map(n => `${n[2]} ${n[3]} ${(n[1] - n[0]).toFixed(2)}s`).join(' ; ') || '-', '| log:', logs.filter(l => l[0] >= A && l[0] <= Z + .1).slice(0, 4).map(l => l[1].slice(0, 110)).join(' ; ')); }
console.log('  requests during play', net.filter(n => n[1] > start).length, '| errors', logs.filter(l => /STOP|PE /.test(l[1])).length); await b.close();
