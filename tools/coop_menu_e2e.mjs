#!/usr/bin/env node
// Real-browser "All Players / Strangers" Co-op E2E suite (Desktop + Phone landscape 844x390 & 667x375).
// Discovery never uses ?coop= invite links: strangers find the public room in the game's own Co-op menu, and every step is a real
// click or tap on a native line (tools/native_menu.mjs). Covers hosting (public by default), Host Options, invite, code entry, Open Games,
// Ready, no page overlay but the caption, host Kick Partner (4003) + anti-rejoin ban (4005), voluntary Leave Game, rejoin via
// Quick Join, God Mode in co-op, and host End Co-op (4006 immediate split, < 8 s).
// Usage: node tools/coop_menu_e2e.mjs [--game ~/Games/maxpayne-cc] [--port 5197] [--relay-port 5198]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { startRelay } from './coop_relay.mjs';
import { gateStop } from './webgate.mjs';
import { readMenu, menuPoint, pick, toPage } from './native_menu.mjs';

const require = createRequire(import.meta.url);
const pw = (() => {
  for (const p of ['playwright-core', `${process.env.HOME}/.npm-global/lib/node_modules/playwright-core`, '/opt/homebrew/lib/node_modules/playwright-core']) {
    try { return require(p); } catch {}
  }
  throw new Error('playwright-core not found');
})();

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const GAME = resolve(arg('game', `${process.env.HOME}/Games/maxpayne-cc`).replace(/^~(?=\/|$)/, process.env.HOME || ''));
const PORT = Number(arg('port', '5197'));
const RPORT = Number(arg('relay-port', '5198'));
const CHROME = process.env.RN_CHROME || `${process.env.HOME}/.local/bin/chrome-bot`;
const SHOTS = resolve('build/e2e_native_menu');
mkdirSync(SHOTS, { recursive: true });

const procs = [];
const browsers = [];
const tmp = mkdtempSync(`${tmpdir()}/mp-menu-e2e-`);
let relay = null;
let code = 1;

