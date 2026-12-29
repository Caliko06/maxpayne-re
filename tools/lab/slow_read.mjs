// Does one slow file read freeze the game? DELAY ms are added to the first WHAT request made while playing; prints the longest pause of the picture, with and without.
import { chromium } from 'playwright';
const { BASE, LEVEL = 'part1_level1', DELAY = '4000', SECS = '25', WHAT = '/game-z/' } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms));
const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(process.env.RN_CHROME ? { executablePath: process.env.RN_CHROME } : {}) });
await Promise.all([0, +DELAY].map(async delay => {
  const c = await b.newContext({ viewport: { width: 1280, height: 720 } }), p = await c.newPage(); let armed = false; let hit = '', seen = [], t0 = 0;
  await c.route(u => u.pathname.startsWith('/game'), async r => { const u = new URL(r.request().url()).pathname; if (armed || (process.env.ALWAYS && u.startsWith(WHAT))) { seen.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${u.slice(0, 28)} ${r.request().headers().range || ''}`); if (delay && !hit && u.startsWith(WHAT)) { hit = seen.at(-1); await sleep(delay); } } await r.continue(); });
  await p.goto(`${BASE}?crash=0&nolauncher=1&nomovies=1&level=${LEVEL}`);
  const st = () => p.evaluate(() => { const s = MPFF?.read?.(); return !!(s && s.mode === 3 && (s.flags & 3) === 3); }).catch(() => 0); const g0 = Date.now(); while (Date.now() - g0 < 60000 && !await st()) await sleep(100);
  await sleep(+(process.env.CALM || 0)); armed = true; t0 = Date.now();
  await p.evaluate(() => { window.__g = []; let n = -1, at = performance.now(); const z = at; setInterval(() => { const s = window.RN_PACE?.shown || 0, t = performance.now(); if (s !== n) { if (t - at > 250 && n >= 0) __g.push([+((at - z) / 1000).toFixed(1), Math.round(t - at)]); n = s; at = t; } }, 10); });
  const end = Date.now() + +SECS * 1000; while (Date.now() < end) { await p.keyboard.down('w'); await sleep(900); await p.keyboard.up('w'); await p.mouse.move(500 + Math.random() * 200, 360); await p.mouse.click(640, 360); }
  console.log(`delay ${delay}: pauses over 250 ms [at s, ms]`, JSON.stringify(await p.evaluate(() => __g)), '| delayed:', hit || 'none', '| reads in play', seen.length, '\n   ' + seen.slice(0, 14).join('\n   '));
}));
await b.close();
