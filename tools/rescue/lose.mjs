// GPU device lost in a level at full quality: is it rebuilt in place, how much was kept. argv: port level query secs
import { spawn } from 'node:child_process'; import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , P, LV, Q = '', S = '20'] = process.argv; const srv = spawn('node', ['tools/startup_weight.mjs', 'build/pkg-ship', '--serve', '--port', P], { stdio: 'inherit' }); await sleep(1500);
const b = await launchGate(`http://localhost:${P}`, { profileTag: '-lose' }), p = b.pages()[0]; let bad = 0;
p.on('console', m => { const s = m.text(); if (/STOP|gpu\.js|resume|lost|profile/.test(s)) console.log(s.slice(0, 200)); if (/^STOP/.test(s)) bad++; });
await p.goto(`http://localhost:${P}/?nolauncher&level=${LV}&profile=full&gpulose=1${Q}`, { waitUntil: 'commit' });
const st = () => p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, ctl: g ? m.HEAPU32[g + 351] : 0, shown: window.RN_PACE?.shown, t: performance.now(), lose: typeof MPGpuLose, gpu: !!navigator.gpu_js, hmem: navigator.deviceMemory }; }).catch(() => ({}));
for (const e = Date.now() + 60000; Date.now() < e && (await st()).mode !== 3; await sleep(250)); await sleep(+S * 1000);
const a = await st(); console.log('before', JSON.stringify(a)); await p.evaluate(() => MPGpuLose()); const t1 = Date.now(); let reloaded = false, lt = 0;
while (Date.now() - t1 < 45000) { const v = await st(); if (v.t && v.t < a.t) reloaded = true; if (reloaded && v.mode === 3 && (v.ctl & 1)) break; await sleep(400); if (Date.now() - lt > 5000) { lt = Date.now(); console.log(((lt - t1) / 1000).toFixed(0), await p.evaluate(() => { const s = MPFF.read(), g = RN_M._rn_gamestate_addr() >>> 2; return JSON.stringify([s.mode, s.flags, s.control, s.health, s.pos, Array.from(RN_M.HEAPU32.slice(g, g + 6))]); }).catch(e => e.message.slice(0, 200))); } } console.log('back after', (Date.now() - t1) / 1000, 's, reloaded', reloaded); if (!reloaded) bad++; await p.mouse.click(600, 350); await sleep(2500);
const c = await st(); await sleep(4000); const d = await st(); console.log('after', JSON.stringify(c), 'fps', ((d.shown - c.shown) * 1000 / (d.t - c.t)).toFixed(1)); await p.screenshot({ path: `out/rescue_lose_${P}.png` });
await b.close(); srv.kill(); process.exit(bad ? 1 : 0);
