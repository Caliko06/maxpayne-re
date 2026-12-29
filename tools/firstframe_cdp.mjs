// Cold-visit waterfall under CDP Network.emulateNetworkConditions against tools/r2sim.mjs.
// Usage: RN_CDP_MBIT=20 RN_CDP_RTT=60 node tools/firstframe_cdp.mjs <port> <out-prefix> [newgame|level=part0_level1|level=part1_level1]
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const [port, out, modeArg = 'level=part0_level1'] = process.argv.slice(2);
const IS_NEWGAME = modeArg === 'newgame';
const IS_SEED = modeArg.startsWith('seed=');
const LEVEL = IS_NEWGAME ? 'part0_level1' : IS_SEED ? modeArg.slice(5) : (/level=(\w+)/.exec(modeArg)?.[1] || 'part0_level1');
const SECS = +process.env.RN_SECS || 140;
const MBIT = +process.env.RN_CDP_MBIT || 20;
const RTT = +process.env.RN_CDP_RTT || 60;
const THROUGHPUT = Math.floor(MBIT * 1e6 / 8); // bytes/sec
const KEEP = process.env.RN_PROFILE;
const query = IS_NEWGAME ? 'bootprof=1' : IS_SEED ? `${modeArg}&born=1&bootprof=1` : `${modeArg}&bootprof=1`;
const url = `https://maxpayne.localhost:${port}/?${query}`;
const profile = KEEP || mkdtempSync(join(tmpdir(), 'mp-ffcdp-'));
const spki = createHash('sha256').update(new X509Certificate(readFileSync(process.env.RN_CERT || 'build/r2sim-cert.pem')).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const dbg = 9000 + (+port % 1000);
if (await fetch(`http://127.0.0.1:${dbg}/json/version`).then(() => 1, () => 0)) { console.error(`CDP port ${dbg} busy`); process.exit(1); }

const chrome = spawn(process.env.RN_CHROME || join(homedir(), '.local/bin/chrome-bot'), [
  '--headless=new', '--mute-audio', '--enable-unsafe-webgpu', '--use-angle=metal',
  '--ignore-gpu-blocklist', '--no-first-run', '--disable-extensions', '--disable-sync',
  '--disable-component-update', '--disable-background-networking',
  `--ignore-certificate-errors-spki-list=${spki}`, `--remote-debugging-port=${dbg}`, `--user-data-dir=${profile}`, 'about:blank'
], { stdio: 'ignore' });

const bye = code => { chrome.kill('SIGKILL'); if (!KEEP) try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} process.exit(code); };
for (const e of ['uncaughtException', 'unhandledRejection']) process.on(e, x => { console.error(x); bye(1); });
for (const e of ['SIGTERM', 'SIGINT']) process.on(e, () => bye(1));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let info; for (let i = 0; i < 100 && !info; i++) { try { info = await (await fetch(`http://127.0.0.1:${dbg}/json/version`)).json(); } catch { await sleep(100); } }
if (!info) { console.error('no CDP'); bye(1); }
const ws = new WebSocket(info.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let seq = 0; const pend = new Map(), cons = [], cdpNet = new Map(), netEvents = [];
const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
  const id = ++seq; pend.set(id, { ok, no, method });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const netCond = { offline: false, latency: RTT, downloadThroughput: THROUGHPUT, uploadThroughput: THROUGHPUT };
const attachNet = async sid => {
  try {
    await send('Network.enable', {}, sid);
    await send('Network.emulateNetworkConditions', netCond, sid);
  } catch {}
};

let onEvent = () => {};
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  const p = pend.get(m.id);
  if (p) { pend.delete(m.id); m.error ? p.no(new Error(p.method + ': ' + m.error.message)) : p.ok(m.result); }
  else onEvent(m);
};

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: page } = await send('Target.attachToTarget', { targetId, flatten: true });
let navT0 = 0;
let workerNetCount = 0;

onEvent = m => {
  if (m.method === 'Runtime.consoleAPICalled') cons.push([Date.now(), m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 260)]);
  if (m.method === 'Runtime.exceptionThrown') cons.push([Date.now(), 'EXC ' + JSON.stringify(m.params.exceptionDetails).slice(0, 400)]);
  if (m.method === 'Target.attachedToTarget') {
    const sid = m.params.sessionId;
    (async () => {
      await attachNet(sid);
      workerNetCount++;
      if (m.params.waitingForDebugger) await send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
    })();
  }
  if (m.method === 'Network.requestWillBeSent') {
    const k = (m.sessionId || '') + ':' + m.params.requestId;
    cdpNet.set(k, { url: m.params.request.url, t0: Date.now(), bytes: 0 });
  }
  if (m.method === 'Network.loadingFinished') {
    const k = (m.sessionId || '') + ':' + m.params.requestId;
    const r = cdpNet.get(k);
    if (r) { r.t1 = Date.now(); r.bytes = m.params.encodedDataLength || 0; netEvents.push(r); }
  }
};

await send('Runtime.enable', {}, page);
await send('Page.enable', {}, page);
await send('Network.enable', {}, page);
await send('Network.emulateNetworkConditions', netCond, page);
await send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: true }, page);
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, page);

