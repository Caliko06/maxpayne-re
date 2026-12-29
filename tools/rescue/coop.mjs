// The GPU of one of two online partners dies: is it back in the same room, beside the partner, with no input, while the partner plays on?
// node tools/rescue/coop.mjs <package> <who: host|client> <when: play|load> [first port, 3 used] [query]; exit 1 if not. A loss that is
// rebuilt in place (KILL=1: Chrome's GPU process really dies) proves nothing here and fails: play needs the HD edition (profile=full, the default), load WebGL 2 (gl=webgl2, the default).
import { spawn } from 'node:child_process'; import { mkdirSync, rmSync } from 'node:fs'; import { loadavg } from 'node:os'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from '../webgate.mjs'; import { startRelay } from '../coop_relay.mjs';
const [, , dist, who = 'host', when = 'play', port = '5800', Q = when === 'load' ? '&gl=webgl2' : '&profile=full'] = process.argv;
const P = +port, R = P + 1, ROOM = 'RESCUE', L1 = 'part1_level1', L2 = 'part1_level2', tag = `${who}_${when}${process.env.KILL ? '_kill' : ''}`, bad = [];
if (P < 5800 || P > 5847) throw Error('ports 5800-5849 only');
mkdirSync('build/early', { recursive: true });
const srv = spawn('node', ['tools/startup_weight.mjs', dist, '--serve', '--port', P], { stdio: 'inherit' }), relay = await startRelay(R, { quiet: true }); await sleep(1500);
const dirs = [], browsers = [], dist3 = (a, b) => a && b ? Math.hypot(...a.map((x, i) => x - b[i])) : NaN, T0 = Date.now(), secs = () => ((Date.now() - T0) / 1000).toFixed(1);
async function open(name) {
  const url = `http://localhost:${P}/?nolauncher&gpulose=1&nomovies=1&coop=${ROOM}&coop_ws=ws://127.0.0.1:${R}/ws/${ROOM}${name === 'host' ? '&coop_role=host' : ''}${Q}`, t = `-coopres-${tag}-${name}`;
  dirs.push(`build/chrome-gate-${P}${t}`); rmSync(dirs.at(-1), { recursive: true, force: true });
  const b = await launchGate(url, { profileTag: t }), p = b.pages()[0], o = { name, p, loads: 0, stop: '', inPlace: false }; browsers.push(b);
  p.on('console', m => { const s = m.text(); if (/^STOP|resume|RN_JUMP: '|coop|join|invite|device|profile \w+:/.test(s)) console.log(`${secs()} [${name}] ${s.slice(0, 200)}`); if (/^STOP/.test(s)) o.stop ||= s; if (/device rebuilt/.test(s)) o.inPlace = true; if (/resume: (the menu|a comic|a scene|nothing to save|\w+ at )/.test(s)) o.told ||= Date.now(); });
  p.on('load', () => o.loads++);
  await p.addInitScript(([host, room, lv, menu]) => { if (sessionStorage.mpOnce) return; sessionStorage.mpOnce = 1;       // the first page only: the way back is the page's own
    if (menu) sessionStorage.setItem('mp.pick', JSON.stringify({ env: {} }));      // load: the pair meets in the menu, no level to sit through first
    else if (host) sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: `maxpayne_gamemode->gm_init(${lv});|x_modeswitch->s_modeswitch(game);|!@skipcomic` } }));
    else sessionStorage.setItem('mp.autojoin', room); }, [name === 'host', ROOM, L1, when === 'load']);
  await p.goto(url, { waitUntil: 'commit' }); return o;
}
const st = o => o.p.evaluate(() => { const s = window.MPFF?.read?.() || {}, c = window.__mpCoop || {}; return { mode: s.mode, fade: s.flags >> 8 & 15, ctl: s.control, hp: s.health, down: !!(c.localFlags & 16), dead: !!(s.flags & 4), level: s.level, next: s.next, phase: typeof appFsm === 'object' ? appFsm.phase : '',
  room: c.room, role: c.role, link: c.linkState, conn: c.connected, p2: c.p2Ptr, p2Pos: c.p2Pos, peer: c.peerPos, pos: c.localPos, box: c.box, ep: [c.epoch, c.levelEpoch, c.followedEpoch], lose: typeof window.MPGpuLose, frames: window.RN_PACE?.shown, snap: c.join?.state,
  boot: getComputedStyle(document.getElementById('boot')).display !== 'none' }; }).catch(() => ({}));
