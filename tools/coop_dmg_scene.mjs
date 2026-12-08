// One damage check for co-op (docs/coop.md, rea/map/coop.md "Character damage choke point").
// SETUP USES CONSOLE LINES (player->..., teleport, alert) and god mode so the moment exists; the strikes are real game input
// (mouse click on the beretta, the bat and a grenade). Both peers run with env RN_DMG=1: every setHealth commit logs
//   COOP_DMG commit role= actor= id= src= mode= hp= request= after= emit=   (damage applied by the local game)
//   COOP_DMG remote_set role= actor= id= hp=a->b                          (damage/state applied from the other peer)
// Pass = per source: the client logged a commit with emit=ENEMY_DMG for one enemy, the host logged remote_set on the same id,
// the host logged NO native commit on that id in that window (no double apply), and the last client HP equals the host HP.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const fnv = n => { let h = 2166136261; for (const ch of Buffer.from(n)) h = Math.imul(h ^ ch, 16777619) >>> 0; return h; };
const kv = (line, k) => (new RegExp(`${k}=(\\S+)`).exec(line) || [])[1];

export async function runDmg({ H, C, coop, left, only = ['grenade', 'melee', 'bullet'] }) {
  const enemies = (p, side) => p.page.evaluate(which => {
    const m = window.RN_M, b = m?._rn_coop_box?.() >>> 0; if (!b) return [];
    const u = m.HEAPU32, d = new DataView(m.HEAPU8.buffer), rx = which === 'rx';
    const n = Math.min(u[(b + (rx ? 1984 : 140)) >>> 2], 48), start = b + (rx ? 1988 : 144), out = [];
    for (let i = 0; i < n; i++) { const at = start + i * 32; out.push({ id: u[at >>> 2], pos: [4, 8, 12].map(o => d.getFloat32(at + o, true)), hp: d.getFloat32(at + 20, true), flags: u[(at + 24) >>> 2] }); }
    return out;
  }, side);
  const weapon = p => p.page.evaluate(() => { const m = window.RN_M, b = m?._rn_coop_box?.() >>> 0; return b ? m.HEAP32[(b + 120) >>> 2] : -1; });
  const send = (p, lines) => p.page.evaluate(l => window.MPFF.send(l), lines);
  async function face(p, pos) {
    let sign = 1;
    for (let i = 0; i < 24; i++) {
      const s = await coop(p), want = Math.atan2(pos[0] - s.localPos[0], pos[2] - s.localPos[2]);
      const err = Math.atan2(Math.sin(want - s.localYaw), Math.cos(want - s.localYaw));
      if (Math.abs(err) < 0.05) return true;
      const counts = Math.round(sign * Math.max(-140, Math.min(140, err * 180 / Math.PI / 0.36)));
      await p.page.evaluate(dx => { const m = window.RN_M; if (m?._rn_input_ring) Atomics.add(m.HEAP32, (m._rn_input_ring() >>> 2) + 2, dx); }, counts);
      await sleep(110);
      const s2 = await coop(p), err2 = Math.atan2(Math.sin(want - s2.localYaw), Math.cos(want - s2.localYaw));
      if (i === 0 && Math.abs(err2) > Math.abs(err)) sign = -sign;
    }
    return false;
  }
  const wanted = new Set(['::p2::e1', '::p2::e2', '::p2::e3'].map(fnv));
  const live = async (min, max) => {
    const s = await coop(C), d = e => Math.hypot(e.pos[0] - s.localPos[0], e.pos[2] - s.localPos[2]);
    return (await enemies(C, 'rx')).filter(e => wanted.has(e.id) && e.hp > 0.2 && !(e.flags & 1) && Math.abs(e.pos[1] - s.localPos[1]) < 1.2 && d(e) >= min && d(e) <= max).sort((x, y) => d(x) - d(y))[0];
  };

  // Setup (console lines): god mode so the stage fight cannot kill either peer; the proven part1_level1 p2 platform fight.
  await Promise.all([H, C].map(p => send(p, ['player->c_setinvulnerable(true);', 'player->c_pickupweapon(beretta);', 'player->c_pickupammo(beretta, 90);',
    'player->c_pickupweapon(baseballbat);', 'player->c_pickupammo(baseballbat, 1);', 'player->c_pickupweapon(grenade);', 'player->c_pickupammo(grenade, 6);'])));
  await Promise.all([C, H].map(p => send(p, ['player->C_Teleport("::p2::w1");', '::s + stairs1::alert_enemies.TRIGGER->T_Activate();'])));
  for (let t = 0; t < 40 && !(await live(0, 40)); t++) await sleep(500);
  assert(await live(0, 40), 'no live ::p2::e* enemy reached the client after the stage lines');

  const windows = [], vp = C.page.viewportSize() || { width: 1280, height: 900 };
  await C.page.mouse.click(vp.width / 2, vp.height / 2); // focus / pointer lock
  const ids = {};
  // Measured (run 5): the number keys never change the weapon, but c_pickupweapon equips what it picks up. So the weapon is
  // chosen by console line: remove all, pick up one, read the id the game reports.
  const ARM = { // C_RemoveAllWeapons(w) keeps w with infinite ammo (rea/map/gameplay.md, 0x6992f0); the pickup after it equips w
    bullet: ['player->c_removeallweapons(ingram);', 'player->c_pickupweapon(ingram);'],
    melee: ['player->c_removeallweapons(baseballbat);', 'player->c_pickupweapon(baseballbat);'],
    grenade: ['player->c_removeallweapons(grenade);', 'player->c_pickupweapon(grenade);', 'player->c_pickupammo(grenade, 6);'],
  };
  async function equip(name) {
    for (let t = 0; t < 4; t++) {
      await send(C, ARM[name]); await sleep(1800);
      const w = await weapon(C);
      console.log(`DMG equip ${name}: weapon ${w}`);
      if (w > 0) return w;
    }
    return -1;
  }
  for (const n of only) ids[n] = await equip(n);
  console.log(`DMG weapon ids ${JSON.stringify(ids)}`);
  assert(new Set(Object.values(ids)).size === only.length && Object.values(ids).every(w => w > 0), `weapons not distinct: ${JSON.stringify(ids)}`);
  const mark = () => ({ C: C.dmg.length, H: H.dmg.length });
  // Host stays in the room but steps >= LANE_M off the client -> target segment, so a bullet cannot hit the host's avatar first.
  const LANE_M = 1.8;
  const laneGap = async e => {
    const [c, h] = [await coop(C), await coop(H)];
    const [ax, az, bx, bz, px, pz] = [c.localPos[0], c.localPos[2], e.pos[0], e.pos[2], h.localPos[0], h.localPos[2]];
    const dx = bx - ax, dz = bz - az, len2 = dx * dx + dz * dz || 1, t = ((px - ax) * dx + (pz - az) * dz) / len2;
    if (t < -0.15 || t > 1.05) return { gap: 99, t }; // behind the client or past the target: not in the lane
    return { gap: Math.hypot(px - (ax + t * dx), pz - (az + t * dz)), t };
  };
  async function clearLane(e) {
    const hvp = H.page.viewportSize() || { width: 1280, height: 900 };
    if (H.device === 'desktop') await H.page.mouse.click(hvp.width / 2, hvp.height / 2);
    let g = await laneGap(e);
    for (const [key, ms] of [['KeyA', 600], ['KeyD', 1300], ['KeyA', 600], ['KeyS', 600]]) { // sideways, then the other side; host yaw vs world is unknown, so measure after each step
      if (g.gap >= LANE_M) break;
      await H.page.keyboard.down(key); await sleep(ms); await H.page.keyboard.up(key); await sleep(500);
      g = await laneGap(e);
      console.log(`DMG bullet clear-lane ${key} ${ms}ms: hostLaneGap=${g.gap.toFixed(2)}m t=${g.t.toFixed(2)}`);
    }
    console.log(`DMG bullet host lane gap ${g.gap.toFixed(2)}m (need >= ${LANE_M})`);
  }
  async function strike(name, range, hold) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await equip(name);
      let e = await live(...range);
      for (let step = 0; !e && step < 10; step++) { // close in on the nearest enemy until it is inside the strike range
        const far = await live(0, 40);
        if (!far) break;
        await face(C, far.pos);
        await C.page.keyboard.down('KeyW'); await sleep(600); await C.page.keyboard.up('KeyW');
        const st = await coop(C);
        console.log(`DMG ${name} close-in ${step}: dist=${Math.hypot(far.pos[0] - st.localPos[0], far.pos[2] - st.localPos[2]).toFixed(2)} pos=${st.localPos.map(v => v.toFixed(2))} yaw=${st.localYaw.toFixed(2)}`);
        e = await live(...range);
      }
      const s = await coop(C);
      console.log(`DMG ${name} attempt ${attempt}: target=${e ? e.id.toString(16) : 'none'} ${e ? `dist=${Math.hypot(e.pos[0] - s.localPos[0], e.pos[2] - s.localPos[2]).toFixed(2)} hp=${e.hp.toFixed(1)}` : ''} weapon=${await weapon(C)}`);
      if (!e) {
        const st = await coop(C);
        console.log(`DMG ${name}: no target; enemies=${JSON.stringify((await enemies(C, 'rx')).filter(x => wanted.has(x.id)).map(x => ({ id: x.id.toString(16), hp: +x.hp.toFixed(1), fl: x.flags, d: +Math.hypot(x.pos[0] - st.localPos[0], x.pos[2] - st.localPos[2]).toFixed(1), dy: +(x.pos[1] - st.localPos[1]).toFixed(1) })))}`);
        await sleep(1200); continue;
      }
      if (name === 'bullet') await clearLane(e); // both peers teleported to ::p2::w1: the host's avatar stands in the client's firing lane (#17 friendly fire)
      await face(C, e.pos);
      const m0 = mark(), w = await weapon(C);
      await C.page.mouse.down(); await sleep(hold); await C.page.mouse.up();
      await sleep(3500);
      const c = C.dmg.slice(m0.C), h = H.dmg.slice(m0.H);
      windows.push({ name, weapon: w, target: e.id, c, h });
      if (c.some(l => /commit/.test(l) && /emit=ENEMY_DMG/.test(l))) return;
    }
  }
  const STRIKES = { grenade: [[2.2, 4.6], 450], melee: [[0.3, 1.4], 220], bullet: [[2, 5], 90] };
  // One session per source (--dmg <source>): the stage has one reachable enemy, so a second source in the same session has nothing to hit.
  for (const n of only) { await strike(n, ...STRIKES[n]); await sleep(1000); }

  let failed = 0;
  for (const w of windows) {
    const cc = w.c.filter(l => /commit/.test(l) && /emit=ENEMY_DMG/.test(l));
    const ids = [...new Set(cc.map(l => kv(l, 'id')))];
    console.log(`DMG ${w.name} (weapon ${w.weapon}, target ${w.target.toString(16)}): client commits=${cc.length} ids=${ids}`);
    for (const l of w.c) console.log(`  client| ${l}`);
    for (const l of w.h) console.log(`  host  | ${l}`);
  }
  const bySource = {};
  for (const w of windows) {
    const cc = w.c.filter(l => /commit/.test(l) && /emit=ENEMY_DMG/.test(l));
    if (!cc.length) continue;
    const srcs = [...new Set(cc.map(l => kv(l, 'src')))];
    for (const id of new Set(cc.map(l => kv(l, 'id')))) {
      const hostSet = w.h.filter(l => /remote_set/.test(l) && kv(l, 'id') === id);
      const hostNative = w.h.filter(l => /commit/.test(l) && kv(l, 'id') === id);
      const clientLocal = cc.filter(l => kv(l, 'id') === id);
      const lastTo = ls => { const l = ls.filter(x => /remote_set/.test(x) && kv(x, 'id') === id).pop(); return l ? parseFloat(/->(-?[\d.]+)/.exec(l)[1]) : NaN; };
      bySource[w.name] = { id, srcs, clientCommits: clientLocal.length, hostApplied: hostSet.length, hostNative: hostNative.length, clientHp: lastTo(w.c), hostHp: lastTo(w.h) };
    }
  }
  console.log(`DMG_SUMMARY ${JSON.stringify(bySource)}`);
  return { windows, bySource };
}