await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
  const R = window.__ff = { rows: [], marks: {} };
  const mark = k => { R.marks[k] ??= performance.now(); };
  const str = (u, a) => { let s = ''; for (let k = 0; k < 32 && u[a + k]; k++) s += String.fromCharCode(u[a + k]); return s; };
  R.iv = setInterval(() => {
    const M = window.RN_M; if (!M?._rn_gamestate_addr) return; mark('engine');
    const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32, f = M.HEAPF64; if (!b) return; mark('gamestate');
    const D = M._rn_telem_addr() >>> 3, P = M._rn_bootprof_addr ? M._rn_bootprof_addr() >>> 3 : 0;
    const mode = u[b + 3], fl = u[b + 4], bp = window.MP_BP || {};
    const lv = str(M.HEAPU8, (b + 32) * 4), boot = document.getElementById('boot')?.style.display === 'none' ? 0 : 1;
    const fade = (fl >> 8) & 15;
    const steady = mode === 3 && (fl & 3) === 3 && fade === 1 && lv === ${JSON.stringify(LEVEL)};
    if (mode === 1 && fade === 1) mark('menu');
    if (!boot) mark('curtain');
    if (mode === 2 && fade === 1) mark('comic');
    if (steady) mark('steady');
    if (steady && (u[b + 351] & 1)) mark('control');
    R.rows.push([performance.now(), mode, fl & 0xfff, boot, ...(P ? f.slice(P, P + 9) : [0,0,0,0,0,0,0,0,0]), f[D + 4], f[D + 1], f[D], bp.runMs || 0, bp.texMs || 0, bp.pipeMs || 0, bp.texKb || 0, bp.pipes || 0, window.RN_PACE?.shown || 0, lv, u[b + 351] & 1]);
  }, 50);
})()` }, page);

const keyTap = async (key, code, vk) => {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, page);
  await sleep(60);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, page);
  await sleep(80);
};

// Clear server log before navigation
await fetch(`https://127.0.0.1:${port}/__log`, { method: 'POST' }).catch(() => {});
const post = (p, method = 'GET') => send('Runtime.evaluate', { expression: `fetch('${p}', { method: '${method}' }).then(r => r.text())`, awaitPromise: true, returnByValue: true }, page).then(r => r.result.value);

const t0 = navT0 = Date.now();
const nav = await send('Page.navigate', { url }, page);
if (nav.errorText) { console.error('navigate: ' + nav.errorText); bye(1); }

let marks = {}, stop = '', newGameSent = false, lastEsc = 0;
while (Date.now() - t0 < SECS * 1000) {
  await sleep(200);
  const r = (await send('Runtime.evaluate', {
    expression: `(() => {
      const m = window.__ff?.marks || {}, last = window.__ff?.rows?.at(-1);
      return { m, mode: last?.[1] || 0, fade: ((last?.[2] || 0) >> 8) & 15, lv: last?.[22] || '', ctl: last?.[23] || 0, stop: (document.querySelector('#log .stop')?.textContent || '') };
    })()`,
    returnByValue: true
  }, page).catch(() => null))?.result?.value;
  if (!r) continue;
  marks = r.m;
  if (r.stop) { stop = r.stop; break; }
  if (IS_NEWGAME && marks.menu && !newGameSent) {
    newGameSent = true;
    // Trigger New Game immediately from main menu (exact same sequence as tools/born_player.mjs)
    await send('Runtime.evaluate', {
      expression: `window.MPFF?.send?.(['maxpayne_gamemode->gm_init(part0_level1);', 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 180000)`,
      returnByValue: true
    }, page).catch(() => {});
  }
  // If in graphic novel (mode 2, steady), press Escape to skip comic
  if (IS_NEWGAME && newGameSent && r.mode === 2 && r.fade === 1 && Date.now() - lastEsc > 1200) {
    lastEsc = Date.now();
    await keyTap('Escape', 'Escape', 27);
  }
  if (marks.control) break;
}

await sleep(500);
const { data } = await send('Page.captureScreenshot', { format: 'png' }, page);
writeFileSync(out + '.png', Buffer.from(data, 'base64'));
const got = (await send('Runtime.evaluate', {
  expression: `({ ...window.__ff, iv: 0, origin: performance.timeOrigin, res: performance.getEntriesByType('resource').map(r => [r.name.replace(location.origin, ''), r.startTime | 0, r.responseEnd | 0, r.transferSize]), log: document.getElementById('log').innerText.split('\\n') })`,
  returnByValue: true
}, page)).result.value;
const server = JSON.parse(await post('/__log'));
await post('/__log', 'POST');

writeFileSync(out + '.json', JSON.stringify({ mode: modeArg, level: LEVEL, mbit: MBIT, rtt: RTT, port, workerNetCount, stop, marks: got.marks, origin: got.origin, rows: got.rows, res: got.res, server, cdpNet: netEvents, cons }));

const s = k => got.marks[k] ? (got.marks[k] / 1000).toFixed(1) : '-';
const srv = server.map(r => ({ ...r, s: r.t - got.origin, e: (r.end || r.t) - got.origin }));
const mbAt = t => t ? (srv.filter(r => r.s < t).reduce((a, r) => a + r.bytes, 0) / 1e6).toFixed(2) : '-';
console.log(`${out} [${MBIT}M/${RTT}ms ${modeArg}]: engine=${s('engine')}s menu=${s('menu')}s (${mbAt(got.marks.menu)}MB) steady=${s('steady')}s control=${s('control')}s (${mbAt(got.marks.control)}MB) total=${(server.reduce((a, r) => a + r.bytes, 0) / 1e6).toFixed(2)}MB/${server.length}req workers=${workerNetCount}${stop ? ' STOP ' + stop.slice(0, 160) : ''}`);
bye(stop ? 1 : 0);
