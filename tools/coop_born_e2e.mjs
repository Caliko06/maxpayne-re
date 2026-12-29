// A kept world (web/born.js) and then a co-op room: solo visit keeps the world, the next visit wakes it, that player opens
// a room, a second browser joins. Usage: node tools/coop_born_e2e.mjs <dist> [--port 6260] [--relay 6261]
// Ports 6260-6279 only, localhost relay only. Prints one BORN_COOP_RESULT line.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from './webgate.mjs';
import { startRelay } from './coop_relay.mjs';

const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const DIST = resolve(argv[0]), PORT = +opt('port', 6260), RPORT = +opt('relay', 6261), ROOM = 'BORNROOM', OUT = 'build/coop_born';
if (PORT < 6260 || PORT > 6279 || RPORT < 6260 || RPORT > 6279) throw Error('ports 6260-6279 only');
mkdirSync(OUT, { recursive: true });
const srv = spawn(process.execPath, ['tools/startup_weight.mjs', DIST, '--serve', '--port', String(PORT)], { stdio: 'ignore' });
const relay = await startRelay(RPORT, { quiet: true });
for (let k = 0; k < 60; k++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch {} await sleep(250); }
const logs = { host: [], client: [] }, stops = { host: [], client: [] }, browsers = [];
async function open(name, query, tag) {
  const url = `http://127.0.0.1:${PORT}/?${query}`;
  const b = await launchGate(url, { profileTag: tag }); browsers.push(b);
  const page = b.pages()[0] || await b.newPage();
  page.on('console', m => { const s = m.text(); logs[name].push(s); if (gateStop.test(s)) stops[name].push(s); });
  page.on('pageerror', e => { const s = 'pageerror: ' + e.message; logs[name].push(s); stops[name].push(s); });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  return { name, b, page };
}
const state = p => p.page.evaluate(() => {
  const s = window.MPFF?.read?.() || {}, c = window.__mpCoop || {};
  return { mode: s.mode, level: s.level, flags: s.flags, ctl: s.control, hp: s.health, conn: c.connected, p2: !!c.p2Ptr, es: c.engineState,
    rxApplied: c.rxApplied, role: c.role, room: c.room, link: c.linkState, en: c.enemies, bornOn: !!window.MPBorn?.on,
    headLevel: window.MPBorn?.head?.level || '', saves: window.MPBorn?.saves || 0, gate: !document.getElementById('borngate')?.hidden, glass: window.MPBorn?.glassAt || 0 };
});
const active = s => s.mode === 3 && (s.flags & 3) === 3 && s.conn && s.p2 && s.es === 3 && s.rxApplied > 0;
const result = { port: PORT, relay: RPORT };
let host;
try {
  const profTag = `-coopfast-born-host`;
  rmSync(`build/chrome-gate-${PORT}${profTag}`, { recursive: true, force: true });
  // 1. solo visit keeps a world
  host = await open('host', 'nolauncher=1&profile=medium&level=part1_level1&born_every=2', profTag);
  let hs;
  for (const end = Date.now() + 100000; Date.now() < end; await sleep(300)) { hs = await state(host); if (hs.level === 'part1_level1' && active(hs) && hs.saves > 0) break; }
  result.kept = { active: active(hs), saves: hs.saves, level: hs.level };
  await host.b.close().catch(() => {}); await sleep(800);
  // 2. next visit wakes the kept world (no coop in the address)
  const t0 = Date.now();
  host = await open('host', `nolauncher=1&coop_ws=ws://127.0.0.1:${RPORT}`, profTag);
  let woke;
  for (const end = Date.now() + 30000; Date.now() < end; await sleep(100)) { woke = await state(host); if (woke.gate || woke.glass) break; }
  result.woken = { bornOn: woke.bornOn, headLevel: woke.headLevel, gate: woke.gate, glassMs: woke.glass, ms: Date.now() - t0 };
  await host.page.screenshot({ path: `${OUT}/host_wake.png` });
  // 3. continue, then open a room from that woken world
  await host.page.evaluate(() => document.querySelector('#borngate .go')?.click());
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(200)) { hs = await state(host); if (hs.mode === 3 && hs.level === 'part1_level1' && !hs.gate) break; }
  result.continued = { mode: hs.mode, level: hs.level, ctl: hs.ctl };
  await host.page.evaluate(r => window.__mpCoop.openRoom(r), ROOM);
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(200)) { hs = await state(host); if (hs.room === ROOM && hs.role === 'host') break; }
  result.room = { room: hs.room, role: hs.role };
  // 4. second browser joins that room
  const ctag = `-coopfast-born-client`; rmSync(`build/chrome-gate-${PORT}${ctag}`, { recursive: true, force: true });
  const q = new URLSearchParams({ nolauncher: '1', profile: 'medium', coop: ROOM, coop_ws: `ws://127.0.0.1:${RPORT}/ws/${ROOM}`, coop_role: 'client', level: 'part1_level1' });
  const client = await open('client', q.toString(), ctag);
  let cs; let both = false;
  for (const end = Date.now() + 70000; Date.now() < end; await sleep(300)) {
    [hs, cs] = await Promise.all([state(host), state(client)]);
    if (hs.level === 'part1_level1' && cs.level === 'part1_level1' && active(hs) && active(cs)) { both = true; break; }
  }
  result.joined = { both, host: hs, client: cs };
  await host.page.screenshot({ path: `${OUT}/host.png` }); await client.page.screenshot({ path: `${OUT}/client.png` });
} catch (e) {
  result.error = String(e.stack || e).slice(0, 700);
} finally {
  result.stops = stops;
  console.log('BORN_COOP_RESULT ' + JSON.stringify(result));
  writeFileSync(`${OUT}/host.log`, logs.host.join('\n') + '\n'); writeFileSync(`${OUT}/client.log`, logs.client.join('\n') + '\n');
  for (const b of browsers) await b.close().catch(() => {});
  srv.kill(); relay.close();
  process.exit(result.joined?.both && !stops.host.length && !stops.client.length ? 0 : 1);
}
