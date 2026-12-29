// A first visit, timed from the navigation to the first control and in bytes. MODE=seed: the shipped world (?seed=1), its button pressed as soon as it stands there;
// MODE=menu: the usual start, New Game and Skip as a quick player does them (Enter each time the page offers it). A clean profile each time.
//   URL=http://localhost:5353/ MODE=seed OUT=build/s20 [RUNS=1] [PLAY=10] [STATS=<RN_STATS file of tools/static_server.py>] node tools/seed_visit.mjs
import { chromium } from 'playwright'; import { existsSync, mkdirSync, readFileSync } from 'node:fs'; import { mute } from './lab/mute.mjs';
const { URL: base, MODE = 'seed', OUT = 'build/s20', RUNS = '1', PLAY = '0', STATS, RN_CHROME, QUERY = '', SIZE = '1920x1080', LANG_ = 'en-US', WALK } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms)), [width, height] = SIZE.split('x').map(Number);
mkdirSync(OUT, { recursive: true }); const lines = () => STATS && existsSync(STATS) ? readFileSync(STATS, 'utf8').trim().split('\n').filter(Boolean).map(l => l.split(' ')) : [];
const sum = l => (l.reduce((s, r) => s + +r[1], 0) / 1e6).toFixed(1);
for (let run = 1; run <= +RUNS; run++) {
  const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(RN_CHROME ? { executablePath: RN_CHROME } : {}) });
  const x = await b.newContext({ viewport: { width, height }, screen: { width, height }, locale: LANG_ }); await mute(x); const p = await x.newPage(), said = [], n0 = lines().length;
  let nav = Date.now(); p.on('console', m => { const s = m.text(); if (/STOP|born: |born, |a seed's|Error|left/.test(s)) said.push((Date.now() - nav) + ' ' + s.slice(0, 700)); }); const reqs = []; if (process.env.REQS) p.on('requestfinished', r => { const g = r.timing(); if (g.responseEnd > 150) reqs.push([Math.round(g.startTime - nav), Math.round(g.responseEnd), r.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 70)]); }); p.on('pageerror', e => said.push('PE ' + e.message));
  await x.addInitScript(() => { if (top !== window) return; const T = window.__T = {}, mark = k => { T[k] ??= Math.round(performance.now()); };
    setInterval(() => { const g = document.getElementById('borngate'); if (g && !g.hidden) mark('gate'); if (window.MPBorn?.glassAt) T.picture ??= Math.round(MPBorn.glassAt);
      const s = window.RN_M && window.MPFF?.read?.(); if (!s) return; const fade = s.flags >> 8 & 15; if (s.mode === 1 && fade === 1) mark('menu'); T.skip = !!document.getElementById('mp-skip')?.classList.contains('on'); T.level = s.level;
      if (s.mode === 3 && (s.flags & 3) === 3 && fade === 1 && s.control & 1 && s.health > 0 && !(window.MPBorn?.held)) { mark('control'); T.at ??= s.pos; } }, 20); });
  const up = (await import('node:os')).loadavg()[0].toFixed(0); nav = Date.now(); await p.goto(base + `?crash=0&seed=${MODE === 'seed' ? 1 : 0}${QUERY}`, { waitUntil: 'commit' });
  let t = {}, asked = 0, last = 0, clicked = 0; const e0 = Date.now();
  while (Date.now() - e0 < 280000 && !t.control) {
    t = await p.evaluate(() => window.__T).catch(() => 0) || t;
    if (t.gate && !clicked && MODE === 'seed') { clicked = 1; await p.keyboard.press('Enter').catch(() => {}); }
    if (MODE === 'menu' && t.menu && !asked) { asked = 1; p.evaluate(() => MPFF.send(['maxpayne_gamemode->gm_init(startup_level);', 'x_modeswitch->s_modeswitch(game);'], 120000)).catch(() => {}); }
    if (MODE === 'menu' && asked && t.skip && Date.now() - last > 1300) { last = Date.now(); await p.keyboard.press('Enter', { delay: 60 }); }
    await sleep(50);
  }
  const n1 = lines().length; await p.screenshot({ path: `${OUT}/${MODE}_${run}.png` });
  console.log(`${MODE} run ${run} load ${up}: gate ${t.gate ?? '-'} picture ${t.picture ?? '-'} menu ${t.menu ?? '-'} CONTROL ${t.control ?? '-'} ms in ${t.level}; ${STATS ? sum(lines().slice(n0, n1)) + ' MB sent' : ''}`);
  if (+PLAY) {
    if (WALK) { await p.mouse.click(width / 2, height / 2); await p.keyboard.down('w'); await sleep(2000); await p.keyboard.up('w'); }
    const f = await p.evaluate(async s => { const a = RN_PACE.shown, t = performance.now(); let was = a, at = t, gap = 0, over = 0; const gaps = []; while (performance.now() - t < s * 1000) { await new Promise(r => setTimeout(r, 6)); const n = performance.now(); if (RN_PACE.shown !== was) { const d = n - at; if (d > gap) gap = d; if (d > 100) { over++; gaps.push([Math.round(at), Math.round(d)]); } was = RN_PACE.shown; at = n; } } return { gap: +gap.toFixed(0), over100: over, gaps, fps: +((RN_PACE.shown - a) / (performance.now() - t) * 1000).toFixed(1), pos: MPFF.read().pos, saves: MPBorn.saves }; }, +PLAY).catch(e => e.message);
    console.log('  play', JSON.stringify(f), 'moved', f.pos && t.at ? Math.hypot(...f.pos.map((v, i) => v - t.at[i])).toFixed(2) + ' m' : '?', STATS ? sum(lines().slice(n0)) + ' MB in all' : ''); await p.screenshot({ path: `${OUT}/${MODE}_${run}_played.png` });
  }
  for (const s of said.slice(0, 14)) console.log('  ' + s); if (reqs.length) console.log('  reqs [start ms, took ms, url] ' + JSON.stringify(reqs.filter(r => r[0] > (t.control ?? 0) - 3000))); await b.close();
}
