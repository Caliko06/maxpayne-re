// One cold visit against tools/r2sim.mjs, headless and muted: navigation -> first playable frame of a level, split into phases.
// Usage: node tools/firstframe.mjs <port> <out prefix> [query]     default query: level=part1_level1
//   RN_SECS=170 bound; RN_PHONE=1 phone emulation; RN_CPU=4 CDP CPU throttle (page thread only: see `cpu` in the output);
//   RN_CHROME=<wrapper> e.g. taskpolicy -b; RN_PROFILE=<dir> keeps the profile (second run = warm); RN_AFTER=<s> keep running after it.
// Writes <out>.json (rows every 50 ms, server log, console) and <out>.png; prints one summary line. The page needs ?bootprof=1 (added).
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
const [port, out, query = 'level=part1_level1'] = process.argv.slice(2), SECS = +process.env.RN_SECS || 55, AFTER = +process.env.RN_AFTER || 0;
const PHONE = process.env.RN_PHONE === '1', CPU = +process.env.RN_CPU || 1, KEEP = process.env.RN_PROFILE;
const url = `https://maxpayne.localhost:${port}/?${query}&bootprof=1`, profile = KEEP || mkdtempSync(join(tmpdir(), 'mp-ff-'));
// The key is pinned, not --ignore-certificate-errors: with that flag Chrome never writes its HTTP cache (2026-12-22: every piece came twice).
const spki = createHash('sha256').update(new X509Certificate(readFileSync(process.env.RN_CERT || 'build/r2sim-cert.pem')).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const dbg = 9000 + (+port % 1000);
if (await fetch(`http://127.0.0.1:${dbg}/json/version`).then(() => 1, () => 0)) { console.error(`CDP port ${dbg} is taken: a stale Chrome of an earlier run?`); process.exit(1); }
const chrome = spawn(process.env.RN_CHROME || join(homedir(), '.local/bin/chrome-bot'), ['--headless=new', '--mute-audio', '--enable-unsafe-webgpu', '--use-angle=metal',
  '--ignore-gpu-blocklist', '--no-first-run', '--disable-extensions', '--disable-sync', '--disable-component-update', '--disable-background-networking',
  `--ignore-certificate-errors-spki-list=${spki}`, `--remote-debugging-port=${dbg}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const bye = code => { chrome.kill('SIGKILL'); if (!KEEP) try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} process.exit(code); };
for (const e of ['uncaughtException', 'unhandledRejection']) process.on(e, x => { console.error(x); bye(1); });
for (const e of ['SIGTERM', 'SIGINT']) process.on(e, () => bye(1));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let info; for (let i = 0; i < 100 && !info; i++) { try { info = await (await fetch(`http://127.0.0.1:${dbg}/json/version`)).json(); } catch { await sleep(100); } }
if (!info) { console.error('no CDP'); bye(1); }
const ws = new WebSocket(info.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let seq = 0; const pend = new Map(), cons = [];
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pend.set(id, { ok, no, method }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
let onEvent = () => {};
ws.onmessage = e => { const m = JSON.parse(e.data); const p = pend.get(m.id); if (p) { pend.delete(m.id); m.error ? p.no(new Error(p.method + ': ' + m.error.message)) : p.ok(m.result); } else onEvent(m); };
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: page } = await send('Target.attachToTarget', { targetId, flatten: true });
const cpu = { page: '', worker: '' };
onEvent = m => {
  if (m.method === 'Runtime.consoleAPICalled') cons.push([Math.round(m.params.timestamp), m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 260)]);
  if (m.method === 'Runtime.exceptionThrown') cons.push([Math.round(m.params.timestamp), 'EXC ' + JSON.stringify(m.params.exceptionDetails).slice(0, 400)]);
  if (m.method === 'Target.attachedToTarget' && CPU > 1) send('Emulation.setCPUThrottlingRate', { rate: CPU }, m.params.sessionId).then(() => cpu.worker = 'ok', e => cpu.worker = e.message);
};
await send('Runtime.enable', {}, page); await send('Page.enable', {}, page);
if (CPU > 1) { await send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, page); await send('Emulation.setCPUThrottlingRate', { rate: CPU }, page).then(() => cpu.page = 'ok', e => cpu.page = e.message); }
if (PHONE) { await send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true, screenWidth: 844, screenHeight: 390 }, page); await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, page);
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36', platform: 'Android' }, page); }
else await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, page);
// In the page: one row per 50 ms. [ms since navigation, mode, flags, loading curtain up, bp x 9, telemetry idle/gil/gpu_wait, renderer runMs texMs pipeMs texKb pipes, presents]
const LEVEL = /level=(\w+)/.exec(query)?.[1] || 'part1_level1';
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const R = window.__ff = { rows: [], marks: {} }; const mark = k => { R.marks[k] ??= performance.now(); };
  const str = (u, a) => { let s = ''; for (let k = 0; k < 32 && u[a + k]; k++) s += String.fromCharCode(u[a + k]); return s; };
  R.iv = setInterval(() => { const M = window.RN_M; if (!M?._rn_gamestate_addr) return; mark('engine');
    const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32, f = M.HEAPF64; if (!b) return; mark('gamestate');
    const D = M._rn_telem_addr() >>> 3, P = M._rn_bootprof_addr ? M._rn_bootprof_addr() >>> 3 : 0, mode = u[b + 3], fl = u[b + 4], bp = window.MP_BP || {};
    const lv = str(M.HEAPU8, (b + 32) * 4), boot = document.getElementById('boot')?.style.display === 'none' ? 0 : 1;
    const steady = mode === 3 && (fl & 3) === 3 && ((fl >> 8) & 15) === 1 && lv === ${JSON.stringify(LEVEL)};
    if (mode === 1) mark('menu'); if (!boot) mark('curtain'); if (steady) mark('steady'); if (steady && (u[b + 351] & 1)) mark('control');
    R.rows.push([performance.now(), mode, fl & 0xfff, boot, ...(P ? f.slice(P, P + 9) : [0,0,0,0,0,0,0,0,0]), f[D + 4], f[D + 1], f[D], bp.runMs || 0, bp.texMs || 0, bp.pipeMs || 0, bp.texKb || 0, bp.pipes || 0, window.RN_PACE?.shown || 0, lv]);
  }, 50); })()` }, page);
const post = (p, method = 'GET') => send('Runtime.evaluate', { expression: `fetch('${p}', { method: '${method}' }).then(r => r.text())`, awaitPromise: true, returnByValue: true }, page).then(r => r.result.value);
const t0 = Date.now();
const nav = await send('Page.navigate', { url }, page); if (nav.errorText) { console.error('navigate: ' + nav.errorText); bye(1); }
let marks = {}, stop = '';
while (Date.now() - t0 < SECS * 1000) {
  await sleep(250);
  const r = (await send('Runtime.evaluate', { expression: `({ m: window.__ff?.marks || {}, stop: (document.querySelector('#log .stop')?.textContent || '') })`, returnByValue: true }, page).catch(() => null))?.result?.value;
  if (r) { marks = r.m; if (r.stop) { stop = r.stop; break; } }
  if (marks.steady && marks.curtain) break;
}
await sleep(1000 + AFTER * 1000);
const { data } = await send('Page.captureScreenshot', { format: 'png' }, page); writeFileSync(out + '.png', Buffer.from(data, 'base64'));
const got = (await send('Runtime.evaluate', { expression: `({ ...window.__ff, iv: 0, origin: performance.timeOrigin, res: performance.getEntriesByType('resource').map(r => [r.name.replace(location.origin, ''), r.startTime | 0, r.responseEnd | 0, r.transferSize]), log: document.getElementById('log').innerText.split('\\n') })`, returnByValue: true }, page)).result.value;
const server = JSON.parse(await post('/__log')); await post('/__log', 'POST');
writeFileSync(out + '.json', JSON.stringify({ query, port, phone: PHONE, cpu, stop, marks: got.marks, origin: got.origin, rows: got.rows, res: got.res, server, cons }));
const s = k => got.marks[k] ? (got.marks[k] / 1000).toFixed(1) : '-';
console.log(`${out}: engine ${s('engine')} menu ${s('menu')} steady ${s('steady')} curtain ${s('curtain')} s, ${(server.reduce((a, r) => a + r.bytes, 0) / 1e6).toFixed(1)} MB in ${server.length} requests${stop ? ' STOP ' + stop.slice(0, 200) : ''} cpu ${JSON.stringify(cpu)}`);
bye(stop ? 1 : 0);