async function waitHttp(url, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return; } catch {}
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${url}`);
}

async function openBrowser(name, url, { phone = false } = {}) {
  const prof = `${tmp}/${name}`;
  const b = await pw.chromium.launchPersistentContext(prof, {
    executablePath: existsSync(CHROME) ? CHROME : undefined,
    headless: true,
    viewport: phone ? { width: 844, height: 390 } : { width: 1280, height: 720 },
    deviceScaleFactor: phone ? 2 : 1,
    hasTouch: phone,
    isMobile: phone,
    args: ['--mute-audio', '--disable-gpu-sandbox', '--use-gl=angle', '--use-angle=metal', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
  });
  browsers.push(b);
  const page = b.pages()[0] || await b.newPage();
  const logs = [], stops = [];
  const onLine = s => {
    logs.push(s);
    if (typeof gateStop === 'function' ? gateStop(s) : gateStop.test(s)) stops.push(s);
  };
  page.on('console', m => onLine(m.text()));
  page.on('pageerror', e => onLine(`PAGEERROR: ${e.message}`));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  return { name, b, page, logs, stops, phone };
}

async function waitUntil(fn, label, ms = 60000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await sleep(200);
  }
  throw new Error(`timeout (${ms}ms): ${label}${last ? ` (${last.message})` : ''}`);
}

async function gs(p) {
  return p.page.evaluate(() => {
    const m = window.RN_M;
    if (!m?._rn_gamestate_addr) return null;
    const g = m._rn_gamestate_addr() >>> 2;
    const u = m.HEAPU32;
    let lv = '';
    for (let i = 0; i < 32 && m.HEAPU8[(g + 32) * 4 + i]; i++) lv += String.fromCharCode(m.HEAPU8[(g + 32) * 4 + i]);
    return { frame: u[g], mode: u[g + 3], flags: u[g + 4], pending: u[g + 5], level: lv };
  });
}

async function coop(p) {
  return p.page.evaluate(() => {
    const c = window.__mpCoop;
    if (!c) return null;
    const cap = document.getElementById('coop-cap');
    const hp = document.getElementById('coop-hp');
    return {
      room: c.room, role: c.role, linkState: c.linkState, connected: c.connected,
      engineState: c.engineState, menuBridge: c.menuBridge, box: c.box,
      isPublic: c.isPublic, afkKick: c.afkKick, shareCheats: c.shareCheats,
      cheatsMask: c.cheatsMask, effectiveCheats: c.effectiveCheats,
      localReady: c.localReady, peerReady: c.peerReady,
      level: c.level, peerLevel: c.peerLevel, localHp: c.localHp, peerHp: c.peerHp,
      localFlags: c.localFlags, peerFlags: c.peerFlags,
      lobbies: c.lobbies, kickedReason: c.kickedReason, err: c.err,
      hasLegacyIn: !!document.getElementById('coop-in'),
      hasLegacyPill: !!document.getElementById('coop'),
      capShown: !!cap?.hasAttribute('data-show'),
      capText: cap?.querySelector('.cc-txt')?.textContent || '',
      hpShown: !!hp?.hasAttribute('data-show'),
    };
  });
}

async function menuBridgeRead(p) {
  return p.page.evaluate(() => {
    const m = window.RN_M;
    if (!m?._rn_menu_bridge) return null;
    const ptr = m._rn_menu_bridge() >>> 0;
    const u = m.HEAPU32;
    const rstr = (off, n) => {
      let s = '';
      for (let i = 0; i < n && m.HEAPU8[ptr + off + i]; i++) s += String.fromCharCode(m.HEAPU8[ptr + off + i]);
      return s;
    };
    return {
      magic: u[ptr >>> 2], ver: u[(ptr + 4) >>> 2], uiGen: u[(ptr + 8) >>> 2],
      role: u[(ptr + 24) >>> 2], peerConn: u[(ptr + 28) >>> 2], peerReady: u[(ptr + 32) >>> 2],
      localReady: u[(ptr + 36) >>> 2], isPublic: u[(ptr + 40) >>> 2], afkKick: u[(ptr + 44) >>> 2],
      shareCheats: u[(ptr + 48) >>> 2], cheatsMask: u[(ptr + 52) >>> 2], effectiveCheats: u[(ptr + 56) >>> 2],
      lobbyCount: u[(ptr + 60) >>> 2],
      lobby0En: u[(ptr + 128) >>> 2],
      statusText: rstr(152, 64), actionText: rstr(216, 32),
      lobby0: rstr(248, 64),
      statusTip: rstr(632, 96), actionTip: rstr(728, 96), chapterTip: rstr(824, 96),
      lobby0Tip: rstr(920, 96),
    };
  });
}

async function pressKey(p, key, holdMs = 80) {
  await p.page.keyboard.down(key);
  await sleep(holdMs);
  await p.page.keyboard.up(key);
  await sleep(140);
}

const CO_OP = 20, OPEN_GAMES = 21, HOST_OPTIONS = 26, CHAPTERS = 23;   // tools/ras.py menu_patch_pages
const taps = p => ({ tap: p.phone });
const openCoop = p => toPage(p.page, CO_OP, taps(p));
const line = async (p, id) => (await readMenu(p.page))?.lines.find(l => l.id === id && l.kind !== 'page');
const lineIs = (p, id, text, ms = 5000) => waitUntil(async () => (await line(p, id))?.text === text, `${p.name}: line ${id} reads "${text}"`, ms);
async function up(p) { await pressKey(p, 'Escape', 100); await sleep(300); }
async function pause(p) { await up(p); await waitUntil(async () => (await gs(p))?.mode === 1 && await readMenu(p.page), `${p.name} did not pause into the menu`, 8000); }
async function resume(p) {
  for (let i = 0; i < 4 && (await gs(p))?.mode !== 3; i++) { await up(p); await sleep(700); }
  await waitUntil(async () => (await gs(p))?.mode === 3, `${p.name} did not resume play`, 5000);
}
// The room's line in Open Games (110..115), on the page that lists it.
const listed = (p, words) => waitUntil(async () => (await readMenu(p.page))?.lines.find(l => l.id >= 110 && l.id < 116 && l.on && words.every(w => l.text.includes(w))), `${p.name}: Open Games lists ${words}`, 15000);

// Bounding-box overlap between every visible-size element of selector A and of selector B.
// Returns counts too so an empty side fails loudly instead of passing vacuously.
async function overlap(p, selA, selB) {
  return p.page.evaluate(([a, b]) => {
    const boxes = sel => [...document.querySelectorAll(sel)]
      .map(el => ({ el, r: el.getBoundingClientRect() }))
      .filter(x => x.r.width > 0 && x.r.height > 0);
    const A = boxes(a), B = boxes(b), hits = [];
    for (const x of A) for (const y of B) {
      if (x.r.left < y.r.right && x.r.right > y.r.left && x.r.top < y.r.bottom && x.r.bottom > y.r.top) {
        hits.push(`${x.el.id || x.el.className}:${y.el.className || y.el.getAttribute('aria-label') || y.el.tagName}`);
      }
    }
    return { nA: A.length, nB: B.length, hits: hits.join(',') };
  }, [selA, selB]);
}

async function lobbies() {
  const r = await fetch(`http://127.0.0.1:${PORT}/ws/lobbies`, { cache: 'no-store' });
  return (await r.json()).lobbies || [];
}

