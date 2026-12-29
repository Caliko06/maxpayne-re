// Shared memory refused at every size: does the page start on lite by itself.
import { spawn } from 'node:child_process'; import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const P = process.argv[2]; const srv = spawn('node', ['tools/startup_weight.mjs', 'build/pkg-ship', '--serve', '--port', P], { stdio: 'inherit' }); await sleep(1500);
const b = await launchGate(`http://localhost:${P}`, { profileTag: '-mem' }), p = b.pages()[0]; let bad = 0;
await p.addInitScript(() => { const M = WebAssembly.Memory; WebAssembly.Memory = function (d) { if (d.shared) throw new RangeError('WebAssembly.Memory(): could not allocate memory'); return new M(d); }; });
p.on('console', m => { const s = m.text(); if (/STOP|memory|lite/.test(s)) console.log(s.slice(0, 200)); if (/^STOP/.test(s)) bad++; }); p.on('pageerror', e => { bad++; console.log('PAGEERROR', e.message); });
await p.goto(`http://localhost:${P}/?nolauncher`, { waitUntil: 'commit' }); let v = {}; const t0 = Date.now();
while (Date.now() - t0 < 40000) { v = await p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, lite: window.MP_LITE, q: location.search }; }).catch(() => ({})); if (v.mode === 1) break; await sleep(250); }
console.log((Date.now() - t0) / 1000, JSON.stringify(v)); await b.close(); srv.kill(); process.exit(bad || v.mode !== 1 || !v.lite ? 1 : 0);
