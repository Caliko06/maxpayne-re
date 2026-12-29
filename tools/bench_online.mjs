// tools/bench_online.mjs: co-op click-to-play latency, two headless browsers (Air: run from the repo clone).
// Usage: ONLINE=1 PACKS=1 node tools/bench_online.mjs <outdir>   (ONLINE=1: live relay wss://maxpayne.cc, joiners at 20 Mbit/s + 40 ms)
// The OWNER counts online numbers only. It serves build/public-cdn (tools/build_public.py --cdn) through ~/mp/boot-measure/r2sim_pk.py,
// NOT web/: it refuses to run when a web/*.js differs from the package's copy (2026-12-08: three runs measured stale code).
// BENCH_CHECK_ONLY=1 runs only that check; BENCH_STALE_OK=1 skips it.
// Reproducible 4-flow multiplayer click-to-play latency benchmark (runs on Air M5 from ~/mp/repo).
// Measures real two-browser flows against build/public-cdn (r2sim_pk.py) with NOPACK=1:
//   1. LAN in-page JOIN (Menu -> real click in the native Open Games page -> control next to walking Host)
//   2. Rapid Leave + Immediate Rejoin (<300ms, testing JumpBox cancel + 3s host micro-cache + warm cache)
//   3. 20 Mbit/s + 40ms realistic Menu-to-Lobby JOIN (cold profile, 12s menu browse w/ speculative pre-warm -> [JOIN])
//   4. Cold Invite Link (?coop=CODE -> joinGate -> control next to Host, LAN)
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { pick, toPage } from './native_menu.mjs';
const { launchGate } = await import(pathToFileURL(resolve(process.cwd(), 'tools/webgate.mjs')).href);
const { startRelay } = await import(pathToFileURL(resolve(process.cwd(), 'tools/coop_relay.mjs')).href);

const ROOT = process.cwd();

{ // the package must be the code under test
  const { readdirSync, readFileSync, existsSync } = await import('node:fs');
  const pkg = `${ROOT}/build/public-cdn`, stale = [];
  for (const f of readdirSync(`${ROOT}/web`).filter(n => n.endsWith('.js')))
    if (existsSync(`${pkg}/${f}`) && !readFileSync(`${ROOT}/web/${f}`).equals(readFileSync(`${pkg}/${f}`))) stale.push(f);
  if (stale.length && !process.env.BENCH_STALE_OK) { console.error(`bench: build/public-cdn is stale vs web/: ${stale.join(' ')} (rerun tools/build_public.py --cdn or copy them)`); process.exit(3); }
  if (process.env.BENCH_CHECK_ONLY) { console.log('bench: package matches web/'); process.exit(0); }
}
const OUT = process.argv[2] || `${process.env.HOME}/mp/bench_5x`;
const HP = Number(process.env.HP || 5480), JP_THR = Number(process.env.JP_THR || 5481), RELAY = Number(process.env.RELAY || 5489);
const LEVEL = process.env.LEVEL || 'part1_level1';
const MENU_DWELL_MS = Number(process.env.MENU_DWELL_MS || 12000);
const ROOM = 'B5X' + String(Date.now()).slice(-3);
mkdirSync(OUT, { recursive: true });

const T0 = Date.now(), now = () => ((Date.now() - T0) / 1000).toFixed(1).padStart(6);
const log = s => console.log(`[${now()}] ${s}`);
const STOPRE = /^(?!ignored )(?:STOP|.*Aborted\(|.*RuntimeError|JS (?:error|rejection): |save |threads: pool exceeded|gpu\.js: pipeline refused)|pageerror|abort\(/;
const procs = [];
const results = { packs: !!process.env.PACKS, online: !!process.env.ONLINE, level: LEVEL, room: ROOM, flows: {}, stops: {} };

const ffRead = p => p.page.evaluate(() => {
  const r = window.MPFF?.read?.();
  return r && { mode: r.mode, flags: r.flags, level: r.level, control: r.control, health: r.health, pos: r.pos };
}).catch(() => null);
const coopRead = p => p.page.evaluate(() => {
  const c = window.__mpCoop;
  return c && { role: c.role, link: c.linkState, conn: c.connected, lv: c.level, plv: c.peerLevel, p2: c.p2Ptr, err: c.err, rtt: c.rttMs };
}).catch(() => null);
const dist = (a, b) => a && b ? +Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]).toFixed(2) : null;
const inCtl = s => !!(s && s.mode === 3 && (s.flags & 2) && ((s.flags >> 8) & 15) === 1 && (s.control & 1));
const until = async (fn, ms, step = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(step); }
  return null;
};

