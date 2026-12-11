// Two headless Chrome peers in one online co-op room (web/coop.js) through tools/coop_relay.mjs:
// Proves real auto-role/follow or direct join, engine COOP_ACTIVE state, bidirectional WASD convergence of P2's actual
// in-engine position (p2Pos -> peerPos, rxApplied > 0), live partner HP > 0, zero STOPs, and face-to-face screenshots.
// Usage (Air M5): node tools/coop_e2e.mjs [--game ~/mp/game] [--level part1_level1] [--mobile] [--secs 240] [--impair RTT_MS,JITTER_MS,DROP_PCT] [--cut-ms 5000] [--breakthrough]
// Ports: relay 5299, host page 5193, client page 5194 (serve.py requires 5190-5199 under RN_SWEEP_DIR; check `air.sh status` for busy 519x ports).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from './webgate.mjs';
import { startRelay } from './coop_relay.mjs';
import { startTlsFront } from './coop_tls_front.mjs';
import { runDmg } from './coop_dmg_scene.mjs';

const { values: a } = parseArgs({ options: {
  game: { type: 'string', default: existsSync(join(homedir(), 'mp/game')) ? join(homedir(), 'mp/game') : join(homedir(), 'Games/maxpayne-cc') },
  level: { type: 'string', default: 'part1_level1' }, profile: { type: 'string', default: '' },
  mobile: { type: 'boolean', default: false },
  revive: { type: 'boolean', default: false },
  presence: { type: 'boolean', default: false }, dmg: { type: 'string', default: '' },
  'host-device': { type: 'string', default: '' }, 'host-profile': { type: 'string', default: '' },
  'client-device': { type: 'string', default: '' }, 'client-profile': { type: 'string', default: '' },
  'single-origin': { type: 'boolean', default: false }, 'tls-key': { type: 'string', default: '' },
  'tls-cert': { type: 'string', default: '' }, tls: { type: 'boolean', default: false },
  secs: { type: 'string', default: '240' }, 'no-p2': { type: 'boolean', default: false },
  transition: { type: 'string', default: '' }, 'spawn-only': { type: 'boolean', default: false },
  levels: { type: 'string', default: '' }, 'external-relay': { type: 'boolean', default: false },
  outdir: { type: 'string', default: '' }, 'sweep-hold': { type: 'boolean', default: false },
  'census-from': { type: 'string', default: '' }, resume: { type: 'boolean', default: false },
  relay: { type: 'string', default: '5299' }, host: { type: 'string', default: '5193' }, client: { type: 'string', default: '5194' },
  breakthrough: { type: 'boolean', default: false }, through: { type: 'boolean', default: false },
  impair: { type: 'string', default: '' }, 'trace-out': { type: 'string', default: '' }, 'cut-ms': { type: 'string', default: '0' },
} });
const hostDev = a['host-device'] || 'desktop';
const hostProf = a['host-profile'] || a.profile || '';
const clientDev = a['client-device'] || (a.mobile ? 'phone' : 'desktop');
const clientProf = a['client-profile'] || (a.mobile ? 'compact' : a.profile) || '';
assert(existsSync(a.game), `missing game dir ${a.game}`);
const ROOM = 'ROSCOE', deadline = Date.now() + Number(a.secs) * 1000, left = () => Math.max(1000, deadline - Date.now());
const tmp = mkdtempSync(join(tmpdir(), 'mp-coop-e2e-'));
const procs = [], browsers = [];
let tlsKey = a['tls-key'], tlsCert = a['tls-cert'];

function serve(port) {
  return new Promise((ok, bad) => {
    if (port > 5399) return bad(new Error('no free coop page port in 5300-5399'));
    if (port === Number(a.relay)) return serve(port + 1).then(ok, bad);
    const p = spawn('python3', ['tools/serve.py', a.game, String(port)], { env: { ...process.env, RN_SWEEP_DIR: a.outdir || join(tmp, String(port)), RN_COOP_RELAY_PORT: a.relay }, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p); let out = '', err = '', done = false;
    const timer = setTimeout(() => { if (!done) { done = true; bad(new Error(`serve.py :${port} startup timeout`)); } }, Math.min(30000, left()));
    p.stdout.on('data', d => { out += d; if (!done && out.includes('sweep ready\n')) { done = true; clearTimeout(timer); ok(port); } });
    p.stderr.on('data', d => { err += d; });
    p.once('exit', c => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (/Address already in use|EADDRINUSE/.test(err)) serve(port + 1).then(ok, bad);
      else bad(new Error(`serve.py :${port} exited ${c}: ${err.slice(-400)}`));
    });
  });
}

async function open(name, port, role, { device = 'desktop', profile = '', withLevel = true } = {}) {
  const q = new URLSearchParams({ coop: ROOM, nomovies: '1', files: 'server' });
  if (!a['single-origin']) q.set('coop_ws', `ws://127.0.0.1:${a.relay}/ws/${ROOM}`);
  if (a.dmg) q.set('env', 'RN_DMG=1');
  if (role) q.set('coop_role', role);
  if (withLevel) q.set('level', a.level);
  if (profile) q.set('profile', profile);
  if (device && device !== 'desktop') q.set('device', device);
  const url = `${(tlsKey || a.tls) ? `https://127.0.0.1:${a.host}` : `http://127.0.0.1:${port}`}/?${q}`;
  const b = await launchGate(url, { ignoreHTTPSErrors: !!(tlsKey || a.tls), profileTag: a['single-origin'] ? `-${name}` : '' }); browsers.push(b);
  const page = b.pages()[0] || await b.newPage(), stops = [], proofs = [], dmg = [];
  if (device === 'phone') await page.setViewportSize({ width: 844, height: 390 });
  else if (a['single-origin'] || a['sweep-hold']) await page.setViewportSize({ width: 1000, height: 700 });
  page.on('console', m => { const s = m.text(); if (gateStop.test(s)) stops.push(s); if (/COOP_REVIVE/.test(s)) proofs.push(s); if (/COOP_DMG/.test(s)) dmg.push(s); if (/coop|COOP_PROOF|relay|STOP|abort|Error|RN_JUMP|webgpu|game|boot/i.test(s) && !(a.dmg && /COOP_DMG/.test(s) && !/via_hit=1|gate|emit=(ENEMY|PEER)_DMG/.test(s))) console.log(`[${name}] ${s}`); });
  page.on('pageerror', e => { stops.push('pageerror: ' + e.message); console.log(`[${name}] pageerror: ${e.message}`); });
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: left() });
  if (tlsKey || a.tls) {
    const headers = response.headers();
    assert.equal(headers['cross-origin-opener-policy'], 'same-origin', `${name} missing COOP`);
    assert.equal(headers['cross-origin-embedder-policy'], 'require-corp', `${name} missing COEP`);
    assert.equal(headers['cross-origin-resource-policy'], 'same-origin', `${name} missing CORP`);
  }
  return { name, page, stops, proofs, dmg, device };
}

