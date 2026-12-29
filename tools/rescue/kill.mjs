// A phone whose tab dies past the menu, twice (no pagehide): the third start must be one size lighter; a normal reload must not count.
import { spawn } from 'node:child_process'; import { createRequire } from 'node:module'; import { mkdtempSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
const { chromium } = createRequire(import.meta.url)('playwright'); const P = process.argv[2];
const srv = spawn('node', ['tools/startup_weight.mjs', 'build/pkg-ship', '--serve', '--port', P], { stdio: 'inherit' }); await sleep(1500);
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36';
const b = await chromium.launchPersistentContext(mkdtempSync('/tmp/mp-kill-'), { headless: true, executablePath: process.env.HOME + '/.local/bin/chrome-bot', userAgent: UA, viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, args: ['--mute-audio', '--use-gl=angle', '--use-angle=metal'] });
const p = b.pages()[0], got = []; p.on('pageerror', e => console.log('PAGEERROR', e.message)); p.on('console', m => /ratchet|STOP/.test(m.text()) && console.log(m.text().slice(0, 160)));
const start = async nav => { await nav(); let v = {}; for (const e = Date.now() + 40000; Date.now() < e; await sleep(250)) { v = await p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, prof: window.MP_PROFILE, r: sessionStorage.getItem('mp.ratchet.v1') }; }).catch(() => ({})); if (v.mode === 1) break; } await sleep(1500); v.r = await p.evaluate(() => sessionStorage.getItem('mp.ratchet.v1')); got.push(v.prof); console.log(JSON.stringify(v)); };
const die = () => p.evaluate(() => { Storage.prototype.setItem = () => {}; });   // a killed tab writes nothing more
await start(() => p.goto(`http://localhost:${P}/?nolauncher`)); await start(() => p.reload()); await start(() => p.reload());
await die(); await start(() => p.reload()); await die(); await start(() => p.reload());
await b.close(); srv.kill(); const ok = got.slice(0, 4).every(x => x === got[0]) && got[4] !== got[0]; console.log(ok ? 'PASS' : 'FAIL', got.join(' ')); process.exit(ok ? 0 : 1);
