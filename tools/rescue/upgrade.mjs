// One browser profile: the live package first, then the new one at the same address. argv: old new iso|noiso port
import { spawn } from 'node:child_process'; import { mkdtempSync, rmSync } from 'node:fs'; import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises'; import { gateStop } from '../webgate.mjs';
const { chromium } = createRequire(import.meta.url)('playwright'); const [, , OLD, NEW, ISO, PORT] = process.argv;
const tmp = mkdtempSync('/tmp/mp-upg-'), bad = []; let srv, stage = '';
const serve = async d => { if (srv) { const end = new Promise(ok => srv.once('exit', ok)); srv.kill(); await end; } srv = spawn('node', ['tools/startup_weight.mjs', d, '--serve', '--port', PORT, ...(ISO === 'iso' ? [] : ['--no-iso'])], { stdio: 'inherit' });
  for (let k = 0; k < 60 && !await fetch(`http://127.0.0.1:${PORT}/index.html`).then(r => r.ok, () => false); k++) await sleep(250); };
await serve(OLD);
const b = await chromium.launchPersistentContext(tmp, { executablePath: process.env.HOME + '/.local/bin/chrome-bot', headless: true, viewport: { width: 1280, height: 720 }, args: ['--mute-audio', '--use-gl=angle', '--use-angle=metal', '--enable-features=WebAssemblyJavaScriptPromiseIntegration'] });
let p = b.pages()[0]; const hook = p => { p.on('console', m => { if (gateStop.test(m.text())) bad.push(stage + ' ' + m.text().slice(0, 250)); }); p.on('pageerror', e => bad.push(stage + ' PAGEERROR ' + e.message)); }; hook(p);
const go = async (s, q, mode) => { stage = s; const t = Date.now(); if (q !== null) await p.goto(`http://localhost:${PORT}/?nolauncher${q}`, { waitUntil: 'commit' }); else await p.reload({ waitUntil: 'commit' });
  let v; for (const end = Date.now() + 60000; Date.now() < end; await sleep(250)) { v = await p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { v: window.RN_V, mode: g ? m.HEAPU32[g + 3] : 0, lite: !!window.MP_LITE, sw: !!navigator.serviceWorker?.controller }; }).catch(() => ({})); if (v.mode === mode) break; }
  if (v.mode !== mode) bad.push(s + ' TIMEOUT'); console.log(s, ((Date.now() - t) / 1000).toFixed(1) + ' s', JSON.stringify(v)); return v; };
const a = await go('old first visit', '', 1); await go('old second visit', null, 1); await sleep(1500);
await serve(NEW);
const c = await go('new after old (reload)', null, 1); await sleep(1000); await go('new again', '', 1); await go('new level', '&level=part1_level1', 3);
if (a.v === c.v) bad.push('page did not change version'); stage = 'swap under an open page';
await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true });
console.log(bad.length ? 'FAIL ' + bad.join('\n') : 'PASS upgrade ' + ISO); process.exit(bad.length ? 1 : 0);