const playing = (s, lv) => s.level === lv && s.mode === 3 && s.fade === 1 && (s.ctl & 1) && s.hp > 0 && !s.boot, synced = (s, lv) => playing(s, lv) && s.room === ROOM && s.link === 'active' && s.p2 && s.peer;
async function both(lv, ms) { let h, c; for (const e = Date.now() + ms; Date.now() < e; await sleep(200)) { [h, c] = await Promise.all([st(H), st(C)]); if (H.stop || C.stop) return null; if (synced(h, lv) && synced(c, lv) && h.role === 'host' && c.role === 'client') return [h, c]; } console.log('NOT SYNCED', JSON.stringify(h), JSON.stringify(c)); return null; }
// Setting the pair up only: the level's opening scene (50 s) at the speed of the F key, back to 1 before anything is measured.
const speed = (o, v) => o.p.evaluate(v => window.MPFF.send([`!maxpayne_gamemode->gm_changeglobalgamespeed(${v}~ 0);`], 20000, true), v).catch(() => {});
async function opening(o, ms) { let fast = false; for (const e = Date.now() + ms; Date.now() < e && !o.stop; await sleep(200)) { const s = await st(o); if (s.level === L1 && s.mode === 3 && s.hp > 0) { if (s.ctl & 1 && s.fade === 1) break; if (!fast) { fast = true; await speed(o, 4); } } } if (fast) await speed(o, 1); }
async function walk(o, w) { const a = await st(o); let d = 0, z = a; for (const k of ['KeyS', 'KeyW', 'KeyD']) { await o.p.keyboard.down(k); await sleep(700); await o.p.keyboard.up(k); await sleep(500); z = await st(o); d = Math.max(d, dist3(a.pos, z.pos)); if (d > 0.3) break; } const v = await st(w); return { d, gap: dist3(z.pos, v.p2Pos), hp: z.hp, down: z.down }; }
let H, C, code = 1;
try {
  if (when === 'load') {
    H = await open('host'); for (const e = Date.now() + 60000; Date.now() < e && (await st(H)).role !== 'host';) await sleep(100);
    C = await open('client'); let h, c;
    for (const e = Date.now() + 120000; Date.now() < e; await sleep(200)) { [h, c] = await Promise.all([st(H), st(C)]); if (h.mode === 1 && c.mode === 1 && h.fade === 1 && c.fade === 1 && h.conn && c.conn && h.phase === 'playing' && c.phase === 'playing') break; }
    if (!(h.mode === 1 && c.mode === 1)) throw Error('the pair never met in the menu ' + JSON.stringify([h, c]));
  } else {
    H = await open('host'); for (const e = Date.now() + 90000; Date.now() < e && !((await st(H)).ep?.[1] > 0);) await sleep(200);   // its level is known to the room: the client loads beside it
    C = await open('client'); await Promise.all([opening(H, 150000), opening(C, 150000)]); if (!await both(L1, 60000)) throw Error('the pair never met');
  }
  const V = who === 'host' ? H : C, O = who === 'host' ? C : H; let lv = L1;
  if (when === 'play') { await V.p.keyboard.down('KeyW'); await sleep(900); await V.p.keyboard.up('KeyW'); await sleep(1500); }
  if (when === 'load') {
    lv = L2; await H.p.evaluate(l => { window.__mpCoop.jumpChapter(l); }, L2); let s;
    for (const e = Date.now() + 90000; Date.now() < e; await sleep(30)) { s = await st(V); if ((s.level === L2 || s.next === L2) && s.mode === 3 && !(s.hp > 0 && s.fade === 1) && s.lose === 'function') break; }
    if (s.hp > 0 && s.fade === 1) throw Error('never saw the load ' + JSON.stringify(s));
  }
  const v0 = await st(V), o0 = await st(O), n = V.loads, on = O.loads; console.log(`${secs()} before ${who} ${JSON.stringify(v0)}\n  partner ${JSON.stringify(o0)}`);
  if (process.env.KILL) { const b = browsers[V === H ? 0 : 1]; await (await b.browser()?.newBrowserCDPSession() ?? await V.p.context().newCDPSession(V.p)).send('Browser.crashGpuProcess').catch(() => {}); } else await V.p.evaluate(() => MPGpuLose());
  if (process.env.INPLACE) {                     // rebuilt in place: nobody leaves, nobody reloads, the partner stays in the room
    let cut = 0, off = 0; for (const e = Date.now() + (when === 'load' ? 45000 : 6000); Date.now() < e; await sleep(100)) { const [a, o] = await Promise.all([st(V), st(O)]); if (a.conn === false || o.conn === false) cut++; if (o.link !== 'active') off++; if (when === 'load' && synced(a, lv) && synced(o, lv)) break; }
    const [a, o] = await Promise.all([st(V), st(O)]), ok = V.inPlace && V.loads === n && O.loads === on && !cut && synced(a, lv) && synced(o, lv) && !V.stop && !O.stop;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${tag} in place: rebuilt ${V.inPlace}, reloads ${V.loads - n}/${O.loads - on}, disconnected ${cut} times, both in sync ${!!synced(a, lv)}/${!!synced(o, lv)}, hp ${v0.hp} -> ${a.hp}, partner hp ${o0.hp} -> ${o.hp}, moved ${dist3(v0.pos, a.pos).toFixed(2)} m`);
    code = ok ? 0 : 1; throw Object.assign(Error('done'), { done: 1 });
  }
  const t0 = Date.now(), load = loadavg()[0].toFixed(0); V.told = 0; let god = false, left = false, moved = 0, away = [], solo = null, back = null, ov = null;
  // While it is gone: the partner walks, and never leaves the game for a menu or a load (in play).
  while (Date.now() - t0 < 100000 && !V.stop && !O.stop) {
    const [a, o] = await Promise.all([st(V), st(O)]); if (o.conn === false) left = true;
    // Alone and standing still, a partner is shot dead in this level: it is spared until the other is back, the one under test is not.
    if (when === 'load' && !god && playing(o, lv)) { god = true; O.p.evaluate(() => window.MPFF.send(['player->c_setinvulnerable(true);'], 5000, true)).catch(() => {}); }
    if (left && (o.dead || a.dead)) throw Error('killed while alone: ' + (o.dead ? 'the partner' : who));
    if (left && !solo && playing(o, lv)) { solo = o; await O.p.keyboard.down('KeyS'); await sleep(700); await O.p.keyboard.up('KeyS'); moved = dist3(o.pos, (await st(O)).pos); }
    if (V.loads === n || V.loads > n && when === 'play') away.push(o.mode);
    if (V.loads > n && synced(a, lv) && synced(o, lv)) { back = a; ov = o; break; }
    await sleep(150);
  }
  const took = (Date.now() - t0) / 1000; if (!back) throw Error(`not back in 100 s: ${V.stop || O.stop || ''} ${JSON.stringify(await st(V))} ${JSON.stringify(await st(O))}`);
  const w = await walk(V, O); if (!(w.d > 0.3) || !(w.gap < 1)) bad.push(w.down ? 'downed by an enemy before it could walk: inconclusive, run again' : `it cannot walk (${w.d.toFixed(2)} m, hp ${w.hp}) or the partner sees it ${w.gap.toFixed(2)} m off`);
  await sleep(4000); const [a, o] = await Promise.all([st(V), st(O)]);
  await V.p.screenshot({ path: `build/early/coop_${tag}.png` }); await O.p.screenshot({ path: `build/early/coop_${tag}_partner.png` });
  const spot = dist3(v0.pos, back.pos), beside = dist3(back.pos, ov.pos), seen = [dist3(a.p2Pos, o.pos), dist3(o.p2Pos, a.pos)];
  if (V.inPlace) bad.push('rebuilt in place'); if (V.loads !== n + 1) bad.push(`${V.loads - n} page loads`); if (O.loads !== on) bad.push('the partner reloaded its page');
  if (!synced(a, lv) || !synced(o, lv)) bad.push('not synced 4 s later'); if (a.role !== who) bad.push('role ' + a.role);
  if (when === 'play' ? spot > 2 && beside > 2 : beside > 2 && who === 'client') bad.push(`${spot.toFixed(1)} m from its spot, ${beside.toFixed(1)} m from the partner`);
  if (seen.some(d => !(d < 1))) bad.push('stand-ins off by ' + seen.map(x => x.toFixed(2)));
  if (when === 'play' && (away.some(m => m !== 3) || !(moved > 0.3))) bad.push(`the partner did not play on (moved ${moved.toFixed(2)} m, modes ${[...new Set(away)]})`);
  const f0 = a.frames, tf = Date.now(); await sleep(2000); const fps = ((await st(V)).frames - f0) * 1000 / (Date.now() - tf);
  console.log(`${bad.length ? 'FAIL ' + bad.join('; ') : 'PASS'} ${tag}: ${took.toFixed(1)} s from loss to both in play (${((t0 + took * 1000 - (V.told || t0)) / 1000).toFixed(1)} s from the page's own notice, load ${load}), ${spot.toFixed(2)} m from its spot, ${beside.toFixed(2)} m from the partner, partner walked ${moved.toFixed(2)} m meanwhile, then walked ${w.d.toFixed(2)} m, hp ${back.hp} then ${a.hp}, ${fps.toFixed(0)} fps, epochs ${a.ep} | ${o.ep}`);
  code = bad.length ? 1 : 0;
} catch (e) { for (const x of [H, C]) await x?.p.screenshot({ path: `build/early/coop_${tag}_${x.name}_fail.png` }).catch(() => {}); if (!e.done) console.log(`FAIL ${tag}: ${e.message}`); }
for (const b of browsers) await b.close().catch(() => {});
srv.kill(); relay.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); process.exit(code);