const coop = p => p.page.evaluate(() => ({ ...window.__mpCoop, ff: window.MPFF?.read?.() && { mode: window.MPFF.read().mode, flags: window.MPFF.read().flags, level: window.MPFF.read().level } }));
// Page-side reader: guest fields are unaligned, so read through a DataView over the shared heap (HEAP32 is exported on every build).
const PP_SRC = () => {
  window.__pp = () => {
    const m = window.RN_M, g = window.__mpCoop?.p2Ptr >>> 0;
    if (!m || !g) return null;
    const base = m.HEAP32[((m._rn_telem_addr() >>> 0) + 120) >>> 2] >>> 0; // host.h Telem.guest_mem: wasm address of guest 0
    const dv = new DataView(m.HEAP32.buffer, base);
    const u8 = a => dv.getUint8(g + a), u32 = a => dv.getUint32(g + a, true), i32 = a => dv.getInt32(g + a, true), f32 = a => dv.getFloat32(g + a, true);
    const u32g = a => dv.getUint32(a, true), i32g = a => dv.getInt32(a, true);
    const arsenal = u32(0x398), ws = arsenal ? u32g(arsenal + 0xc) : 0;
    return { weapon: u8(0x2a9), presence: u8(0x29d), weaponAnim: ws ? i32g(ws + 0x1c3) : -1,
      shots: ws ? i32g(ws + 0x223) : 0, dead: u8(0x235), posY: f32(0x76), velY: f32(0x422) };
  };
};
// 10 ms sampler: a shoot-dodge is short, so one late sample misses it. ST+0x70 (actor+0x29e) is set by DodgeSpecific::onEnter 0x764840.
const WATCH_SRC = () => {
  const w = window.__ppw = { on: true, st70: 0, maxY: -1e9, minY: 1e9, maxVy: 0, maxSpeed: 0, n: 0 };
  const t = setInterval(() => {
    if (!w.on) return clearInterval(t);
    const m = window.RN_M, g = window.__mpCoop?.p2Ptr >>> 0; if (!m || !g) return;
    const base = m.HEAP32[((m._rn_telem_addr() >>> 0) + 120) >>> 2] >>> 0, dv = new DataView(m.HEAP32.buffer, base + g);
    w.n++; w.st70 += dv.getUint8(0x29e) ? 1 : 0;
    const y = dv.getFloat32(0x76, true), vy = dv.getFloat32(0x422, true), sp = Math.hypot(dv.getFloat32(0x41e, true), dv.getFloat32(0x426, true));
    w.maxY = Math.max(w.maxY, y); w.minY = Math.min(w.minY, y); w.maxVy = Math.max(w.maxVy, vy); w.maxSpeed = Math.max(w.maxSpeed, sp);
  }, 10);
};
const actorPresence = p => p.page.evaluate(() => window.__pp?.() ?? null);
const wireWeapons = p => p.page.evaluate(() => {
  const m = window.RN_M, box = m?._rn_coop_box?.() >>> 0;
  return box ? { local: m.HEAP32[(box + 120) >>> 2], peer: m.HEAP32[(box + 1964) >>> 2] } : null;
});
const dist = (u, v) => u && v ? Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) : NaN;
const brief = s => `role=${s.role} state=${s.engineState} conn=${s.connected} box=${s.box} tx=${s.txPackets} drop=${s.droppedPackets} rx=${s.rxPackets} rtt=${s.rttMs}ms p2=${s.p2Ptr} p2Hp=${s.p2Hp} p2Pos=${JSON.stringify(s.p2Pos)} yaw=${s.localYaw?.toFixed?.(2)} applied=${s.rxApplied} en=${s.enemies} local=${JSON.stringify(s.localPos)} peer=${JSON.stringify(s.peerPos)}`;

