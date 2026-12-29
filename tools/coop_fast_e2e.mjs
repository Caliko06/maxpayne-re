// Two players on one package (build/public-cdn): fast mode (default) against ?mid=0, same measurement.
// Usage: node tools/coop_fast_e2e.mjs <dist> --tag fast|mid0 [--mid 0] [--secs 120] [--port 6260] [--relay 6261]
// Measures the partner's on-screen stand-in (CoopBox stat P2 position, published once per game frame): steps, speed changes,
// enemy count agreement, STOPs, and saves one screenshot of each player. Ports 6260-6279 only, localhost relay only.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from './webgate.mjs';
import { startRelay } from './coop_relay.mjs';

const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const DIST = resolve(argv[0]);
const TAG = opt('tag', 'fast'), MID = opt('mid', ''), PORT = +opt('port', 6260), RPORT = +opt('relay', 6261), SECS = +opt('secs', 120);
const LEVEL = opt('level', 'part1_level1'), NEXT = opt('next', ''), ROOM = 'FAST' + TAG.toUpperCase();
const OUT = opt('outdir', `build/coop_fast/${TAG}`);
if (PORT < 6260 || PORT > 6279 || RPORT < 6260 || RPORT > 6279) throw Error('ports 6260-6279 only');
mkdirSync(OUT, { recursive: true });
const srv = spawn(process.execPath, ['tools/startup_weight.mjs', DIST, '--serve', '--port', String(PORT)], { stdio: 'ignore' });
const relay = await startRelay(RPORT, { quiet: true });
for (let k = 0; k < 60; k++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/`); if (r.ok) break; } catch {} await sleep(250); }
const logs = { host: [], client: [] }, stops = { host: [], client: [] }, browsers = [];
async function open(name, role) {
  const q = new URLSearchParams({ nolauncher: '1', nomovies: '1', profile: 'medium', coop: ROOM, coop_ws: `ws://127.0.0.1:${RPORT}/ws/${ROOM}`, coop_role: role, level: LEVEL });
  if (MID) q.set('mid', MID);
  const url = `http://127.0.0.1:${PORT}/?${q}`;
  const tag = `-coopfast-${TAG}-${name}`, prof = `build/chrome-gate-${PORT}${tag}`;
  rmSync(prof, { recursive: true, force: true });
  const b = await launchGate(url, { profileTag: tag }); browsers.push(b);
  const page = b.pages()[0] || await b.newPage();
  page.on('console', m => { const s = m.text(); logs[name].push(s); if (gateStop.test(s)) stops[name].push(s); });
  page.on('pageerror', e => { const s = 'pageerror: ' + e.message; logs[name].push(s); stops[name].push(s); });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  return { name, page };
}
const state = p => p.page.evaluate(() => {
  const s = window.MPFF?.read?.() || {}, c = window.__mpCoop || {};
  return { mode: s.mode, level: s.level, flags: s.flags, ctl: s.control, hp: s.health, role: c.role, link: c.linkState, conn: c.connected,
    p2: !!c.p2Ptr, es: c.engineState, rxApplied: c.rxApplied, en: c.enemies, tx: c.txPackets, rx: c.rxPackets, p2Shots: c.p2Shots, p2Hits: c.p2Hits,
    local: c.localPos, peer: c.peerPos, p2Pos: c.p2Pos, mid: new URLSearchParams(location.search).get('mid') || 'default' };
});
const active = s => s.level === LEVEL && s.mode === 3 && (s.flags & 3) === 3 && s.conn && s.p2 && s.es === 3 && s.rxApplied > 0;
// 4 ms sampler of P2's position in wasm (CoopBox stat @1868) and local position (CoopBox p1 @52)
const traceOn = p => p.page.evaluate(() => {
  const m = window.RN_M, box = m._rn_coop_box() >>> 0, T = window.__tr = { p: [], l: [], stop: false, nh: 0 };
  const f = at => { const v = new Float32Array(m.HEAPU8.buffer, box + at, 3); return [v[0], v[1], v[2]]; };
  let kp = '', kl = '';
  (function loop() { if (T.stop) return; const t = performance.now(), pp = f(1868), ll = f(52), a = pp.join(), b = ll.join();
    if (a !== kp) { T.p.push([t, ...pp]); kp = a; } if (b !== kl) { T.l.push([t, ...ll]); kl = b; } setTimeout(loop, 4); })();
});
const traceOff = p => p.page.evaluate(() => { window.__tr.stop = true; return { p: window.__tr.p, l: window.__tr.l }; });
const quant = (xs, q) => xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : NaN;
const mean = xs => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
// speed per change interval of the stand-in (m/s), and unevenness = std/mean of those speeds
function motion(tr) {
  const speeds = [], dts = [], dists = [];
  for (let i = 1; i < tr.p.length; i++) {
    const a = tr.p[i - 1], b = tr.p[i], dt = (b[0] - a[0]) / 1000, d = Math.hypot(b[1] - a[1], b[3] - a[3]);
    dts.push(dt); dists.push(d); speeds.push(d / dt);
  }
  const mu = mean(speeds), sd = Math.sqrt(mean(speeds.map(v => (v - mu) ** 2)));
  const span = tr.p.length > 1 ? (tr.p.at(-1)[0] - tr.p[0][0]) / 1000 : 0;
  return { updates: tr.p.length, updatesPerSec: tr.p.length / Math.max(span, 1e-3), dtMsP50: quant(dts, .5) * 1000, dtMsP95: quant(dts, .95) * 1000,
    dtMsMax: Math.max(0, ...dts) * 1000, stepP50: quant(dists, .5), stepP95: quant(dists, .95), stepMax: Math.max(0, ...dists),
    speedMean: mu, speedCV: sd / (mu || 1), speedP50: quant(speeds, .5), speedP95: quant(speeds, .95) };
}
const face = async p => {
  for (let i = 0; i < 10; i++) {
    const s = await state(p); if (!s.local || !s.peer) return;
    const want = Math.atan2(s.peer[0] - s.local[0], s.peer[2] - s.local[2]);
    const yaw = await p.page.evaluate(() => window.__mpCoop?.localYaw ?? 0);
    const err = Math.atan2(Math.sin(want - yaw), Math.cos(want - yaw));
    const counts = Math.round(Math.max(-140, Math.min(140, (err * 180 / Math.PI) / 0.36)));
    await p.page.evaluate(dx => { const m = window.RN_M; if (m?._rn_input_ring) Atomics.add(m.HEAP32, (m._rn_input_ring() >>> 2) + 2, dx); }, counts);
    await sleep(80);
  }
};
const result = { tag: TAG, mid: MID || 'default', port: PORT, relay: RPORT, stops: {}, errors: [] };
let H, C;
try {
  H = await open('host', 'host'); C = await open('client', 'client');
  const t0 = Date.now();
  let hs, cs;
  for (const end = Date.now() + 75000; Date.now() < end; await sleep(300)) {
    [hs, cs] = await Promise.all([state(H), state(C)]);
    if (active(hs) && active(cs) && hs.ctl & 7) break;
  }
  result.readyMs = Date.now() - t0; result.host = hs; result.client = cs;
  if (!active(hs) || !active(cs)) throw Error('not active ' + JSON.stringify({ hs, cs }));
  // setup only: keep the pair alive while measuring (the stage fight is not under test here)
  await Promise.all([H, C].map(p => p.page.evaluate(() => window.MPFF.send(['player->c_setinvulnerable(true);']))));
  // face each other, then walk host while watching P2 on client, then client while watching P2 on host
  await Promise.all([face(H), face(C)]);
  await sleep(500);
  await H.page.screenshot({ path: `${OUT}/host_play.png` }); await C.page.screenshot({ path: `${OUT}/client_play.png` });
  const walks = [];
  for (const [mover, watcher] of [[H, C], [C, H]]) {
    const vp = mover.page.viewportSize() || { width: 1280, height: 900 };
    await mover.page.mouse.click(vp.width / 2, vp.height / 2);
    await Promise.all([traceOn(mover), traceOn(watcher)]);
    await mover.page.keyboard.down('KeyW'); await sleep(1600);
    await mover.page.keyboard.up('KeyW'); await sleep(700);
    const [tm, tw] = await Promise.all([traceOff(mover), traceOff(watcher)]);
    const mo = motion(tw), self = motion(tm);
    walks.push({ mover: mover.name, watcher: watcher.name, watched: mo, own: self });
  }
  result.walks = walks;
  // enemy agreement: compare the count each side has over 4 s
  const en = { host: [], client: [] };
  for (let i = 0; i < 12; i++) { const [a, b] = await Promise.all([state(H), state(C)]); en.host.push(a.en); en.client.push(b.en); await sleep(300); }
  result.enemies = { host: en.host, client: en.client, agree: en.host.every((v, i) => v === en.client[i]) };
  // one player leaves (client page closed) and comes back in the same room
  if (argv.includes('--leave')) {
    await C.page.close().catch(() => {}); await browsers[1].close().catch(() => {}); await sleep(700);
    const tl = Date.now(); let hostSaw = false;
    for (const end = Date.now() + 12000; Date.now() < end; await sleep(200)) { const a = await state(H); if (!a.conn) { hostSaw = true; break; } }
    const q = new URLSearchParams({ nolauncher: '1', nomovies: '1', profile: 'medium', coop: ROOM, coop_ws: `ws://127.0.0.1:${RPORT}/ws/${ROOM}`, coop_role: 'client', level: LEVEL });
    if (MID) q.set('mid', MID);
    const url = `http://127.0.0.1:${PORT}/?${q}`, tag = `-coopfast-${TAG}-client`;
    const b = await launchGate(url, { profileTag: tag }); browsers.push(b);
    const page = b.pages()[0] || await b.newPage();
    page.on('console', m => { const s = m.text(); logs.client.push('[back] ' + s); if (gateStop.test(s)) stops.client.push(s); });
    page.on('pageerror', e => { const s = 'pageerror: ' + e.message; logs.client.push('[back] ' + s); stops.client.push(s); });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    C = { name: 'client', page };
    let back = false;
    for (const end = Date.now() + 60000; Date.now() < end; await sleep(300)) {
      const [a, c] = await Promise.all([state(H), state(C)]);
      if (active(a) && active(c) && c.role === 'client') { back = true; result.afterReturn = { host: a, client: c }; break; }
    }
    result.leaveReturn = { hostSawDisconnect: hostSaw, back, ms: Date.now() - tl };
  }
  // client fires at a live enemy on the proven part1_level1 p2 platform: host simulates P2's weapon and counts shots/hits
  await Promise.all([H, C].map(p => p.page.evaluate(() => window.MPFF.send(['player->C_Teleport("::p2::w1");', '::s + stairs1::alert_enemies.TRIGGER->T_Activate();', 'player->c_removeallweapons(beretta);', 'player->c_pickupweapon(beretta);', 'player->c_pickupammo(beretta, 90);']))));
  await sleep(3500);
  const readEnemies = () => H.page.evaluate(() => {
    const m = window.RN_M, b = m?._rn_coop_box?.() >>> 0; if (!b) return [];
    const u = m.HEAPU32, d = new DataView(m.HEAPU8.buffer), n = Math.min(u[(b + 140) >>> 2], 48), out = [];
    for (let i = 0; i < n; i++) { const at = b + 144 + i * 32; out.push({ pos: [4, 8, 12].map(o => d.getFloat32(at + o, true)), hp: d.getFloat32(at + 20, true), flags: u[(at + 24) >>> 2] }); }
    return out;
  });
  const aimAt = async (p, pos) => {
    for (let i = 0; i < 14; i++) {
      const s = await state(p), yaw = await p.page.evaluate(() => window.__mpCoop?.localYaw ?? 0);
      const want = Math.atan2(pos[0] - s.local[0], pos[2] - s.local[2]), err = Math.atan2(Math.sin(want - yaw), Math.cos(want - yaw));
      if (Math.abs(err) < 0.05) return true;
      const counts = Math.round(Math.max(-140, Math.min(140, (err * 180 / Math.PI) / 0.36)));
      await p.page.evaluate(dx => { const m = window.RN_M; if (m?._rn_input_ring) Atomics.add(m.HEAP32, (m._rn_input_ring() >>> 2) + 2, dx); }, counts);
      await sleep(90);
    }
    return false;
  };
  const cpos = (await state(C)).local;
  const target = (await readEnemies()).filter(e => e.hp > 0.2 && !(e.flags & 1) && Math.abs(e.pos[1] - cpos[1]) < 1.2 && Math.hypot(e.pos[0] - cpos[0], e.pos[2] - cpos[2]) > 1.5 && Math.hypot(e.pos[0] - cpos[0], e.pos[2] - cpos[2]) < 12)
    .sort((a, b) => Math.hypot(a.pos[0] - cpos[0], a.pos[2] - cpos[2]) - Math.hypot(b.pos[0] - cpos[0], b.pos[2] - cpos[2]))[0];
  const vp = C.page.viewportSize() || { width: 1280, height: 900 };
  await C.page.mouse.click(vp.width / 2, vp.height / 2); await sleep(300);
  const s0 = await state(H);
  if (target) await aimAt(C, target.pos);
  await C.page.mouse.down({ button: 'left' }); await sleep(900); await C.page.mouse.up({ button: 'left' }); await sleep(900);
  const s1 = await state(H);
  result.shots = { target: target ? { pos: target.pos, hp: target.hp } : null, before: s0.p2Shots, after: s1.p2Shots, fired: (s1.p2Shots || 0) - (s0.p2Shots || 0), hits: (s1.p2Hits || 0) - (s0.p2Hits || 0) };
  result.host = await state(H); result.client = await state(C);
  // level change together (host asks its own game to switch); both must be active again in the new chapter
  if (NEXT) {
    const sent = await H.page.evaluate(lv => window.MPFF.send([`maxpayne_gamemode->gm_init(${lv});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 180000), NEXT);
    const tl = Date.now(); let ok = false;
    for (const end = Date.now() + 60000; Date.now() < end; await sleep(300)) {
      const [a, b] = await Promise.all([state(H), state(C)]);
      if (a.level === NEXT && b.level === NEXT && a.mode === 3 && b.mode === 3 && a.conn && b.conn && a.p2 && b.p2 && a.es === 3 && b.es === 3 && (a.flags & 3) === 3 && (b.flags & 3) === 3) { ok = true; result.after = { host: a, client: b }; break; }
      result.afterLast = { host: a, client: b };
    }
    result.transition = { sent, next: NEXT, ok, ms: Date.now() - tl };
    if (ok) {
      await sleep(700);
      await H.page.screenshot({ path: `${OUT}/host_after.png` }); await C.page.screenshot({ path: `${OUT}/client_after.png` });
    }
  }
} catch (e) {
  result.errors.push(String(e.stack || e).slice(0, 800));
  for (const x of [H, C]) if (x) await x.page.screenshot({ path: `${OUT}/${x.name}_fail.png` }).catch(() => {});
}
result.stops = { host: stops.host, client: stops.client };
result.logLines = { host: logs.host.length, client: logs.client.length };
writeFileSync(`${OUT}/host.log`, logs.host.join('\n') + '\n'); writeFileSync(`${OUT}/client.log`, logs.client.join('\n') + '\n');
result.end = { host: H && await state(H).catch(() => null), client: C && await state(C).catch(() => null) };
console.log('COOP_FAST_RESULT ' + JSON.stringify(result));
if (result.stops.host.length || result.stops.client.length) for (const n of ['host', 'client']) for (const s of stops[n].slice(0, 5)) console.log(`[${n}] ${s}`);
for (const b of browsers) await b.close().catch(() => {});
srv.kill(); relay.close();
process.exit(result.errors.length || result.stops.host.length || result.stops.client.length ? 1 : 0);
