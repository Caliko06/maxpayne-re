// A level until control, one picture, errors counted. Q=extra query, NAME=picture, OUT=dir, LEVEL=id
import { chromium } from 'playwright';
const { Q = '', NAME = 'shot', OUT = 'build', LEVEL = 'tutorial' } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms));
const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' ') });
const p = await (await b.newContext({ viewport: { width: 1280, height: 720 } })).newPage(), bad = []; let gl = '';
p.on('console', m => { const t = m.text(); if (/STOP|Error|refused|grey/.test(t)) bad.push(t.slice(0, 160)); if (!gl && /webgl ?2/i.test(t)) gl = t.slice(0, 80); }); p.on('pageerror', e => bad.push('PE ' + e.message));
const t0 = Date.now(); await p.goto(`${process.env.BASE || 'http://localhost:5197/'}?crash=0&nolauncher=1&nomovies=1&level=${LEVEL}${Q}`); let ok = 0;
while (Date.now() - t0 < 80000 && !ok) { await sleep(200); ok = await p.evaluate(() => { const s = MPFF?.read?.(); return s && s.mode === 3 && (s.flags & 3) === 3 && ((s.flags >> 8) & 15) === 1 && (s.control & 1); }).catch(() => 0); }
await sleep(3000); await p.screenshot({ path: `${OUT}/${NAME}.png` }); console.log(NAME, ok ? 'control' : 'NO CONTROL', ((Date.now() - t0) / 1000).toFixed(1), 's |', gl, '| errors', bad.length, bad.slice(0, 3)); await b.close();