// In-page sampler: reads the guest's own position (CoopBox p1 @52) and P2's (stat_p2_pos @1868) straight from wasm memory every
// 4 ms with Date.now() (same clock on both pages), so P2-vs-partner error does not include Playwright polling skew.
const traceOn = p => p.page.evaluate(() => {
  const m = window.RN_M, box = m._rn_coop_box() >>> 0, T = window.__trace = { l: [], p: [], stop: false };
  const f = at => { const v = new Float32Array(m.HEAPU8.buffer, box + at, 3); return [v[0], v[1], v[2]]; };
  let pl = '', pp = '';
  (function loop() {
    if (T.stop) return;
    const t = Date.now(), l = f(52), p = f(1868), kl = l.join(), kp = p.join();
    if (kl !== pl) { T.l.push([t, ...l, ...f(100)]); pl = kl; } // + p1 vel3 (box 52+48)
    if (kp !== pp) { T.p.push([t, ...p]); pp = kp; }
    setTimeout(loop, 4);
  })();
});
const traceOff = p => p.page.evaluate(() => { window.__trace.stop = true; return window.__trace; });
const pct = (xs, q) => xs.length ? xs.slice().sort((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : NaN;
// error(t) = |P2(t) - partner(t - owd)| uses the partner's position at the same wall-clock instant (nearest earlier sample).
function traceStats(mover, watcher) {
  const L = mover.l, P = watcher.p, err = [], steps = [];
  let j = 0;
  for (const [t, x, y, z] of P) {
    while (j + 1 < L.length && L[j + 1][0] <= t) j++;
    if (L[j] && L[j][0] <= t) err.push(Math.hypot(x - L[j][1], z - L[j][3])); // horizontal: P2 spawns/falls with a vertical offset
  }
  for (let i = 1; i < P.length; i++) steps.push(Math.hypot(P[i][1] - P[i - 1][1], P[i][3] - P[i - 1][3]));
  const snaps = steps.filter(d => d > 0.25).length;
  return { n: err.length, errP50: pct(err, .5), errP95: pct(err, .95), errMax: Math.max(0, ...err), stepP50: pct(steps, .5), stepP95: pct(steps, .95), stepMax: Math.max(0, ...steps), snaps, frames: steps.length };
}
const netStats = [];

async function walk(mover, watcher, keys = [['KeyW', 1300], ['KeyD', 900]]) {
  const m0 = await coop(mover), w0 = await coop(watcher);
  const vp = mover.page.viewportSize() || { width: 1280, height: 900 };
  if (mover.device === 'desktop') await mover.page.mouse.click(vp.width / 2, vp.height / 2);
  await Promise.all([traceOn(mover), traceOn(watcher)]);
  for (const [k, ms] of keys) {
    await mover.page.keyboard.down(k);
    await sleep(ms);
    await mover.page.keyboard.up(k);
  }
  await sleep(750);
  const [tm, tw] = await Promise.all([traceOff(mover), traceOff(watcher)]);
  const ts = traceStats(tm, tw);
  if (a['trace-out']) { mkdirSync(dirname(a['trace-out']), { recursive: true }); writeFileSync(`${a['trace-out']}.${mover.name}.json`, JSON.stringify({ mover: tm.l, p2: tw.p })); }
  netStats.push({ mover: mover.name, ...ts });
  const m1 = await coop(mover), w1 = await coop(watcher);
  const moved = dist(m0.localPos, m1.localPos), seen = dist(w0.peerPos, w1.peerPos);
  const p2Moved = dist(w0.p2Pos, w1.p2Pos), p2Gap = dist(m1.localPos, w1.p2Pos);
  console.log(`${mover.name} walks: own=${moved.toFixed(2)}m peerSaw=${seen.toFixed(2)}m p2Moved=${p2Moved.toFixed(2)}m p2Gap=${p2Gap.toFixed(2)}m dApplied=${w1.rxApplied - w0.rxApplied} local=${JSON.stringify(m1.localPos)} p2=${JSON.stringify(w1.p2Pos)}`);
  const f = v => v.toFixed(2);
  console.log(`NETQ p2err(${watcher.name}) vs ${mover.name}: n=${ts.n} p50=${f(ts.errP50)}m p95=${f(ts.errP95)}m max=${f(ts.errMax)}m | frame step p50=${f(ts.stepP50)} p95=${f(ts.stepP95)} max=${f(ts.stepMax)}m snaps(>0.25m)=${ts.snaps}/${ts.frames}`);
  assert(moved > 0.5, `${mover.name} did not move (${moved})`);
  assert(seen > 0.5, `${watcher.name} did not see ${mover.name} move (${seen})`);
  if (!a['no-p2']) {
    assert(w1.rxApplied > w0.rxApplied, `${watcher.name} did not apply snapshots (rxApplied stuck at ${w1.rxApplied})`);
    assert(p2Moved > 0.4, `${watcher.name} in-engine p2Pos did not move (${p2Moved})`);
    assert(p2Gap < 0.8, `${watcher.name} in-engine p2Pos diverged from ${mover.name} (${p2Gap.toFixed(2)}m)`);
  }
}

async function facePartner(p, shoulderOffset = 0.14) {
  let sign = 1;
  for (let i = 0; i < 16; i++) {
    const s = await coop(p);
    if (!s.localPos || !s.peerPos) return;
    const want = Math.atan2(s.peerPos[0] - s.localPos[0], s.peerPos[2] - s.localPos[2]) + shoulderOffset;
    const err = Math.atan2(Math.sin(want - s.localYaw), Math.cos(want - s.localYaw));
    if (Math.abs(err) < 0.06) break;
    const counts = Math.round(sign * Math.max(-140, Math.min(140, (err * 180 / Math.PI) / 0.36)));
    await p.page.evaluate(dx => { const m = window.RN_M; if (m?._rn_input_ring) Atomics.add(m.HEAP32, (m._rn_input_ring() >>> 2) + 2, dx); }, counts);
    await sleep(110);
    const s2 = await coop(p);
    const err2 = Math.atan2(Math.sin(want - s2.localYaw), Math.cos(want - s2.localYaw));
    if (i === 0 && Math.abs(err2) > Math.abs(err)) sign = -sign;
  }
}

async function walkTowardPartner(mover) {
  for (let i = 0; i < 16; i++) {
    const s = await coop(mover), gap = dist(s.localPos, s.peerPos);
    if (gap < 1.25) return gap;
    await facePartner(mover, 0);
    await mover.page.keyboard.down('KeyW'); await sleep(300); await mover.page.keyboard.up('KeyW');
    await sleep(250);
  }
  const s = await coop(mover);
  return dist(s.localPos, s.peerPos);
}
// One chapter's census row from a child log. The harness's own final state lines carry no [host]/[client] prefix
// ('final host (desktop): role=host state=3 ...'), so they are matched bare; applied= is bound per peer because a
// single min() over both peers reports the client's counter as the chapter's.
const CENSUS_COLS = ['level', 'boot', 'both_active', 'p2_spawned_host', 'p2_spawned_client', 'applied_host', 'applied_client', 'gate_line', 'first_error'];
function censusRow(level, log) {
  const lines = log.split('\n'), bare = line => line.replace(/^\[(?:host|client)\]\s*/, '');
  const gate = lines.find(line => gateStop.test(bare(line))) || '';
  const applied = peer => {
    const m = [...log.matchAll(new RegExp(`(?:final|PASS) ${peer} \\([^)]*\\)[^\\n]*?applied=(\\d+)`, 'g'))];
    return m.length ? Number(m[m.length - 1][1]) : -1;
  };
  let firstError = lines.find(line => /^(?:FAIL|STOP|abort)/i.test(bare(line)) || /pageerror:/.test(line)) || '';
  if (!firstError && !/PASS coop e2e:/.test(log)) firstError = 'run did not finish (no PASS coop e2e line)';
  // ACTIVE is read from the final line, or from the PASS line when the run aborted later (walk/assertion) and never
  // printed a final state.
  const active = peer => new RegExp(`(?:final ${peer} \\([^)]*\\)|PASS ${peer} \\([^)]*\\) in \\S+):[^\\n]*state=3(?:\\D|$)`).test(log);
  return [level,
    /PASS host \(/.test(log) && /PASS client \(/.test(log),
    active('host') && active('client'),
    /\[host\] COOP_PROOF spawned p2=/.test(log), /\[client\] COOP_PROOF spawned p2=/.test(log),
    applied('host'), applied('client'), gate, firstError];
}
const censusLine = row => row.map(value => String(value).replaceAll('\t', ' ').replaceAll('\n', ' ')).join('\t');
const rowPasses = row => row[2] === true && row[3] === true && row[4] === true && row[5] > 0 && row[6] > 0 && !row[7] && !row[8];
// Read an existing census.tsv so a run killed mid-way keeps the chapters it already proved.
function readCensus(path) {
  const kept = new Map();
  if (!existsSync(path)) return kept;
  for (const line of readFileSync(path, 'utf8').split('\n').slice(1)) {
    const cells = line.split('\t');
    if (cells.length < CENSUS_COLS.length) continue;
    cells[2] = cells[2] === 'true'; cells[3] = cells[3] === 'true'; cells[4] = cells[4] === 'true';
    cells[5] = Number(cells[5]); cells[6] = Number(cells[6]);
    kept.set(cells[0], cells);
  }
  return kept;
}

let code = 1, clientRegistryPath = '', originalClientRegistry = null, relay = null;
const sweepPorts = new Set();
try {
  assert(!(a.tls || tlsKey) || a['single-origin'], 'TLS proof requires --single-origin');
  if (a['census-from']) {
    // Rebuild the census from logs a previous run left on disk: <dir>/<level>/console.txt.
    const { runInNewContext } = await import('node:vm');
    const sandbox = { window: {}, fetch: () => new Promise(() => {}) };
    runInNewContext(readFileSync('web/ffwd.js', 'utf8'), sandbox);
    const order = sandbox.window.MPFF.ORDER, dir = a['census-from'];
    const requested = a.levels && a.levels !== 'all' ? a.levels.split(',') : order;
    const rows = [CENSUS_COLS];
    for (const level of order.filter(level => requested.includes(level))) {
      const logPath = join(dir, level, 'console.txt');
      const row = existsSync(logPath) ? censusRow(level, readFileSync(logPath, 'utf8')) : [level, false, false, false, false, -1, -1, '', 'not run'];
      rows.push(row);
      console.log(`${rowPasses(row) ? 'PASS' : 'FAIL'} census ${level}: active=${row[2]} p2=${row[3]}/${row[4]} applied=${row[5]}/${row[6]} gate=${row[7] || 'none'} error=${row[8] || 'none'}`);
    }
    const out = join(dir, 'census.tsv');
    writeFileSync(out, rows.map(censusLine).join('\n') + '\n');
    console.log(`census -> ${out} (${rows.length - 1} chapters, ${rows.slice(1).filter(rowPasses).length} pass)`);
    throw Object.assign(new Error('census complete'), { silent: true });
  }
  // 1. Relay smoke: two raw WebSockets in one room, binary frame each way.
  if (a.levels) {
    const sandbox = { window: {}, fetch: () => new Promise(() => {}) };
    const { runInNewContext } = await import('node:vm');
    runInNewContext(readFileSync('web/ffwd.js', 'utf8'), sandbox);
    const order = sandbox.window.MPFF.ORDER;
    const ids = new Set(readFileSync('web/level_hint.tsv', 'utf8').trim().split('\n').map(line => line.split('\t')[0]));
    assert.equal(ids.size, order.length, 'level_hint.tsv and MPFF.ORDER disagree');
    const requested = a.levels === 'all' ? order : a.levels.split(',').filter(Boolean);
    assert(requested.length && requested.every(level => ids.has(level)), 'unknown/empty --levels entry');
    const levels = order.filter(level => requested.includes(level));
    assert.equal(levels.length, new Set(requested).size, 'duplicate level in --levels');
    const relay = await startRelay(Number(a.relay), { quiet: true });
    procs.push({ kill: () => relay.close() });
    const output = a.outdir || 'out/coop_sweep';
    mkdirSync(output, { recursive: true });
    const censusPath = join(output, 'census.tsv');
    const rows = readCensus(censusPath);
    const writeCensus = () => writeFileSync(censusPath, [CENSUS_COLS, ...order.filter(level => rows.has(level)).map(level => rows.get(level))].map(censusLine).join('\n') + '\n');
    for (let i = 0; i < levels.length; i++) {
      const level = levels[i], dir = join(output, level);
      if (a.resume && rows.has(level) && rowPasses(rows.get(level))) { console.log(`SKIP census ${level} (already passes)`); continue; }
      mkdirSync(dir, { recursive: true });
      const args = ['tools/coop_e2e.mjs', '--game', a.game, '--level', level, '--secs', a.secs,
        '--relay', a.relay, '--host', a.host, '--client', a.client,
        '--external-relay', '--outdir', dir, '--sweep-hold'];
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.on('data', chunk => { if (log.length < 4 << 20) log += chunk; });
      child.stderr.on('data', chunk => { if (log.length < 4 << 20) log += chunk; });
      let timer;
      const childResult = await Promise.race([
        new Promise(resolve => child.once('close', (status, signal) => resolve({ status, signal }))),
        new Promise(resolve => { timer = setTimeout(() => {
          const error = new Error(`level timeout after ${a.secs}s`);
          child.once('close', () => resolve({ status: null, error }));
          child.kill('SIGKILL');
        }, (Number(a.secs) + 90) * 1000); })
      ]);
      clearTimeout(timer);
      const hostPort = Number(/\[sweep\] ports host=(\d+)/.exec(log)?.[1] || 5300);
      const clientPort = Number(/\[sweep\] ports host=\d+ client=(\d+)/.exec(log)?.[1] || 5301);
      sweepPorts.add(hostPort); sweepPorts.add(clientPort);
      const telemPath = join(dir, `webcheck-${hostPort}.telemetry.ndjson`);
      let fps = '';
      if (existsSync(telemPath)) {
        try {
          const messages = readFileSync(telemPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
          const header = messages.find(message => message.kind === 'session');
          if (header) {
            const ti = header.cols.indexOf('t'), pi = header.cols.indexOf('present'), mi = header.cols.indexOf('mode');
            const gameMode = header.modes.indexOf('game'), times = [];
            let previous = null;
            for (const row of messages.flatMap(message => message.rows || []).sort((x,y) => x[ti]-y[ti])) {
              if (row[mi] !== gameMode) { previous = null; continue; }
              if (!row[pi]) continue;
              if (previous !== null && row[ti] > previous) times.push(row[ti]-previous);
              previous = row[ti];
            }
            times.sort((x,y) => x-y);
            if (times.length) fps = `${(1000 / times[Math.floor((times.length - 1) * 0.5)]).toFixed(1)} p50 / ${(1000 / times[Math.floor((times.length - 1) * 0.99)]).toFixed(1)} p1 (${times.length})`;
          }
        } catch { /* incomplete telemetry means FPS is unavailable */ }
      }
      rmSync(telemPath, { force: true });
      rmSync(join(dir, 'webcheck-5301.telemetry.ndjson'), { force: true });
      writeFileSync(join(dir, 'console.txt'), log);
      const row = censusRow(level, log);
      rows.set(level, row);
      writeCensus();
      const fpsNote = fps ? ` fps=${fps}` : '';
      console.log(`${rowPasses(row) ? 'PASS' : 'FAIL'} census ${level}: active=${row[2]} p2=${row[3]}/${row[4]} applied=${row[5]}/${row[6]} gate=${row[7] || 'none'} error=${row[8] || 'none'}${fpsNote}`);
    }
    writeFileSync(join(output, 'failures.txt'), order.filter(level => rows.has(level) && !rowPasses(rows.get(level)))
      .map(level => { const row = rows.get(level); return `${level}\tapplied=${row[5]}/${row[6]}\tgate=${row[7] || 'none'}\terror=${row[8] || 'none'}`; }).join('\n') + '\n');
    code = [...rows.values()].length && [...rows.values()].every(rowPasses) ? 0 : 1;
    throw Object.assign(new Error('levels complete'), { silent: true });
  } else {
    if (!a['external-relay']) {
      const [rttMs = 0, rttJitterMs = 0, dropPct = 0] = a.impair ? a.impair.split(',').map(Number) : [];
      assert(!a.impair || ([rttMs, rttJitterMs, dropPct].every(Number.isFinite) && rttMs >= 0 && rttJitterMs >= 0 && dropPct >= 0 && dropPct <= 100), '--impair expects non-negative RTT,jitter and drop percent 0..100');
      relay = await startRelay(Number(a.relay), { quiet: true, delayMs: rttMs / 2, jitterMs: rttJitterMs / 2, dropPct, impairRoom: ROOM });
      procs.push({ kill: () => relay.close() });
      const ws = role => new Promise((ok, bad) => { const s = new WebSocket(`ws://127.0.0.1:${a.relay}/ws/SMOKE?role=${role}`); s.binaryType = 'arraybuffer'; s.msgs = []; s.onmessage = e => s.msgs.push(e.data); s.onopen = () => ok(s); s.onerror = bad; });
      const [h, c] = [await ws('host'), await ws('client')]; const t0 = performance.now();
      h.send(new Uint8Array([1, 2, 3])); c.send(new Uint8Array([4, 5]));
      while ((h.msgs.length < 3 || c.msgs.length < 2) && performance.now() - t0 < 2000) await sleep(10);
      const bin = s => s.msgs.find(m => typeof m !== 'string'), rt = (performance.now() - t0).toFixed(1);
      assert.deepEqual([...new Uint8Array(bin(c))], [1, 2, 3]); assert.deepEqual([...new Uint8Array(bin(h))], [4, 5]);
      console.log(`PASS relay round trip ${rt} ms: host got ${JSON.stringify(h.msgs.filter(m => typeof m === 'string'))}`);
      h.close(); c.close();
    }
  }

  // 2. Two game pages in one room (host loads level; client joins WITHOUT coop_role to test auto-role assignment).
  let hostPort = Number(a.host), clientPort = Number(a.client);
  if (a['single-origin']) { clientPort = await serve(clientPort); hostPort = clientPort; }
  else [hostPort, clientPort] = await Promise.all([serve(hostPort), serve(clientPort)]);
  if (a.levels && a['external-relay']) console.log(`[sweep] ports host=${hostPort} client=${clientPort}`);
  if (a.tls) {
    tlsKey = join(tmp, 'tls-key.pem'); tlsCert = join(tmp, 'tls-cert.pem');
    const cert = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsKey, '-out', tlsCert,
      '-days', '1', '-subj', '/CN=127.0.0.1'], { encoding: 'utf8' });
    assert.equal(cert.status, 0, `openssl certificate generation failed: ${cert.stderr}`);
  }
  if (tlsKey) {
    assert(tlsCert, '--tls-cert is required with --tls-key');
    const tls = await startTlsFront({ port: Number(a.host), upstream: Number(a.client), key: tlsKey, cert: tlsCert });
    procs.push({ kill: () => tls.close() });
  }
  if (a.impair) {
    // Slow motion is unbound in the stock profile; bind its original action to T on the client (test port registry only) so
    // the event ring carries real EVT_BT_TOGGLE events (same binding as the combat lane).
    clientRegistryPath = join(dirname(a.game), `save-${a.client}`, 'registry.tsv');
    mkdirSync(dirname(clientRegistryPath), { recursive: true });
    originalClientRegistry = existsSync(clientRegistryPath) ? readFileSync(clientRegistryPath) : null;
    // The stock Input Settings block (movement, fire...) is needed whole: a registry with only the T binding unbinds WASD.
    const prefix = 'HKCU\\software\\Remedy Entertainment\\Max Payne\\Input Settings\t';
    const lines = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'coop', 'input_settings.tsv'), 'utf8').split(/\r?\n/).filter(Boolean);
    lines.push(`${prefix}Input Settings Version\t4\t09000000`, `${prefix}30 Button0 type\t4\t01000000`, `${prefix}30 Button0 value\t4\t14000000`);
    writeFileSync(clientRegistryPath, lines.join('\n') + '\n');
  }
  const H = await open('host', hostPort, 'host', { device: hostDev, profile: hostProf, withLevel: true });
  await H.page.waitForFunction(() => window.__mpCoop?.role === 'host', null, { timeout: left(), polling: 100 });
  const C = await open('client', clientPort, '', { device: clientDev, profile: clientProf, withLevel: true });

  const ready = async p => {
    await p.page.waitForFunction(([lv, needP2]) => {
      const s = window.MPFF?.read?.(), c = window.__mpCoop;
      return s && s.level === lv && s.mode === 3 && (s.flags & 3) === 3 && c?.connected && c.rxPackets > 10 && (!needP2 || (c.p2Ptr && c.engineState === 3));
    }, [a.level, !a['no-p2']], { timeout: left(), polling: 500 }).catch(async e => { console.log(`FAIL ${p.name} wait: ${brief(await coop(p))} ${JSON.stringify((await coop(p)).ff)}`); throw e; });
    console.log(`PASS ${p.name} (${p.device}) in ${a.level}: ${brief(await coop(p))}`);
    if (tlsKey || a.tls) assert.equal((await coop(p)).ws, `wss://127.0.0.1:${a.host}/ws/${ROOM}`, `${p.name} did not select same-origin WSS`);
  };
  await Promise.all([ready(H), ready(C)]);
  await Promise.all([H, C].map(p => p.page.waitForFunction(() => {
    const s = window.MPFF?.read?.();
    return s && window.MPFF.inControl(s) && (s.control & 7) === 1;
  }, null, { timeout: left(), polling: 200 })));
  if (a.transition) {
    assert.notEqual(a.transition, a.level, 'transition target must differ from initial level');
    const sent = await H.page.evaluate(lv => window.MPFF.send([`maxpayne_gamemode->gm_init(${lv});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 180000), a.transition);
    assert(sent, `host chapter switch to ${a.transition} did not complete`);
    for (const p of [H, C]) {
      await p.page.waitForFunction(([lv]) => {
        const s = window.MPFF?.read?.(), c = window.__mpCoop;
        return s?.level === lv && s.mode === 3 && c?.connected && c.rxPackets > 10 && c.p2Ptr && c.engineState === 3;
      }, [a.transition], { timeout: left(), polling: 500 }).catch(async e => { console.log(`FAIL ${p.name} transition: ${brief(await coop(p))} ${JSON.stringify((await coop(p)).ff)}`); throw e; });
      console.log(`PASS ${p.name} followed transition to ${a.transition}: ${brief(await coop(p))}`);
    }
  }
  if (a.revive) {
    assert(!a.mobile, '--revive uses desktop input in this scenario');
    await Promise.all([H, C].map(p => p.page.setViewportSize({ width: 1000, height: 700 })));
    // Create a real gap, then use the game's script surface to deal lethal damage through setHealth.
    await facePartner(C, 0);
    await C.page.keyboard.down('KeyW'); await sleep(900); await C.page.keyboard.up('KeyW');
    await sleep(350);
    assert(await C.page.evaluate(() => window.MPFF.send(['player->c_sethealth(0);'])), 'client down command did not complete');
    await Promise.all([
      C.page.waitForFunction(() => (window.__mpCoop?.localFlags & 16) !== 0, null, { timeout: left(), polling: 100 }),
      H.page.waitForFunction(() => (window.__mpCoop?.peerFlags & 16) !== 0, null, { timeout: left(), polling: 100 }),
    ]);
    await sleep(500);
    assert((await coop(C)).localFlags & 16, 'client left downed state without a revive');
    assert((await coop(C)).localHp <= 0.2, `downed client health recovered unexpectedly: ${(await coop(C)).localHp}`);
    console.log(`PASS client downed: hp=${(await coop(C)).localHp} host peerFlags=${(await coop(H)).peerFlags}`);
    const shotDir = 'out/coop_revive'; mkdirSync(shotDir, { recursive: true });
    await H.page.screenshot({ path: `${shotDir}/down_host.png` });
    await C.page.screenshot({ path: `${shotDir}/down_client.png` });
    const downPos = (await coop(C)).localPos;
    await C.page.keyboard.down('KeyW'); await sleep(700); await C.page.keyboard.up('KeyW'); await sleep(200);
    const lockedMove = dist(downPos, (await coop(C)).localPos);
    assert(lockedMove < 0.25, `downed client moved ${lockedMove.toFixed(2)}m despite input lock`);

    const gap = await walkTowardPartner(H);
    assert(gap < 1.45, `host did not approach downed client (gap=${gap.toFixed(2)}m)`);
    await H.page.keyboard.down('KeyE'); await sleep(1800); await H.page.keyboard.up('KeyE');
    await C.page.waitForFunction(() => !(window.__mpCoop?.localFlags & 16) && window.__mpCoop?.localHp >= 24, null, { timeout: left(), polling: 100 });
    await sleep(300);
    console.log(`PASS client revived: hp=${(await coop(C)).localHp} host gap=${gap.toFixed(2)}m`);
    await H.page.screenshot({ path: `${shotDir}/revived_host.png` });
    await C.page.screenshot({ path: `${shotDir}/revived_client.png` });

    // OWNER rule: nobody revives -> after 30 s the downed player gets up next to the partner (host/coop_revive.c RESPAWN_SECS).
    await facePartner(H, Math.PI); await H.page.keyboard.down('KeyW'); await sleep(1200); await H.page.keyboard.up('KeyW'); await sleep(300);
    assert(await C.page.evaluate(() => window.MPFF.send(['player->c_sethealth(0);'])), 'client second down command did not complete');
    await C.page.waitForFunction(() => (window.__mpCoop?.localFlags & 16) !== 0, null, { timeout: left(), polling: 100 });
    const downAt = Date.now(), downGap = dist((await coop(C)).localPos, (await coop(C)).peerPos);
    await sleep(10000);
    assert((await coop(C)).localFlags & 16, 'client got up before the 30 s respawn');
    await C.page.screenshot({ path: `${shotDir}/respawn_wait_client.png` });
    await C.page.waitForFunction(() => !(window.__mpCoop?.localFlags & 16) && window.__mpCoop?.localHp >= 24, null, { timeout: Math.min(left(), 40000), polling: 100 });
    await sleep(500);
    const rs = await coop(C), upGap = dist(rs.localPos, rs.peerPos);
    assert(C.proofs.some(x => x.includes('respawn')), 'no COOP_REVIVE respawn line');
    assert(upGap > 0.5 && upGap < 2, `respawned client is ${upGap.toFixed(2)}m from the host (want beside, not inside)`);
    console.log(`PASS client respawned after ${((Date.now() - downAt) / 1000).toFixed(1)}s: hp=${rs.localHp} gap ${downGap.toFixed(2)}m -> ${upGap.toFixed(2)}m`);
    await C.page.screenshot({ path: `${shotDir}/respawned_client.png` });

    assert((await Promise.all([H, C].map(p => p.page.evaluate(() => window.MPFF.send(['player->c_sethealth(0);']))))).every(Boolean), 'both-down commands failed');
    await Promise.all([H, C].map(p => p.page.waitForFunction(() =>
      (window.__mpCoop?.localFlags & 8) !== 0 && (window.__mpCoop?.peerFlags & 8) !== 0,
      null, { timeout: Math.min(left(), 15000), polling: 100 })));
    assert(H.proofs.some(x => x.includes('both_down')) && C.proofs.some(x => x.includes('both_down')), 'both browsers did not enter retail death path');
    await sleep(15000);
    const afterDeath = await Promise.all([H, C].map(async p => ({name: p.name, ...(await coop(p))})));
    await H.page.screenshot({ path: `${shotDir}/both_down_host.png` });
    await C.page.screenshot({ path: `${shotDir}/both_down_client.png` });
    console.log(`OBS both-down after 15s: ${afterDeath.map(s => `${s.name}=mode${s.ff?.mode}/${s.ff?.level} gsFlags${s.ff?.flags} hp${s.localHp} coopFlags${s.localFlags}`).join(' ')}`);
    assert(afterDeath.every(s => s.ff?.mode === 3 && s.ff.level === a.level && (s.ff.flags & 3) === 3 && !(s.ff.flags & 4)),
      'both players did not return to the same level alive through the retail death/reload path');
    console.log('PASS both-down: both pages returned to the same level with a live player after the retail reload');
  } else if (a.through) {
    // The heroes pass through each other (host/coop.c coop_hero_sweep). The client spawns on the host's own spot: it must
    // be able to step away, then walk straight back through the standing host.
    const gapNow = async () => { const s = await coop(C); return Math.hypot(s.localPos[0] - s.peerPos[0], s.localPos[2] - s.peerPos[2]); };
    const spawnGap = await gapNow();
    await C.page.keyboard.down('KeyS'); await sleep(450); await C.page.keyboard.up('KeyS'); await sleep(600);
    const away = await gapNow();
    console.log(`through: spawn gap ${spawnGap.toFixed(2)} m, after stepping back ${away.toFixed(2)} m`);
    assert(away > 0.8, `client could not step away from the host: ${spawnGap.toFixed(2)} -> ${away.toFixed(2)} m`);
    const spot = (await coop(C)).peerPos;
    await facePartner(C, 0);
    await traceOn(C);
    await C.page.keyboard.down('KeyW'); await sleep(1000); await C.page.keyboard.up('KeyW'); await sleep(300);
    const walked = (await traceOff(C)).l.map(([, x, , z]) => Math.hypot(x - spot[0], z - spot[2]));
    const closest = Math.min(...walked), end = await gapNow();
    await C.page.screenshot({ path: `${a.outdir || 'out'}/through_client.png` });
    assert(closest < 0.35, `client could not walk through the host: closest ${closest.toFixed(2)} m, from ${away.toFixed(2)} m`);
    console.log(`PASS through: client crossed the host, closest ${closest.toFixed(2)} m (from ${away.toFixed(2)} m, ends ${end.toFixed(2)} m)`);
  } else if (!a['spawn-only'] && !a.transition) {
    await Promise.all([H, C].map(async p => {
      await p.page.evaluate(() => window.MPFF.send(['player->c_pickupweapon(beretta);', 'player->c_pickupammo(beretta, 90);']));
      if (p.device === 'desktop') await p.page.mouse.click(640, 450);
      await p.page.keyboard.press('Digit2');
    }));
    await walk(H, C, [['KeyW', 450], ['KeyD', 380]]);
    await walk(C, H, [['KeyW', 450], ['KeyA', 320]]);
    await Promise.all([facePartner(H, -0.22), facePartner(C, -0.22)]);
  }
  if (a.impair && !a['spawn-only'] && !a.transition) {
    const tx0 = (await coop(C)).txEvents, rx0 = (await coop(H)).rxEvents, lost0 = (await coop(H)).lostEvents;
    for (let i = 0; i < 16; i++) { await C.page.keyboard.down('KeyT'); await sleep(90); await C.page.keyboard.up('KeyT'); await sleep(110); } // T = slow-motion toggle (0x4cea60) in the test registry
    await sleep(800);
    const tx1 = (await coop(C)).txEvents, rx1 = (await coop(H)).rxEvents, lost1 = (await coop(H)).lostEvents;
    console.log(`event delivery (client BT): tx=${tx1 - tx0} rx=${rx1 - rx0} ringLost=${lost1 - lost0}`);
  }
  if (a.breakthrough) {
    // WebRTC P2P upgrade + bypass of the (impaired) WS relay, 60 fps enemy kinematics, 3D waypoint, then P2P -> WS failover.
    assert(!a['no-p2'] && !a['spawn-only'] && !a.transition, '--breakthrough needs a gameplay run with P2');
    const bt = p => p.page.evaluate(() => { const c = window.__mpCoop || {}; return {
      transport: c.transport, p2pRx: c.p2pRx, p2pTx: c.p2pTx, wsRx: c.wsRx, wsTx: c.wsTx, rttMs: c.rttMs, jitterMs: c.jitterMs, engineState: c.engineState,
      enSmoothSteps: c.enSmoothSteps, enHardSnaps: c.enHardSnaps, enFirePulses: c.enFirePulses, waypoint: c.waypoint ?? null }; });
    const net = o => ({ transport: o.transport, p2pRx: o.p2pRx, wsRx: o.wsRx, rttMs: o.rttMs, jitterMs: o.jitterMs });
    const upDeadline = Date.now() + 8000;
    let bh, bc;
    do { [bh, bc] = await Promise.all([bt(H), bt(C)]); if (bh.transport === 'p2p' && bc.transport === 'p2p' && bh.p2pRx > 20 && bc.p2pRx > 20) break; await sleep(250); } while (Date.now() < upDeadline);
    console.log(`BREAKTHROUGH_P2P host=${JSON.stringify(net(bh))} client=${JSON.stringify(net(bc))}`);
    assert(bh.transport === 'p2p' && bc.transport === 'p2p' && bh.p2pRx > 20 && bc.p2pRx > 20, `P2P upgrade failed: host=${JSON.stringify(net(bh))} client=${JSON.stringify(net(bc))}`);
    const rttImpaired = a.impair ? Number(a.impair.split(',')[0]) : 0;
    if (rttImpaired >= 100) assert(bh.rttMs < 50 && bc.rttMs < 50, `P2P did not bypass the impaired relay (impair rtt ${rttImpaired} ms): host rtt ${bh.rttMs} client rtt ${bc.rttMs}`);
    console.log(`PASS breakthrough p2p: both peers on UDP${rttImpaired >= 100 ? `, rtt host ${bh.rttMs} ms client ${bc.rttMs} ms vs impaired relay ${rttImpaired} ms` : ''}`);

    // 3 s combat/walk window: enemy smoothing delta on the client, screenshots while both peers move so the waypoint is in frame.
    const e0 = await bt(C);
    for (const p of [H, C]) if (p.device === 'desktop') { const vp = p.page.viewportSize() || { width: 1280, height: 900 }; await p.page.mouse.click(vp.width / 2, vp.height / 2); }
    await Promise.all([H, C].map(p => p.page.keyboard.down('KeyW')));
    await sleep(1500);
    mkdirSync('build', { recursive: true });
    await Promise.all([H.page.screenshot({ path: 'build/coop_bt_host.png' }), C.page.screenshot({ path: 'build/coop_bt_client.png' })]);
    await sleep(1500);
    await Promise.all([H, C].map(p => p.page.keyboard.up('KeyW')));
    const [eh, ec] = await Promise.all([bt(H), bt(C)]);
    console.log(`BREAKTHROUGH_ENEMY clientSmoothSteps=${ec.enSmoothSteps} clientHardSnaps=${ec.enHardSnaps} firePulses=${ec.enFirePulses}`);
    console.log(`BREAKTHROUGH_ENEMY window(3s) dSmooth=${ec.enSmoothSteps - e0.enSmoothSteps} dHardSnaps=${ec.enHardSnaps - e0.enHardSnaps} hardSnapRatio=${(ec.enHardSnaps / Math.max(1, ec.enSmoothSteps)).toFixed(3)}`);
    assert(ec.enSmoothSteps > 20, `0x642ed0 60 fps enemy kinematics never ran on the client (enSmoothSteps=${ec.enSmoothSteps})`);

    console.log(`BREAKTHROUGH_WAYPOINT host=${JSON.stringify(eh.waypoint)} client=${JSON.stringify(ec.waypoint)}`);
    const wpOk = w => !!w && w.visible === true && Number.isFinite(w.x) && Number.isFinite(w.y) && w.distM >= 0 && w.distM < 200;
    assert(wpOk(eh.waypoint) || wpOk(ec.waypoint), `no visible 3D waypoint on either peer: host=${JSON.stringify(eh.waypoint)} client=${JSON.stringify(ec.waypoint)}`);
    console.log('PASS breakthrough waypoint: build/coop_bt_host.png build/coop_bt_client.png');

    // Failover: kill the client's P2P channel; traffic must continue over the WS relay with no desync.
    const wsBefore = (await bt(C)).wsRx;
    await C.page.evaluate(() => window.__mpCoop._dropP2p());
    const fo = Date.now() + 3000;
    let fc, fh;
    do { await sleep(250); [fh, fc] = await Promise.all([bt(H), bt(C)]); if (fc.transport === 'ws' && fc.wsRx - wsBefore >= 10 && fc.engineState === 3 && fh.engineState === 3) break; } while (Date.now() < fo);
    console.log(`BREAKTHROUGH_FAILOVER client=${JSON.stringify(net(fc))} host=${JSON.stringify(net(fh))} wsRx ${wsBefore}->${fc.wsRx} state host=${fh.engineState} client=${fc.engineState}`);
    assert.equal(fc.transport, 'ws', `client did not fall back to ws (transport=${fc.transport})`);
    assert(fc.engineState === 3 && fh.engineState === 3, `desync after failover: host state=${fh.engineState} client state=${fc.engineState}`);
    assert(fc.wsRx - wsBefore >= 10, `client wsRx grew only ${fc.wsRx - wsBefore} after failover`);
    console.log(`PASS breakthrough failover: p2p -> ws seamless (wsRx +${fc.wsRx - wsBefore}, state=3)`);
  }
  if (Number(a['cut-ms']) > 0) {
    const cutAt = Date.now();
    relay.cutRoom(ROOM, Number(a['cut-ms']));
    await Promise.all([H, C].map(p => p.page.waitForFunction(() => !window.__mpCoop?.connected, null, { timeout: 5000 })));
    await sleep(Number(a['cut-ms']));
    const rx0 = await Promise.all([H, C].map(async p => (await coop(p)).rxPackets));
    try {
      await Promise.all([H, C].map((p, i) => p.page.waitForFunction(n => window.__mpCoop?.connected && window.__mpCoop.rxPackets > n, rx0[i], { timeout: 20000, polling: 200 })));
    } catch (e) {
      for (const p of [H, C]) { const s = await coop(p); console.log(`NETQ reconnect state ${p.name}: role=${s.role} err=${JSON.stringify(s.err)} connected=${s.connected} rx=${s.rxPackets} state=${s.engineState}`); }
      throw e;
    }
    console.log(`PASS reconnect after ${a['cut-ms']}ms relay cut: ${(Date.now() - cutAt)}ms until both peers restored`);
  }
  if (a.dmg) {
    const only = a.dmg === 'all' || a.dmg === '1' ? ['bullet', 'melee', 'grenade'] : [a.dmg];
    const r = await runDmg({ H, C, coop, left, only });
    for (const w of only) {
      const b = r.bySource[w];
      assert(b, `${w}: client logged no ENEMY_DMG commit`);
      assert.equal(b.hostNative, 0, `${w}: host applied native damage on ${b.id} (double apply)`);
      assert(Math.abs(b.clientHp - b.hostHp) < 0.06, `${w}: HP differs after settle, client ${b.clientHp} host ${b.hostHp}`);
      assert(b.hostApplied >= 1 && b.hostApplied <= b.clientCommits, `${w}: host applied ${b.hostApplied} for ${b.clientCommits} client commits`);
    }
  }
  if (a.presence) {
    assert(!a['spawn-only'] && !a.transition && !a.mobile, '--presence needs a desktop gameplay run');
    await C.page.setViewportSize({ width: 1000, height: 700 });
    await H.page.setViewportSize({ width: 1000, height: 700 });
    mkdirSync('out/coop_presence', { recursive: true });
    await H.page.evaluate(PP_SRC);
    // Configure the game's normally unbound shoot-dodge modifier as a real keyboard binding for this run.
    await C.page.evaluate(() => {
      const m = window.RN_M, base = m.HEAP32[((m._rn_telem_addr() >>> 0) + 120) >>> 2] >>> 0, action = base + 0x8a9168 + 10 * 0x29;
      m.HEAPU32[action >>> 2] = 1; // keyboard binding
      m.HEAPU32[(action + 4) >>> 2] = 0x2a; // DIK_LSHIFT
    });
    await C.page.evaluate(() => window.MPFF.send(['player->c_pickupweapon(ingram);', 'player->c_pickupammo(ingram, 90);']));
    await C.page.mouse.click(500, 350);
    await C.page.keyboard.press('Digit4');
    await C.page.waitForFunction(() => {
      const m = window.RN_M, box = m?._rn_coop_box?.() >>> 0;
      return box && m.HEAP32[(box + 120) >>> 2] === 8;
    }, null, { timeout: 12000, polling: 100 }).catch(async e => {
      throw new Error(`client did not switch to Ingram: ${JSON.stringify(await wireWeapons(C))}; ${e.message}`);
    });
    await H.page.waitForFunction(() => {
      const m = window.RN_M, box = m._rn_coop_box() >>> 0, pp = window.__pp?.();
      return pp && pp.weapon === 8 && m.HEAP32[(box + 1964) >>> 2] === 8;
    }, null, { timeout: 12000, polling: 100 }).catch(async e => {
      throw new Error(`host P2 did not equip the received Ingram: ${JSON.stringify({ host: await actorPresence(H), hostWire: await wireWeapons(H), clientWire: await wireWeapons(C) })}; ${e.message}`);
    });
    console.log(`PASS presence weapon switch: client=${JSON.stringify(await wireWeapons(C))} hostP2=${JSON.stringify(await actorPresence(H))}`);
    await H.page.screenshot({ path: 'out/coop_presence/weapon.png' });

    const beforeFire = await actorPresence(H);
    await C.page.mouse.down({ button: 'left' });
    await H.page.waitForFunction(prev => {
      const pp = window.__pp?.();
      return pp && pp.shots > prev && pp.weaponAnim >= 1 && pp.weaponAnim <= 3;
    }, beforeFire.shots, { timeout: 10000, polling: 25 }).catch(async e => {
      throw new Error(`host P2 did not fire through the native weapon path: ${JSON.stringify({ before: beforeFire, after: await actorPresence(H), client: await wireWeapons(C) })}; ${e.message}`);
    });
    console.log(`PASS presence native fire: P2 shots ${beforeFire.shots}->${(await actorPresence(H)).shots}`);
    await H.page.screenshot({ path: 'out/coop_presence/fire.png' });
    await sleep(250); await C.page.mouse.up({ button: 'left' });

    await C.page.keyboard.press('KeyR', { delay: 120 }); // a real key press outlasts one 30 Hz snapshot
    await H.page.waitForFunction(() => window.__pp?.()?.weaponAnim === 5, null, { timeout: 4000, polling: 25 }).catch(async e => {
      throw new Error(`host P2 did not reload: ${JSON.stringify(await actorPresence(H))}; ${e.message}`);
    });
    console.log(`PASS presence native reload: P2=${JSON.stringify(await actorPresence(H))}`);
    await H.page.screenshot({ path: 'out/coop_presence/reload.png' });
    const y0 = (await actorPresence(H))?.posY;
    await H.page.evaluate(WATCH_SRC);
    await C.page.keyboard.down('ShiftLeft'); await C.page.keyboard.down('KeyW');
    await sleep(60);
    for (const i of [1, 2, 3]) await H.page.screenshot({ path: `out/coop_presence/shoot_dodge_${i}.png` });
    await sleep(150);
    const dodgeFrame = await actorPresence(H);
    const wireIn = q => q.page.evaluate(() => { const m = window.RN_M, b = m._rn_coop_box() >>> 0, f = new Float32Array(m.HEAP32.buffer);
      return { txBtns: m.HEAP32[(b + 124) >>> 2], txAxes: [f[(b + 128) >>> 2], f[(b + 132) >>> 2]], rxBtns: m.HEAP32[(b + 1968) >>> 2], rxAxes: [f[(b + 1972) >>> 2], f[(b + 1976) >>> 2]] }; });
    console.log(`presence dodge wire: client=${JSON.stringify(await wireIn(C))} host=${JSON.stringify(await wireIn(H))}`);
    const dw = await H.page.evaluate(() => ({ ...window.__ppw }));
    console.log(`presence dodge watch: ${JSON.stringify(dw)}`);
    assert(dw.st70 > 0 || dw.maxVy > 0.5 || dw.maxY - y0 > 0.3, `P2 did not enter shoot-dodge: ${JSON.stringify({ y0, dodgeFrame, dw })}`);
    await sleep(350);
    await C.page.keyboard.up('KeyW'); await C.page.keyboard.up('ShiftLeft');
    const dodge = await actorPresence(H);
    console.log(`presence host P2 during shoot-dodge: ${JSON.stringify(dodgeFrame)} after: ${JSON.stringify(dodge)}`);
  }
  if (a['sweep-hold']) {
    // --secs also bounds boot+sync, so the hold is capped instead of spending the whole budget standing still.
    const stopAt = Date.now() + Math.min(45000, Number(a.secs) * 1000);
    while (Date.now() < stopAt) {
      for (const p of [H, C]) { await p.page.keyboard.down('KeyW'); await sleep(110); await p.page.keyboard.up('KeyW'); }
      await sleep(Math.min(4300, Math.max(0, stopAt - Date.now())));
    }
  }
  await sleep(900);
  const shots = a.presence ? 'out/coop_presence' : a['single-origin'] ? 'out/coop_net' : 'build';
  mkdirSync(shots, { recursive: true });
  const hostPng = a.outdir ? join(a.outdir, 'host.png') : a.presence ? `${shots}/final_host.png` : a['single-origin'] ? `${shots}/desktop.png` : a.mobile ? 'build/coop_cross_host.png' : 'build/coop_host.png';
  const clientPng = a.presence ? `${shots}/final_client.png` : a['single-origin'] ? `${shots}/phone.png` : a.mobile ? 'build/coop_cross_phone.png' : 'build/coop_client.png';
  if (!a.presence) { await H.page.screenshot({ path: hostPng }); await C.page.screenshot({ path: clientPng }); }
  for (const p of [H, C]) {
    const s = await coop(p);
    console.log(`final ${p.name} (${p.device}): ${brief(s)} err=${s.positionErrorM?.toFixed(2)}m maxErr=${s.maxPositionErrorM?.toFixed(2)}m maxP2Step=${s.maxP2StepM?.toFixed(2)}m lostEvents=${s.lostEvents}`);
    assert.equal(p.stops.length, 0, `${p.name}: ${p.stops.join(' | ')}`);
    assert.equal(s.version, 3, `${p.name} wrong CoopBox version ${s.version}`);
    assert.equal(s.syncHz, p.device === 'desktop' ? 30 : 15, `${p.name} unexpected syncHz=${s.syncHz}`);
    if (p.device === 'phone') {
      const overlap = await p.page.evaluate(() => {
        const els = [document.getElementById('coop-hp'), document.getElementById('coop-cap')].filter(Boolean);
        if (!els.length) return 'missing #coop-hp/#coop-cap';
        const hits = [];
        for (const box of els) {
          const c = box.getBoundingClientRect();
          if (c.width === 0 || c.height === 0) continue;
          for (const el of document.querySelectorAll('#touch .b, #touch .bar')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top) hits.push(`${box.id}:${el.className || el.getAttribute('aria-label')}`);
          }
        }
        return hits.length ? hits.join(',') : '';
      });
      assert.equal(overlap, '', `phone co-op HUD overlaps #touch controls: ${overlap}`);
    }
    if (!a['no-p2']) {
      if (!a.revive) {
        assert.equal(s.engineState, 3, `${p.name} engineState=${s.engineState} (expected COOP_ACTIVE=3)`);
        assert(s.rxApplied > 0, `${p.name} rxApplied=0`);
        assert(s.p2Hp > 0, `${p.name} partner dead (p2Hp=${s.p2Hp})`);
        if (!a['spawn-only'] && !a.transition) assert(s.enemies > 0, `${p.name} enemies=0`);
      }
    }
  }
  console.log(`PASS coop e2e: ${a.presence ? ['weapon.png', 'fire.png', 'reload.png', 'shoot_dodge_1.png', 'shoot_dodge_2.png', 'shoot_dodge_3.png'].map(f => `${shots}/${f}`).join(' ') : `${hostPng} ${clientPng}`}`);
  console.log(`NETQ_JSON ${JSON.stringify({ impair: a.impair || '0,0,0', walks: netStats })}`);
  if (relay) console.log(`relay impairment counters: ${JSON.stringify(relay.impairStats)}`);
  code = 0;
} catch (e) {
  if (!e.silent) console.log('FAIL ' + (e.stack || e).toString().slice(0, 1200));
} finally {
  if (clientRegistryPath) { if (originalClientRegistry) writeFileSync(clientRegistryPath, originalClientRegistry); else rmSync(clientRegistryPath, { force: true }); }
  for (const b of browsers) await b.close().catch(() => {});
  for (const p of procs) p.kill('SIGKILL');
  if (a.levels) {
    for (const port of sweepPorts) rmSync(`build/chrome-gate-${port}`, { recursive: true, force: true });
  }
  rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