async function openTab(name, port, query) {
  const url = `http://127.0.0.1:${port}/?${query}`;
  const ctx = await launchGate(url, { profileTag: '-b5x-' + name });
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.setViewportSize({ width: 1000, height: 640 });
  const p = { name, ctx, page, lines: [], stops: [], navs: 0, t0: 0 };
  page.on('framenavigated', f => { if (f === page.mainFrame()) p.navs++; });
  page.on('console', m => {
    const s = m.text();
    p.lines.push(`[${now()}] ${s}`);
    if (STOPRE.test(s)) p.stops.push(s);
  });
  page.on('pageerror', e => p.stops.push(`pageerror: ${e.message}`));
  p.t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  log(`${name} navigated ${url}`);
  return p;
}

const NET = { b: 0, req: 0, tag: 'pre' }; const REQS = []; const mark = t => { NET.tag = t; REQS.push({ t: (Date.now() - T0) / 1000, mark: t }); };
let relay, H, J1, J2, J3, walking = false, srv;

try {
  relay = await startRelay(RELAY, { quiet: true });
  {
    const p = spawn('python3', [`${process.env.HOME}/mp/boot-measure/r2sim_pk.py`, `${ROOT}/build/public-cdn`, String(HP)], {
      cwd: ROOT, env: { ...process.env, ...(process.env.PACKS ? {} : { NOPACKS: '1' }) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.push(p);
    for (let i = 0; i < 80; i++) { try { const r = await fetch(`http://127.0.0.1:${HP}/`); if (r.ok) break; } catch {} await sleep(250); }
  }
  // 20 Mbit/s + 40 ms throttling proxy on JP_THR (matches out/bench_20261207/thr_join.mjs)
  const RATE = 20e6 / 8, LAT = 40, agent = new http.Agent({ keepAlive: true });
  let nextSlot = 0;
  srv = http.createServer((q, s2) => {
    if (q.method !== 'GET' && q.method !== 'HEAD') { s2.writeHead(204); s2.end(); return; }
    if (!process.env.PACKS && q.url.startsWith('/packs')) { s2.writeHead(404, { 'Content-Length': '0', 'Cross-Origin-Resource-Policy': 'same-origin' }); s2.end(); return; }
    const u = http.request({ host: '127.0.0.1', port: HP, path: q.url, method: q.method, headers: { ...q.headers }, agent }, r => {
      setTimeout(() => {
        s2.writeHead(r.statusCode, { ...r.headers });
        NET.req++;
        const qu = []; let busy = false, ended = false;
        const pump = () => {
          if (busy) return;
          const it = qu.shift();
          if (!it) { if (ended) s2.end(); return; }
          busy = true;
          setTimeout(() => { s2.write(it.c); busy = false; pump(); }, Math.max(0, it.at - Date.now()));
        };
        r.on('data', c => {
          const t = Date.now();
          nextSlot = Math.max(t, nextSlot) + c.length / RATE * 1000;
          NET.b += c.length;
          qu.push({ c, at: Math.ceil(nextSlot) });
          pump();
        });
        let rb = 0; const t0r = (Date.now() - T0) / 1000, tag = NET.tag;
        r.on('data', c => { rb += c.length; });
        r.on('end', () => { ended = true; pump(); REQS.push({ t: t0r, tag, url: q.url, range: q.headers.range || '', st: r.statusCode, b: rb, enc: r.headers['content-encoding'] || '' }); });
      }, LAT);
    });
    u.on('error', () => { s2.writeHead(502); s2.end(); });
    q.pipe(u);
  });
  await new Promise(r => srv.listen(JP_THR, '127.0.0.1', r));

  const ws = process.env.ONLINE ? 'wss://maxpayne.cc' : `ws://127.0.0.1:${RELAY}`;   // ONLINE: the live relay
  // Start public walking Host in part1_level1
  H = await openTab('host', HP, `coop=${ROOM}&coop_role=host&level=${LEVEL}&nomovies=1&coop_ws=${ws}`);
  const ctlH = await until(async () => { const s = await ffRead(H); return inCtl(s) && s.level === LEVEL && s; }, 180000);
  if (!ctlH) throw new Error('Host never reached control');
  // Make room public so Open Games lists it
  await H.page.evaluate(() => {
    const c = window.__mpCoop;
    if (c && !c.isPublic) { c.isPublic = true; }
    // Ensure public lobby broadcast via toggle or openRoom? Keep room: host is already in ROOM; toggle public via menu bridge if private
  });
  // Actually openRoom is public by default; ?coop= sets isPublic=false unless toggled. Let's open via MenuBridge toggle or leave as direct code + public via relay?
  // Toggle Public ON cleanly on Host so Open Games lists ROOM:
  await H.page.evaluate(() => {
    const m = window.RN_M;
    const mb = m?._rn_menu_bridge?.() >>> 0;
    if (!mb) return;
    const u = m.HEAPU32;
    const head = Atomics.load(u, (mb + 12) >>> 2);
    const slot = head & 7;
    u[(mb + 64 + slot * 4) >>> 2] = 8; // MCMD.TOGGLE
    u[(mb + 96 + slot * 4) >>> 2] = (20 << 8) | 1; // id=20 isPublic=true
    Atomics.store(u, (mb + 12) >>> 2, (head + 1) >>> 0);
  });
  await until(async () => {
    const r = await fetch(process.env.ONLINE ? 'https://maxpayne.cc/ws/lobbies' : `http://127.0.0.1:${RELAY}/ws/lobbies`).then(x => x.json()).catch(() => null);
    return r?.lobbies?.some(l => l.room === ROOM);
  }, 8000);
  await H.page.evaluate(() => window.MPFF.send(['player->c_setinvulnerable(true);'], 15000)).catch(() => {});
  const spawnPos = ctlH.pos;
  const keys = ['KeyW', 'KeyW', 'KeyD', 'KeyW', 'KeyA', 'KeyW', 'KeyS'];
  let k = 0;
  const walkStep = async () => {
    const kk = keys[k++ % keys.length];
    await H.page.keyboard.down(kk).catch(() => {}); await sleep(700); await H.page.keyboard.up(kk).catch(() => {}); await sleep(120);
  };
  for (let i = 0; i < 12; i++) {
    await walkStep();
    const s = await ffRead(H);
    if (dist(s?.pos, spawnPos) >= 8) break;
  }
  log(`Host ready & public (${ROOM}), walked ${dist((await ffRead(H))?.pos, spawnPos)} m`);
  walking = true;
  const walker = (async () => { while (walking) await walkStep(); })();

  // ---- FLOW 1: LAN In-Page JOIN (Menu -> real click in the native Open Games page -> control next to Host) ----
  log('=== FLOW 1: LAN In-Page JOIN ===');
  NET.b = 0; NET.req = 0;
  mark('j1open'); J1 = await openTab('lan_join', process.env.ONLINE ? JP_THR : HP, `nomovies=1&coop_ws=${ws}`);
  await until(async () => (await ffRead(J1))?.mode === 1, 90000);
  const menuS1 = +((Date.now() - J1.t0) / 1000).toFixed(2), menuMB1 = +(NET.b / 1048576).toFixed(2);
  await J1.page.evaluate(() => { window.__sentinel = 'ALIVE'; });
  await toPage(J1.page, 20); await toPage(J1.page, 21);      // Co-op, Open Games
  await until(() => J1.page.evaluate(r => window.__mpCoop.lobbies[0]?.room === r, ROOM), 15000);
  await sleep(1500);
  mark('j1click'); const tClick1 = Date.now(), navs1 = J1.navs, net1 = NET.b;
  await pick(J1.page, 110);
  const ctl1 = await until(async () => {
    const s = await ffRead(J1), c = await coopRead(J1);
    return inCtl(s) && s.level === LEVEL && c?.link === 'active' && s;
  }, 90000, 50);
  mark('j1ctl'); const dt1 = +((Date.now() - tClick1) / 1000).toFixed(2);
  const alive1 = await J1.page.evaluate(() => window.__sentinel).catch(() => null);
  const hs1 = await ffRead(H);
  results.flows.lan_inpage_join = {
    menuS: menuS1, menuMB: menuMB1, clickToControlS: dt1, joinMB: +((NET.b - net1) / 1048576).toFixed(2), totalMB: +(NET.b / 1048576).toFixed(2), noReload: alive1 === 'ALIVE',
    createWindow: J1.lines.filter(l => /CreateWindowExA/.test(l)).length,
    distM: dist(hs1?.pos, ctl1?.pos),
    snapLine: J1.lines.find(l => /in-place join: S_LoadGame/.test(l)) || '',
  };
  log('FLOW 1 RESULT: ' + JSON.stringify(results.flows.lan_inpage_join));

  // ---- FLOW 2: Rapid Leave + Immediate Rejoin (<300ms, cancels soloReload + 3s host micro-cache + warm cache) ----
  if (!process.env.SKIP2) {
  log('=== FLOW 2: Rapid Leave + Immediate Rejoin ===');
  await sleep(1000);
  const tRejoin = Date.now();
  await J1.page.evaluate(rm => {
    window.__mpCoop.leaveRoom();
    setTimeout(() => window.__mpCoop.joinRoom(rm), 250);
  }, ROOM);
  // Wait for disconnect then active resync
  await sleep(400);
  const ctl2 = await until(async () => {
    const s = await ffRead(J1), c = await coopRead(J1);
    return inCtl(s) && s.level === LEVEL && c?.link === 'active' && c?.conn && s;
  }, 60000, 50);
  const dt2 = +((Date.now() - tRejoin) / 1000).toFixed(2);
  const alive2 = await J1.page.evaluate(() => window.__sentinel).catch(() => null);
  const hs2 = await ffRead(H);
  results.flows.rapid_leave_rejoin = {
    leaveToControlS: dt2, noReload: alive2 === 'ALIVE',
    createWindow: J1.lines.filter(l => /CreateWindowExA/.test(l)).length,
    distM: dist(hs2?.pos, ctl2?.pos),
    snapLines: J1.lines.filter(l => /in-place join: S_LoadGame/.test(l)),
  };
  log('FLOW 2 RESULT: ' + JSON.stringify(results.flows.rapid_leave_rejoin));
  }
  writeFileSync(`${OUT}/j1.log`, J1.lines.join('\n'));
  await J1.ctx.close().catch(() => {});
  await sleep(1500);

  // ---- FLOW 3: 20 Mbit/s + 40ms Realistic Menu -> Lobby JOIN (speculative pre-warm while browsing Menu!) ----
  log(`=== FLOW 3: 20 Mbit/s + 40ms Menu (${MENU_DWELL_MS / 1000}s browse) -> [JOIN] ===`);
  NET.b = 0; NET.req = 0;
  mark('j2open'); J2 = await openTab('thr_spec', JP_THR, `nomovies=1&coop_ws=${ws}`);
  await until(async () => (await ffRead(J2))?.mode === 1, 120000);
  mark('j2menu'); const menuS3 = +((Date.now() - J2.t0) / 1000).toFixed(2), menuMB3 = +(NET.b / 1048576).toFixed(2);
  await J2.page.evaluate(() => { window.__sentinel = 'ALIVE3'; });
  await until(() => J2.page.locator(joinSel).isVisible().catch(() => false), 15000);
  log(`Flow 3 reached menu in ${menuS3}s; browsing lobby list for ${MENU_DWELL_MS / 1000}s (speculative pre-warm)...`);
  await sleep(MENU_DWELL_MS);
  mark('j2click'); const netBeforeJoin = { ...NET }, tClick3 = Date.now();
  await J2.page.click(joinSel);
  const ctl3 = await until(async () => {
    const s = await ffRead(J2), c = await coopRead(J2);
    return inCtl(s) && s.level === LEVEL && c?.link === 'active' && s;
  }, 180000, 50);
  mark('j2ctl'); const dt3 = +((Date.now() - tClick3) / 1000).toFixed(2);
  const alive3 = await J2.page.evaluate(() => window.__sentinel).catch(() => null);
  const hs3 = await ffRead(H);
  results.flows.thr20_menu_spec_join = {
    menuS: menuS3, menuMB: menuMB3, dwellS: MENU_DWELL_MS / 1000, clickToControlS: dt3,
    noReload: alive3 === 'ALIVE3',
    createWindow: J2.lines.filter(l => /CreateWindowExA/.test(l)).length,
    joinMB: +((NET.b - netBeforeJoin.b) / 1048576).toFixed(2),
    joinReqs: NET.req - netBeforeJoin.req,
    totalMB: +(NET.b / 1048576).toFixed(2),
    distM: dist(hs3?.pos, ctl3?.pos),
    prefetchLines: J2.lines.filter(l => /level prefetch|in-place join/.test(l)),
  };
  log('FLOW 3 RESULT: ' + JSON.stringify(results.flows.thr20_menu_spec_join));
  await J2.ctx.close().catch(() => {});
  await sleep(1500);

  // ---- FLOW 4: Cold Invite Link (?coop=CODE -> click JOIN gate -> control next to Host, LAN) ----
  log('=== FLOW 4: Cold Invite Link (?coop=CODE, LAN) ===');
  NET.b = 0; NET.req = 0;
  mark('j3open'); J3 = await openTab('lan_invite', process.env.ONLINE ? JP_THR : HP, `coop=${ROOM}&nomovies=1&coop_ws=${ws}`);
  await until(() => J3.page.locator('#bootjoin').isVisible().catch(() => false), 30000, 50);
  const gateS = +((Date.now() - J3.t0) / 1000).toFixed(2);
  await J3.page.click('#bootjoin').catch(() => {});
  const ctl4 = await until(async () => {
    const s = await ffRead(J3), c = await coopRead(J3);
    const bootHidden = await J3.page.evaluate(() => getComputedStyle(document.getElementById('boot')).display === 'none').catch(() => false);
    return inCtl(s) && s.level === LEVEL && bootHidden && c?.link === 'active' && s;
  }, 120000, 50);
  mark('j3ctl'); const dt4 = +((Date.now() - J3.t0) / 1000).toFixed(2);
  const hs4 = await ffRead(H);
  results.flows.lan_cold_invite = {
    gateShownS: gateS, navToControlS: dt4, totalMB: +(NET.b / 1048576).toFixed(2), reqs: NET.req,
    distM: dist(hs4?.pos, ctl4?.pos),
    bootLines: J3.lines.filter(l => /\[boot\] join:|invite:/.test(l)),
  };
  log('FLOW 4 RESULT: ' + JSON.stringify(results.flows.lan_cold_invite));
} catch (e) {
  log('ERROR: ' + e.message);
  results.error = e.message;
} finally {
  walking = false;
  results.stops = { host: H?.stops || [], lan_join: J1?.stops || [], thr_spec: J2?.stops || [], lan_invite: J3?.stops || [] };
  writeFileSync(`${OUT}/reqs.ndjson`, REQS.map(x => JSON.stringify(x)).join('\n')); writeFileSync(`${OUT}/j2.log`, (J2?.lines || []).join('\n')); writeFileSync(`${OUT}/j3.log`, (J3?.lines || []).join('\n')); writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  log('STOPS: ' + JSON.stringify(Object.fromEntries(Object.entries(results.stops).map(([k, v]) => [k, v.length]))));
  for (const p of [H, J1, J2, J3]) { try { await p?.ctx.close(); } catch {} }
  try { srv?.close(); } catch {}
  for (const p of procs) { try { p.kill(); } catch {} }
  try { relay?.close?.(); } catch {}
  await sleep(300);
  process.exit(results.error ? 1 : 0);
}
