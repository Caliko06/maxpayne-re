// The packaged page with the GPU off, no ?gpu: does it reach the menu / a level by itself, and how fast. argv: dist port query throttle
import { spawn } from 'node:child_process'; import { createRequire } from 'node:module'; import { mkdtempSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
const { chromium } = createRequire(import.meta.url)('playwright'); const [, , D, PORT, Q = '', CPU = '1'] = process.argv;
const srv = spawn('node', ['tools/startup_weight.mjs', D, '--serve', '--port', PORT], { stdio: 'inherit' }); await sleep(1500);
const b = await chromium.launchPersistentContext(mkdtempSync('/tmp/mp-soft-'), { headless: true, executablePath: process.env.HOME + '/.local/bin/chrome-bot', viewport: { width: 1280, height: 720 }, args: ['--disable-gpu', '--disable-software-rasterizer', '--disable-webgl', '--disable-webgl2', '--disable-features=WebGPU', '--mute-audio'] });
const p = b.pages()[0], bad = []; p.on('console', m => { const s = m.text(); if (/^STOP|soft|CPU renderer|no graphics/.test(s)) console.log(s.slice(0, 220)); if (/^STOP/.test(s)) bad.push(s); }); p.on('pageerror', e => { bad.push(e.message); console.log('PAGEERROR', e.message); });
if (+CPU > 1) await (await b.newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: +CPU });
const t0 = Date.now(); await p.goto(`http://localhost:${PORT}/?nolauncher${Q}`, { waitUntil: 'commit' });
let v = {}; while (Date.now() - t0 < 60000) { v = await p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, soft: !!window.MPSoft, shown: window.RN_PACE?.shown || 0, url: location.search, cores: navigator.hardwareConcurrency }; }).catch(() => ({})); if (v.mode === (Q.includes('level') ? 3 : 1)) break; await sleep(250); }
console.log(((Date.now() - t0) / 1000).toFixed(1) + ' s', JSON.stringify(v)); await sleep(6000);
const a = await p.evaluate(() => [performance.now(), RN_PACE.shown]); await sleep(8000); const c = await p.evaluate(() => [performance.now(), RN_PACE.shown]);
console.log('fps', ((c[1] - a[1]) * 1000 / (c[0] - a[0])).toFixed(1)); await p.screenshot({ path: `out/rescue_soft_${PORT}.png` });
await b.close(); srv.kill(); process.exit(bad.length || !v.mode ? 1 : 0);