// Count gm_init( lines sent through MPFF.send: a co-op split must reload only the dropped peer's chapter.
async function spyGmInit(p) {
  await p.page.evaluate(() => {
    window.__gmInitLog = [];
    if (window.__gmSpy) return;
    window.__gmSpy = true;
    const orig = window.MPFF.send;
    window.MPFF.send = (...args) => {
      if (Array.isArray(args[0]) && args[0].some(l => String(l).includes('gm_init('))) {
        window.__gmInitLog.push(args[0].map(String).join(' | '));
      }
      return orig(...args);
    };
  });
}
const gmLog = p => p.page.evaluate(() => window.__gmInitLog || []);

// The AFK kick (coop_afk_ms) is not under test here: keep joined clients marked active.
async function keepActive(p) {
  await p.page.evaluate(() => {
    clearInterval(window.__keepActive);
    window.__keepActive = setInterval(() => window.__mpCoop?.notifyActive?.(), 2500);
  });
}

async function liveSolo(p, lv) {
  const g = await gs(p), c = await coop(p);
  const idle = await p.page.evaluate(() => {
    const m = window.RN_M;
    if (!m?._rn_jump_box) return false;
    const b = m._rn_jump_box() >>> 2;
    return m.HEAPU32[b] === m.HEAPU32[b + 1];
  });
  return idle && g?.mode === 3 && ((g.flags >> 8) & 15) === 1 && (g.flags & 2) && (c?.level === lv || g.level === lv) && c?.room === '' ? { g, c } : null;
}

async function assertNoBloat(p, tag) {
  const g = await gs(p);
  assert.equal(g?.mode, 3, `${p.name} ${tag}: not in live gameplay (mode=${g?.mode})`);
  assert.equal(await p.page.evaluate(() => !!document.querySelector('#coop-lobby[data-show],#coop-pill')), false, `${p.name} ${tag}: a menu overlay is over live play`);
}

async function syncedPair(H, P, lv, label, ms = 90000) {
  await waitUntil(async () => {
    const a = await coop(H), b = await coop(P);
    return a?.connected && b?.connected && a.engineState === 3 && b.engineState === 3 && a.level === lv && b.level === lv;
  }, label, ms);
}

