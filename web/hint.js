// Stuck hint (OWNER 2026-12-08): players get lost. After STUCK_S seconds of play without reaching the level's next milestone, a marker
// points at that milestone's trigger and one caption says so; reaching it (the trigger fires) takes both away. Nothing shows while the
// player progresses, fights, reads a comic, watches a cutscene, sits in a menu, is downed in co-op, or while the autopilot drives.
// Milestones: web/route.json (web/ffwd.js MPFF.route): the finer of the level's `steps` and `ff` lists, then its exit. Progress is the
// game's own trigger state (host/gamestate.c words 341-342: enabled/fired bytes of each X_LevelRuntimeTrigger), as tools/ghost/ghost.mjs
// reads it. Positions are in each room's frame: the rooms and exits dump (words 345-348) puts every room in one frame as
// tools/ghost/nav.mjs buildGraph does, then the point goes into the camera's room (word 367) for web/coop.js MPHud.project.
'use strict';
(() => {
  const STUCK_S = 45, TICK_MS = 250, FIGHT_M = 20, CAPTION_MS = 6000;
  const MODE_GAME = 3, GSF_PLAYER = 2, GSF_DEAD = 4, GSE_DEAD = 1, GSE_AI_ACTIVE = 2;
  const CAPTION = () => T('LOST? FOLLOW THE MARKER'), CAPTION_USE = () => T('LOST? FOLLOW THE MARKER · THEN USE');

  // One named state, one writer (tick): off (not eligible), counting, shown.
  const h = { state: 'off', level: '', steps: [], done: -1, seenOn: new Set(), idle: 0, target: null, rooms: null, navAsked: 0, mk: null, raf: 0, caption: '', captionTimer: 0 };
  window.MPHint = h;   // tests read state, idle and target

  let heapBuf = null, heapF32 = null, heapI32 = null;
  function heapViews(u) {
    if (u.buffer !== heapBuf) {
      heapBuf = u.buffer;
      heapF32 = new Float32Array(heapBuf);
      heapI32 = new Int32Array(heapBuf);
    }
  }
  const str = (u8, at, n) => { let s = ''; for (let k = 0; k < n && u8[at + k]; k++) s += String.fromCharCode(u8[at + k]); return s; };
  function snap(M) {
    const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32, u8 = M.HEAPU8;
    heapViews(u);
    const f = heapF32;
    for (let tries = 0; tries < 8; tries++) {
      const s0 = Atomics.load(u, b + 1);
      if (s0 & 1) continue;
      const o = { mode: u[b + 3], flags: u[b + 4], control: u[b + 351], room: u[b + 336], camRoom: u[b + 367], pos: [f[b + 6], f[b + 7], f[b + 8]],
        level: str(u8, (b + 32) * 4, 32), next: str(u8, (b + 40) * 4, 32), en: [], trig: new Map() };
      for (let k = 0, n = Math.min(u[b + 29], 48); k < n; k++) { const e = b + 48 + 6 * k; o.en.push({ pos: [f[e], f[e + 1], f[e + 2]], flags: u[e + 4], room: u[e + 5] }); }
      const ta = u[b + 342] >>> 2;
      for (let k = 0, n = ta ? Math.min(u[b + 341], 512) : 0; k < n; k++) {
        const e = ta + 23 * k;
        o.trig.set(str(u8, (e + 7) * 4, 64), { room: u[e], pos: [f[e + 1], f[e + 2], f[e + 3]], r: f[e + 4], enabled: u8[(e + 6) * 4], fired: u8[(e + 6) * 4 + 1] });
      }
      if (Atomics.load(u, b + 1) === s0) return o;
    }
    return null;
  }

  // Rooms in one frame (tools/ghost/nav.mjs buildGraph): exit A->B maps p_B = p_A*R + t (0x646020; R is identity in all but 2 exits
  // of the game), so off[B] = off[A] - t and world = local + off[room].
  function askRooms(M) {
    const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32;
    h.navAsked = (u[b + 338] + 1) >>> 0;
    Atomics.store(u, b + 337, h.navAsked);
  }
  function readRooms(M) {
    const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32;
    if (u[b + 338] !== h.navAsked) return null;
    heapViews(u);
    const i = heapI32, f = heapF32;
    const idxOf = new Map(), out = new Map(), off = new Map(), comp = new Map();
    for (let k = 0, a = u[b + 346] >>> 2; k < u[b + 345]; k++) idxOf.set(u[a + 10 * k], i[a + 10 * k + 1]);
    for (let k = 0, a = u[b + 348] >>> 2; k < u[b + 347]; k++) {
      const e = a + 19 * k, pa = i[e], pb = i[e + 1];
      if (pa < 0 || pb < 0) continue;
      if (!out.has(pa)) out.set(pa, []);
      out.get(pa).push({ b: pb, t: [f[e + 7], f[e + 8], f[e + 9]] });
    }
    let cid = 0;
    for (const root of idxOf.values()) {
      if (off.has(root)) continue;
      cid++;
      off.set(root, [0, 0, 0]);
      comp.set(root, cid);
      for (const q = [root]; q.length;) {
        const a = q.shift();
        for (const p of out.get(a) || []) if (!off.has(p.b)) {
          const o = off.get(a);
          off.set(p.b, o.map((v, j) => v - p.t[j]));
          comp.set(p.b, cid);
          q.push(p.b);
        }
      }
    }
    return { idxOf, off, comp };
  }
  // Point p of room `from` in the frame of room `to` (room object pointers, as host/gamestate.c publishes them); null when unplaced.
  function inRoom(p, from, to) {
    if (from === to) return p;
    const R = h.rooms;
    if (!R) return null;
    const fi = R.idxOf.get(from), ti = R.idxOf.get(to);
    if (fi === undefined || ti === undefined || R.comp.get(fi) !== R.comp.get(ti)) return null;
    const a = R.off.get(fi), b = R.off.get(ti);
    return a && b ? p.map((v, j) => v + a[j] - b[j]) : null;
  }

  // Milestones of a level: the list with more triggers of `steps` (the ghost's door-by-door route) and `ff` (the autopilot's
  // milestones), then the exit. A step is a list of trigger names; one without a trigger (a kill list) only counts as passed.
  function stepsOf(level) {
    const r = window.MPFF?.route?.(level) || {}, tn = s => [].concat(s?.t || []).filter(n => n.endsWith('.TRIGGER'));
    const count = l => (l || []).filter(s => tn(s).length).length;
    const list = count(r.steps) > count(r.ff) ? r.steps : r.ff || [];
    const steps = list.map(s => ({ t: tn(s), use: !!s.use }));
    const exit = (r.exit || []).filter(n => n.endsWith('.TRIGGER'));
    if (exit.length) steps.push({ t: exit, use: false });
    return steps;
  }
  // Done: a trigger of the step fired, or was seen enabled and went off (a latch), or a later step is done (ghost.mjs, step tracking).
  function advance(s) {
    let done = h.done;
    h.steps.forEach((st, i) => {
      for (const n of st.t) {
        const t = s.trig.get(n);
        if (!t) continue;
        if (t.enabled) h.seenOn.add(n);
        if (t.fired || (!t.enabled && h.seenOn.has(n))) done = Math.max(done, i);
      }
    });
    const moved = done > h.done;
    h.done = done;
    return moved;
  }
  // Target: the first step after the last done one that has a trigger in this level (the enabled one of its list first).
  function targetOf(s) {
    for (let i = h.done + 1; i < h.steps.length; i++) {
      const st = h.steps[i], name = st.t.find(n => s.trig.get(n)?.enabled) || st.t.find(n => s.trig.has(n));
      if (name) return { i, name, use: st.use, ...s.trig.get(name) };
    }
    return null;
  }

  const autopilot = () => window.MPFF?.state?.state === 'running' || !!window.GHOST;
  function fighting(s) {
    return s.en.some(e => {
      if ((e.flags & (GSE_DEAD | GSE_AI_ACTIVE)) !== GSE_AI_ACTIVE) return false;
      const p = inRoom(e.pos, e.room, s.room);
      return p && Math.hypot(p[0] - s.pos[0], p[1] - s.pos[1], p[2] - s.pos[2]) < FIGHT_M;
    });
  }
  // Play the player could be stuck in: the game mode, steady, own input, no camera script or inventory (host/gamestate.c GSC_*), alive.
  const playing = s => s.mode === MODE_GAME && (s.flags & GSF_PLAYER) && !(s.flags & GSF_DEAD) && ((s.flags >> 8) & 15) === 1
    && (s.control & 7) === 1 && (!s.next || s.next === s.level);

  function hide() {
    if (h.raf) cancelAnimationFrame(h.raf);
    h.raf = 0;
    if (h.captionTimer) { clearTimeout(h.captionTimer); h.captionTimer = 0; }
    if (h.mk) window.MPHud.place(h.mk, null, '');
    if (h.caption) { window.MPHud.uncaption(h.caption); h.caption = ''; }
  }
  function setState(next) {
    if (h.state === next) return;
    if (h.state === 'shown') hide();
    h.state = next;
  }

  let lastTick = 0;
  function tick() {
    const M = window.RN_M, now = performance.now(), dt = lastTick ? Math.min((now - lastTick) / 1000, 1.0) : 0;
    lastTick = now;
    if (!M?._rn_gamestate_addr || !window.MPHud) return;
    const s = snap(M);
    if (!s) return;
    if (s.level !== h.level && s.level) {               // a new level: its milestones, its rooms, a fresh clock
      setState('off');
      Object.assign(h, { level: s.level, steps: stepsOf(s.level), done: -1, seenOn: new Set(), idle: 0, target: null, rooms: null, navAsked: 0 });
    }
    if (!h.steps.length) { setState('off'); return; }
    if (advance(s) || (s.flags & GSF_DEAD)) { h.idle = 0; setState('off'); }
    if (!h.rooms && h.navAsked) h.rooms = readRooms(M);
    if (!playing(s) || autopilot() || window.MPHud.downed()) { setState('off'); return; }
    if (fighting(s)) { h.idle = 0; setState('off'); return; }
    if (!h.navAsked) askRooms(M);
    h.target = targetOf(s);
    if (!h.target) { setState('off'); return; }
    h.idle += dt;
    if (h.idle < STUCK_S || !h.rooms) { setState('counting'); return; }
    if (h.state !== 'shown') {
      h.mk ||= window.MPHud.marker('hint');
      h.caption = h.target.use ? CAPTION_USE() : CAPTION();
      window.MPHud.caption(h.caption, CAPTION_MS);
      if (h.captionTimer) clearTimeout(h.captionTimer);
      h.captionTimer = setTimeout(() => { h.captionTimer = 0; if (h.caption) h.caption = ''; }, CAPTION_MS);
      h.state = 'shown';
      h.raf = requestAnimationFrame(frame);
    }
    h.view = { camRoom: s.camRoom || s.room, room: s.room, me: s.pos };
  }
  // Every frame while shown: the camera moves faster than the 4 Hz tick.
  function frame() {
    h.raf = 0;
    if (h.state !== 'shown' || !h.target || !h.view) return;
    const t = h.target, v = h.view, at = inRoom(t.pos, t.room, v.camRoom), mine = inRoom(t.pos, t.room, v.room);
    const d = mine ? Math.hypot(mine[0] - v.me[0], mine[1] - v.me[1], mine[2] - v.me[2]) : 0;
    window.MPHud.place(h.mk, at && window.MPHud.project(at[0], at[1], at[2]), d > 3 ? `${Math.round(d)}M` : t.use ? T('USE') : T('HERE'));
    h.raf = requestAnimationFrame(frame);
  }
  setInterval(tick, TICK_MS);
})();
