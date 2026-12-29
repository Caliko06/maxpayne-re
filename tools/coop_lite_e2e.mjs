import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { startRelay } from './coop_relay.mjs';
import { launchGate, gateStop } from './webgate.mjs';
const HOSTLITE = process.argv[2] === 'host', NOLITE = process.argv[2] === 'none';   // which side is lite; none = the control: the main engine on both
const LEVEL = process.env.LEVEL || 'part1_level1';
const P = +(process.env.PORT || (HOSTLITE ? 5286 : 5287)), R = P + 10, OUT = 'out/lite_coop'; mkdirSync(OUT, { recursive: true });
startRelay(R, { quiet: true });
const srv = spawn('python3', ['tools/serve.py', process.env.HOME + '/mp/game', String(P)], { env: { ...process.env, RN_SAVE_DIR: process.env.HOME + '/mp/save-' + P }, stdio: 'ignore' });
const bs = [], t0 = Date.now(), log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1), ...a);
const done = async c => { for (const b of bs) await b.close().catch(() => {}); srv.kill(); process.exit(c); };
setTimeout(() => { log('CAP'); done(2); }, 60000 + +(process.env.JOIN_MS || 80000));
await sleep(1500);
async function open(name, q) {
  const b = await launchGate(`http://127.0.0.1:${P}`, { profileTag: '-' + name }); bs.push(b);
  const p = b.pages()[0], logs = [], bad = [];
  p.on('console', m => { const s = m.text(); logs.push(s); if (gateStop.test(s)) { bad.push(s); log(name, 'BAD', s.slice(0, 200)); } if (/coop|lite|S_Load/i.test(s)) log(name, s.slice(0, 160)); });
  p.on('pageerror', e => { bad.push(e.message); log(name, 'PAGEERROR', e.message); });
  await p.goto(`http://127.0.0.1:${P}/?coop_ws=ws://127.0.0.1:${R}&coop_p2p=0&profile=low&${q}`, { waitUntil: 'domcontentloaded' });
  return { name, p, b, logs, bad };
}
const read = x => x.p.evaluate(() => { const c = window.__mpCoop, m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2, u = m?.HEAPU32, b = m?._rn_coop_box?.() >>> 2;
  const f = b ? new Float32Array(u.buffer, (b + 13) * 4, 3) : [];
  return { lite: window.MP_LITE, mode: g ? u[g + 3] : -1, ctl: g ? u[g + 351] & 1 : 0, link: c?.linkState, room: c?.room, role: c?.role, mb: c?.menuBridge, es: c?.engineState, p2: c?.p2Ptr, p2hits: c?.rxApplied, me: [...f].map(v => +v.toFixed(2)), peer: c?.peerPos?.map(v => +v.toFixed(2)), err: c?.err, shown: window.RN_PACE?.shown, cap: document.querySelector('#coop-cap .cc-txt')?.textContent }; }).catch(e => ({ err: e.message }));
const until = async (x, fn, what, ms = 90000) => { const e = Date.now() + ms; let v, was = ''; while (Date.now() < e) { v = await read(x); const at = `link ${v.link} mode ${v.mode} engine ${v.es} control ${v.ctl} caption ${v.cap}`; if (at !== was) { log(x.name, at, 'frames', v.shown); was = at; } if (v.ctl && !x.ctlAt) x.ctlAt = Date.now(); if (!v.ctl) x.ctlAt = 0; if (fn(v)) { log(x.name, what, JSON.stringify(v)); return true; } await sleep(300); } log(x.name, 'TIMEOUT', what, JSON.stringify(v)); return false; };
const fps = async (x, s = 8) => { const a = (await read(x)).shown; await sleep(s * 1000); return ((await read(x)).shown - a) / s; };
const key = (x, k, ms) => x.p.keyboard.press(k, { delay: ms }).catch(() => {});
const lq = NOLITE ? '' : '&engine=lite', host = await open('host', 'level=' + LEVEL + (HOSTLITE ? lq : ''));
const client = await open('client', 'level=' + LEVEL + (HOSTLITE ? '' : lq));
const L = HOSTLITE ? host : client;
await Promise.all([until(host, v => v.mode === 3, 'playing'), until(client, v => v.mode === 3, 'playing')]);
await sleep(4000); log('lite solo fps', await fps(L));
await host.p.evaluate(() => window.__mpCoop.openRoom('LITE1'));
const menu = HOSTLITE || NOLITE ? null : await open('menu', 'engine=lite&nolauncher=1');
if (menu) { await until(menu, v => v.mode === 1, 'menu', 40000); await sleep(9000); await menu.p.screenshot({ path: OUT + '/lite_menu.png' }); log('menu bridge', JSON.stringify(await menu.p.evaluate(() => ({ lob: window.__mpCoop.lobbies, bad: 0 })))); log('menu errors', menu.bad.length); await menu.b.close(); }
await sleep(500); await client.p.evaluate(() => window.__mpCoop.joinRoom('LITE1'));
// The level's opening scene plays on each side first (part1_level1: about 35 s) and the partner appears only when both players have
// control (host/coop.c), so the limit counts from there, not from the join: 40 s from the join failed on every engine (2026-12-24).
const ok = await Promise.all([host, client].map(x => until(x, v => v.link === 'active' && v.peer, 'ACTIVE', +(process.env.JOIN_MS || 80000))));
const wait = (Date.now() - Math.max(host.ctlAt, client.ctlAt)) / 1000; log('active', wait.toFixed(1), 's after both had control'); ok.push(wait < 10);
await sleep(3000);
const a = [await read(host), await read(client)];
await Promise.all([key(host, 'w', 2500), key(client, 's', 2500)]); await sleep(1000);
const b = [await read(host), await read(client)];
log('host   before/after', JSON.stringify(a[0]), JSON.stringify(b[0])); log('client before/after', JSON.stringify(a[1]), JSON.stringify(b[1]));
log('lite co-op fps', await fps(L));
for (const x of [host, client]) { await x.p.screenshot({ path: `${OUT}/${HOSTLITE ? 'litehost' : 'liteclient'}_${x.name}.png` }); writeFileSync(`${OUT}/${HOSTLITE ? 'litehost' : 'liteclient'}_${x.name}.log`, x.logs.join('\n')); log(x.name, 'errors', x.bad.length); }
await done(ok.every(Boolean) ? 0 : 1);