try {
  if (PORT !== 5181) rmSync(resolve(dirname(GAME), `save-${PORT}`), { recursive: true, force: true });
  relay = await startRelay(RPORT, { quiet: true });
  const srv = spawn('python3', ['tools/serve.py', GAME, String(PORT)], {
    env: { ...process.env, RN_COOP_RELAY_PORT: String(RPORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', d => process.stderr.write(`[serve] ${d}`));
  procs.push(srv);
  await waitHttp(`http://127.0.0.1:${PORT}/index.html`);

  const base = `http://127.0.0.1:${PORT}/`;
  const wsParam = `coop_ws=ws://127.0.0.1:${RPORT}`;
  const LV = 'part1_level1';

  // ---- 1. Public-by-default Host + Stranger Main Menu discovery (no ?coop=) + zero gameplay bloat ----
  console.log('[1/5] Host public by default, stranger discovers it on the Main Menu, zero gameplay bloat...');
  const A = await openBrowser('host', `${base}?${wsParam}&coop_afk_ms=60000`);
  await waitUntil(async () => (await gs(A))?.mode === 1 && (await coop(A))?.menuBridge, 'Host reached main menu with MenuBridge', 60000);
  await sleep(1200);
  assert(A.logs.some(l => l.includes('files: virtual data/menu/menu.txt ready')), 'virtual data/menu/menu.txt did not load');
  const stA0 = await coop(A);
  assert.equal(stA0.room, '', 'Solo boot unexpectedly joined a room');
  assert.equal(stA0.isPublic, true, 'Public Game must be ON by default');
  assert.equal(stA0.hasLegacyIn, false, 'legacy #coop-in overlay still exists');
  assert.equal(stA0.hasLegacyPill, false, 'legacy #coop top-right pill still exists');
  assert.equal(await A.page.evaluate(() => !!document.getElementById('menupad')), false, '#menupad must not render on desktop');
  await A.page.evaluate(() => { window.__noReloadSentinel = 'ALIVE'; });
  const root = await readMenu(A.page);
  assert.equal(root.lines.find(l => l.kind === 'page' && l.id === CO_OP)?.text, 'Co-op');
  await A.page.screenshot({ path: `${SHOTS}/00_desktop_root.png` });
  await openCoop(A);
  await A.page.screenshot({ path: `${SHOTS}/00_desktop_coop.png` });
  // Host Game -> the same line ends it, back to Solo with no reload.
  await lineIs(A, 101, 'Host Game');
  await pick(A.page, 101);
  await waitUntil(async () => { const c = await coop(A); return c?.room?.length === 6 && c.role === 'host'; }, 'Host Game did not open a room', 10000);
  await lineIs(A, 101, 'End Co-op');
  await pick(A.page, 101);
  await waitUntil(async () => (await coop(A))?.room === '', 'End Co-op did not return to Solo', 8000);
  await lineIs(A, 100, 'Quick Join');
  await pressKey(A, 'F1');
  await sleep(600);
  await A.page.screenshot({ path: `${SHOTS}/00_native_cheats_menu.png` });
  await up(A);
  await openCoop(A);
  // 0 open games: Quick Join opens this player's own public game.
  await pick(A.page, 100);
  await waitUntil(async () => { const c = await coop(A); return c?.room?.length === 6 && c.role === 'host'; }, 'Quick Join opened no room', 10000);
  assert.equal(await A.page.evaluate(() => window.__noReloadSentinel), 'ALIVE', 'Opening a room reloaded the page');
  const stA1 = await coop(A);
  assert.equal(stA1.isPublic, true, 'Hosted room is not public');
  await lineIs(A, 100, `Invite ${stA1.room}`);
  // Invite: copied at once, or one tap on the caption's Copy Link where the browser asks for a gesture.
  await pick(A.page, 100);
  await waitUntil(async () => { const c = await coop(A); return c.capShown && (c.capText.includes('INVITE COPIED') || c.capText === `GAME ${stA1.room}`); }, 'Invite showed no caption', 5000);
  await A.page.evaluate(() => document.querySelector('#coop-cap .cc-x')?.click());
  // Host Options: Public Game off hides the room, on lists it again.
  await toPage(A.page, HOST_OPTIONS);
  await pick(A.page, 20);
  await waitUntil(async () => !(await coop(A)).isPublic && (await lobbies()).length === 0, 'Public Game off left the room listed', 6000);
  await A.page.screenshot({ path: `${SHOTS}/00_host_options.png` });
  await pick(A.page, 20);
  await waitUntil(async () => (await coop(A)).isPublic, 'Public Game did not turn on again', 5000);
  await up(A);
  const lob1 = await waitUntil(async () => { const l = await lobbies(); return l.length === 1 ? l : null; }, '/ws/lobbies lists 1 public room', 5000);
  const hostRoom = lob1[0].room;
  assert.equal(hostRoom, stA1.room, `/ws/lobbies room ${hostRoom} != host room ${stA1.room}`);
  await up(A);
  await pick(A.page, { page: CHAPTERS });
  await A.page.screenshot({ path: `${SHOTS}/00b_desktop_chapters.png` });
  await pick(A.page, { text: 'Part I' });
  await pick(A.page, 202);                  // 200 + index in tools/ras.py CHAPTER_LIST: part1_level1
  await waitUntil(async () => {
    const g = await gs(A), c = await coop(A);
    const idle = await A.page.evaluate(() => { const m = window.RN_M; if (!m?._rn_jump_box) return false; const b = m._rn_jump_box() >>> 2; return m.HEAPU32[b] === m.HEAPU32[b + 1]; });
    return idle && g?.mode === 3 && ((g.flags >> 8) & 15) === 1 && (g.flags & 2) && c?.level === LV;
  }, `Host reached live ${LV} via Root Chapters`, 90000);
  await sleep(1000);
  await assertNoBloat(A, 'hosting alone');
  await A.page.screenshot({ path: `${SHOTS}/01_host_play_clean.png` });
  console.log(`  PASS Host Game, End Co-op, Quick Join (${hostRoom}), Invite, Host Options, Root Chapters to ${LV}: all native lines, no overlay`);

  const B = await openBrowser('stranger_b', `${base}?${wsParam}`);
  await waitUntil(async () => (await gs(B))?.mode === 1 && (await coop(B))?.menuBridge, 'Stranger B reached main menu', 60000);
  await B.page.evaluate(() => { window.__noReloadSentinel = 'ALIVE_B'; });
  await waitUntil(async () => { const mb = await menuBridgeRead(B); return mb?.lobbyCount === 1; }, 'Stranger B MenuBridge lobbyCount 1', 15000);
  await sleep(500);
  assert.equal((await readMenu(B.page)).lines.find(l => l.kind === 'page' && l.id === CO_OP)?.text, 'Co-op', 'the entry must keep its word when games are open');
  await B.page.screenshot({ path: `${SHOTS}/02_stranger_root.png` });

  // Join by Code: the caption's text field, typed for real.
  await openCoop(B);
  await pick(B.page, 102);
  await B.page.waitForSelector('#coop-cap[data-interactive] input', { timeout: 5000 });
  await sleep(200);
  await B.page.keyboard.type('zzzzzz', { delay: 40 });
  await B.page.screenshot({ path: `${SHOTS}/02b_code_entry.png` });
  await B.page.keyboard.press('Enter');
  await waitUntil(async () => { const c = await coop(B); return c?.err === 'no host' && c.role === '' && c.room === ''; }, 'Typo room ZZZZZZ did not unlock B back to Solo', 8000);
  console.log('  PASS Join by Code: typo room ZZZZZZ -> no host -> B unlocked in Solo');

  await toPage(B.page, OPEN_GAMES);
  const row = await listed(B, ['Part I', 'Playing']);
  await B.page.screenshot({ path: `${SHOTS}/02c_open_games.png` });
  await pick(B.page, row.id);
  await syncedPair(A, B, LV, `Host A + stranger B synced into ${LV}`);
  assert.equal(await B.page.evaluate(() => window.__noReloadSentinel), 'ALIVE_B', 'Joining from Open Games reloaded B');
  await keepActive(B);
  await waitUntil(async () => (await gs(A))?.mode === 3 && (await gs(B))?.mode === 3, 'A and B in live gameplay', 30000);
  await sleep(1000);
  await assertNoBloat(A, 'co-op play');
  await assertNoBloat(B, 'co-op play');
  await waitUntil(async () => (await lobbies()).length === 0, 'Full 2/2 room did not leave /ws/lobbies', 5000);
  await B.page.screenshot({ path: `${SHOTS}/03_play_desktop_clean.png` });
  console.log('  PASS B joined from Open Games without reload, both in COOP_ACTIVE, zero overlays, lobby list empty');

  // ---- 2. Host Kick Partner -> clean 2-game split + room reopens + anti-rejoin ban (4005) ----
  console.log('[2/5] Host Kick Partner from the pause menu -> split, room reopens, kicked client banned...');
  await spyGmInit(A);
  await spyGmInit(B);
  await pause(A);
  await openCoop(A);
  await lineIs(A, 102, 'Kick Partner');
  await A.page.screenshot({ path: `${SHOTS}/04_host_pause_kick.png` });
  await pick(A.page, 102);
  await waitUntil(async () => { const c = await coop(B); return c?.kickedReason === 'host' && c.room === '' && c.role === ''; }, 'B was not kicked to Solo (kickedReason host)', 10000);
  await resume(A);
  await waitUntil(async () => { const c = await coop(A); return !c.connected && c.role === 'host'; }, 'Host did not observe the kick', 5000);
  await waitUntil(async () => (await lobbies()).some(l => l.room === hostRoom), 'Host room did not reappear 1/2 in /ws/lobbies after kick', 3000);
  await waitUntil(async () => (await gmLog(B)).some(l => l.includes(`gm_init(${LV})`)), `B did not reload Solo gm_init(${LV})`, 10000);
  await waitUntil(() => liveSolo(B, LV), `B did not reach live Solo ${LV}`, 90000);
  const aKick = await coop(A);
  assert.equal((await gmLog(A)).length, 0, `Host reloaded after kick: ${JSON.stringify(await gmLog(A))}`);
  assert.equal(aKick.level, LV, `Host left ${LV} after kick`);
  await assertNoBloat(A, 'after kick');
  console.log('  PASS kick: host stays in play (0 reloads), room reopens 1/2, B reloads Solo chapter and plays');

  await B.page.evaluate(rm => window.__mpCoop.joinRoom(rm), hostRoom);
  let blocked = false;
  await waitUntil(async () => {
    const c = await coop(B);
    if (c?.capText?.includes('BLOCKED')) blocked = true;
    return c?.err === 'banned' && c.room === '' && c.role === '';
  }, 'Kicked B rejoin was not refused with banned (4005)', 8000);
  if (!blocked) blocked = (await coop(B)).capText.includes('BLOCKED');
  assert(blocked, `B caption missing BLOCKED: ${(await coop(B)).capText}`);
  assert.equal((await coop(A)).connected, false, 'Banned rejoin disturbed the host');
  assert((await lobbies()).some(l => l.room === hostRoom), 'Host room vanished from /ws/lobbies after banned rejoin');
  console.log('  PASS anti-rejoin: B refused with 4005 banned + BLOCKED caption, host undisturbed');

  // ---- 3. Phone stranger (844x390 + 667x375) discovers reopened room on the Main Menu and joins ----
  console.log('[3/5] Phone stranger C discovers the reopened room on the Main Menu and taps it in Open Games...');
  const C = await openBrowser('phone_c', `${base}?${wsParam}&device=phone&compact=1`, { phone: true });
  await waitUntil(async () => (await gs(C))?.mode === 1 && (await coop(C))?.menuBridge, 'Phone C reached main menu', 90000);
  await C.page.evaluate(() => { window.__noReloadSentinel = 'ALIVE_C'; });
  await waitUntil(async () => (await menuBridgeRead(C))?.lobbyCount === 1, 'Phone C lobbyCount 1', 15000);
  const menuOverlap = async tag => {
    const m = await readMenu(C.page), keys = await C.page.evaluate(() => [...document.querySelectorAll('#menupad .mp-zone, #menupad button')].map(e => e.getBoundingClientRect()).filter(r => r.width).map(r => [r.left, r.top, r.right, r.bottom]));
    assert(keys.length > 0, `${tag}: #menupad has no zones/buttons (overlap check would be vacuous)`);
    for (const l of m.lines) {
      const q = await menuPoint(C.page, l.x, l.y), k = keys.find(k => q.x + 60 * q.s > k[0] && q.x - 60 * q.s < k[2] && q.y > k[1] && q.y < k[3]);
      assert(!k, `${tag}: "${l.text}" lies under #menupad`);
    }
    const clearance = await C.page.evaluate(() => {
      const h = window.innerHeight;
      const bots = [...document.querySelectorAll('#menupad button')].map(el => el.getBoundingClientRect().bottom);
      return { h, maxBot: bots.length ? Math.max(...bots) : 0 };
    });
    assert(clearance.maxBot <= clearance.h - 20, `${tag}: #menupad encroaches on bottom tooltip zone (${clearance.maxBot} > ${clearance.h - 20})`);
  };
  await sleep(500);
  await menuOverlap('844x390 menu');
  await C.page.screenshot({ path: `${SHOTS}/05_phone_main_menu_lobby.png` });
  await C.page.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  const rotVis = await C.page.evaluate(() => {
    const el = document.getElementById('rotate');
    return !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 100;
  });
  assert(rotVis, '390x844 portrait did not display #rotate overlay');
  await C.page.screenshot({ path: `${SHOTS}/05b_phone_portrait_rotate.png` });
  await C.page.setViewportSize({ width: 667, height: 375 });
  await sleep(400);
  await menuOverlap('667x375 menu');
  await C.page.screenshot({ path: `${SHOTS}/06_phone_se_main_menu_lobby.png` });
  await C.page.setViewportSize({ width: 844, height: 390 });
  await sleep(400);
  await openCoop(C);
  await sleep(400);
  await menuOverlap('844x390 Co-op page');
  await C.page.screenshot({ path: `${SHOTS}/06b_phone_coop.png` });
  await toPage(C.page, OPEN_GAMES, taps(C));
  await pick(C.page, (await listed(C, ['Part I', 'Playing'])).id, taps(C));
  await syncedPair(A, C, LV, `Host A + phone C synced into ${LV}`);
  assert.equal(await C.page.evaluate(() => window.__noReloadSentinel), 'ALIVE_C', 'Joining from Open Games reloaded phone C');
  await keepActive(C);
  await waitUntil(async () => (await gs(C))?.mode === 3, 'Phone C in live gameplay', 30000);
  await sleep(1000);
  const playOverlap = async tag => {
    await assertNoBloat(C, tag);
    const o = await overlap(C, '#coop-hp, #coop-cap', '#touch .b, #touch .bar');
    assert(o.nB > 0, `${tag}: no #touch controls (overlap check would be vacuous)`);
    assert.equal(o.hits, '', `${tag}: co-op HUD overlaps touch controls: ${o.hits}`);
  };
  await playOverlap('844x390 play');
  await C.page.screenshot({ path: `${SHOTS}/07_phone_play_clean.png` });
  await C.page.setViewportSize({ width: 667, height: 375 });
  await sleep(600);
  await playOverlap('667x375 play');
  await C.page.screenshot({ path: `${SHOTS}/08_phone_se_play_clean.png` });
  await C.page.setViewportSize({ width: 844, height: 390 });
  console.log('  PASS phone C joined from Open Games, no line under #menupad, no HUD/touch overlap at 844x390 + 667x375');

  // ---- 4. Partner voluntary Leave Game -> clean split + room reopens ----
  console.log('[4/5] Phone C leaves voluntarily -> split, room reopens...');
  await spyGmInit(A);
  await spyGmInit(C);
  await pause(C);
  await openCoop(C);
  await pick(C.page, 21, taps(C));
  await waitUntil(async () => (await coop(C)).localReady && (await coop(A)).peerReady, 'the native Ready toggle did not reach the host', 5000);
  await lineIs(C, 101, 'Leave Game');
  await C.page.screenshot({ path: `${SHOTS}/09_phone_client_menu.png` });
  await pick(C.page, 101, taps(C));
  await waitUntil(async () => { const c = await coop(C); return c?.room === '' && c.role === ''; }, 'Phone C did not drop to Solo on leave', 5000);
  await waitUntil(async () => !(await coop(A))?.connected, 'Host did not observe C leaving', 5000);
  await waitUntil(async () => (await lobbies()).some(l => l.room === hostRoom), 'Host room did not reappear after leave', 3000);
  await waitUntil(async () => (await gmLog(C)).some(l => l.includes(`gm_init(${LV})`)), `C did not reload Solo gm_init(${LV})`, 10000);
  await waitUntil(() => liveSolo(C, LV), `C did not reach live Solo ${LV}`, 90000);
  assert.equal((await gmLog(A)).length, 0, `Host reloaded after partner leave: ${JSON.stringify(await gmLog(A))}`);
  const aLeave = await coop(A);
  assert.equal(aLeave.role, 'host');
  assert.equal(aLeave.level, LV);
  console.log('  PASS leave: host stays (0 reloads), room reopens 1/2, C reloads Solo chapter and plays');

  // ---- 5. Rejoin after voluntary leave + God Mode + host End Co-op (4006 immediate split) ----
  console.log('[5/5] C rejoins via Quick Join, God Mode in co-op, host End Co-op -> 4006 split...');
  await C.page.evaluate(async () => { await window.__mpCoop.refreshLobbies(false); return window.__mpCoop.quickJoin(); });
  await syncedPair(A, C, LV, `Phone C rejoined host ${hostRoom} via Quick Join`);
  assert.equal((await coop(C)).room, hostRoom, 'Quick Join picked the wrong room');
  await keepActive(C);
  await A.page.evaluate(() => window.__mpCoop.setCheat(0, true));
  await waitUntil(async () => ((await coop(A))?.effectiveCheats & 1) === 1, 'the Cheats toggle did not toggle God Mode ON in co-op', 5000);
  await A.page.evaluate(() => window.__mpCoop.setCheat(0, false));
  await waitUntil(async () => ((await coop(A))?.effectiveCheats & 1) === 0, 'the Cheats toggle did not toggle God Mode OFF in co-op', 5000);
  assert.equal((await coop(A)).localFlags & 16, 0, 'Host entered Downed while toggling God Mode');
  console.log('  PASS rejoin after voluntary leave (not banned) + God Mode ON -> OFF in co-op');

  await spyGmInit(A);
  await spyGmInit(C);
  await pause(A);
  await openCoop(A);
  await lineIs(A, 101, 'End Co-op');
  const tEnd = Date.now();
  await pick(A.page, 101);
  await waitUntil(async () => { const c = await coop(C); return c?.room === '' && c.err === 'host_ended'; }, 'Phone C did not split on host End Co-op (4006)', 8000);
  const splitMs = Date.now() - tEnd;
  assert(splitMs < 8000, `host_ended split took ${splitMs} ms`);
  await waitUntil(async () => (await lobbies()).length === 0, '/ws/lobbies not empty after End Co-op', 3000);
  assert.equal((await coop(A)).room, '', 'Host still in a room after End Co-op');
  await resume(A);
  await waitUntil(async () => (await gmLog(C)).some(l => l.includes(`gm_init(${LV})`)), `C did not reload Solo gm_init(${LV}) after 4006`, 10000);
  await waitUntil(() => liveSolo(C, LV), `C did not reach live Solo ${LV} after 4006`, 90000);
  assert.equal((await gmLog(A)).length, 0, `Host reloaded on its own End Co-op: ${JSON.stringify(await gmLog(A))}`);
  await waitUntil(() => liveSolo(A, LV), `Host not in live Solo ${LV} after End Co-op`, 5000);
  console.log(`  PASS End Co-op: C split in ${splitMs} ms (host_ended), host stays in ${LV} with 0 reloads, lobby list empty`);

  for (const p of [A, B, C]) assert.equal(p.stops.length, 0, `${p.name} gate stops: ${p.stops.join(' | ')}`);
  console.log(`PASS ALL 5 STRANGER CO-OP E2E SCENARIOS (desktop + phone)! Screenshots in ${SHOTS}`);
  code = 0;
} catch (e) {
  console.error('FAIL coop_menu_e2e:', e.stack || e);
} finally {
  for (const b of browsers) await b.close().catch(() => {});
  for (const p of procs) p.kill('SIGKILL');
  if (relay) await new Promise(r => relay.close(r));
  rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
