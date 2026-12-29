// Two pages the game draws badly or not at all, over its picture on every device (web/index.html calls startScreens once):
//   #loadart   while a level loads. The game shows a 640x480 picture in a 4:3 window with the last frame frozen at both sides; the
//              chapter's own cover page (launcher/chapters.json) is the same painting at 1024x512, already in the browser's cache.
//   #mp-retry  after Max dies. The game says "press the use key" only at frame 319 of the death camera (4_camerapaths.txt
//              [player_death_01]); the camera is Abortable and its [exit] loads the last save, so Use works long before that.
//   #mp-skip   over what New Game shows before the first control: startup_level (36_levels.txt, a level that is only a 75 s camera ride; no key
//              of the game ends it) and the comic pages (Esc twice, which no player guesses). Enter or a tap goes on; the story stays the default.
'use strict';
const MPScreens = { level: '', saw(text) {      // the host's log names the level of a load, also of a save's (host/files.c)
  const m = /^files: (?:level prefetch|pack|save \S+ holds) (part\d_level\w+)/.exec(text); if (m) this.level = m[1]; } };
function startScreens(input) {
  const USE = 0x12, MODE_MENU = 1, MODE_GAME = 3, F_LEVEL = 1, F_DEAD = 4;
  const css = document.createElement('style');
  css.textContent = `
    #loadart { position: fixed; inset: 0; z-index: 23; background: #000; display: none; pointer-events: none; }
    #loadart.on { display: block; }
    /* The loading page's own small panel (web/boot.css .bootframe), not the whole screen (OWNER 2026-12-27). */
    #loadart { --w: min(760px, 92vw, calc(56dvh * 2)); } html[data-device="phone"] #loadart { --w: min(460px, calc(50dvh * 2), calc(100vw - 32px)); }
    #loadart img { position: absolute; left: 50%; top: 50%; width: var(--w); aspect-ratio: 2 / 1; transform: translate(-50%, -50%); object-fit: cover; }
    #loadart i { position: absolute; left: calc(50% - var(--w) / 2); width: var(--w); top: calc(50% + var(--w) / 4 + 10px); height: 3px; background: #2a2f31; overflow: hidden; }
    #loadart i::after { content: ""; position: absolute; inset: 0 66% 0 0; background: #c40000; animation: boot-ind 1.2s ease-in-out infinite; }
    /* The whole screen is the button (a tap or click anywhere); what shows is only a line of text in the black bar under the picture. */
    #mp-retry { position: fixed; inset: 0; z-index: 22; display: none; align-items: flex-end; justify-content: center; padding: 0 16px max(3.6vh, env(safe-area-inset-bottom));
                border: 0; background: none; touch-action: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
    #mp-retry.on { display: flex; }
    #mp-retry b { color: #d8d8d4; font: 500 15px/1.2 var(--font); letter-spacing: .02em; text-shadow: 0 1px 3px #000; animation: mp-retry-in 250ms ease-out; }
    #mp-retry:hover b, #mp-retry:focus-visible b { color: #fff; } #mp-retry:focus-visible { outline: none; } #mp-retry:focus-visible b { text-decoration: underline; text-underline-offset: 4px; }
    #mp-retry:active b { opacity: .6; }
    #mp-skip { position: fixed; right: max(20px, env(safe-area-inset-right)); bottom: max(2.4vh, env(safe-area-inset-bottom)); z-index: 22; display: none; min-height: 44px; padding: 0 12px;
               border: 0; background: none; color: #d8d8d4; font: 500 15px/44px var(--font); letter-spacing: .02em; text-shadow: 0 1px 3px #000, 0 0 2px #000; cursor: pointer; touch-action: none; -webkit-tap-highlight-color: transparent; animation: mp-retry-in 250ms ease-out; }
    #mp-skip.on { display: block; } #mp-skip:hover { color: #fff; } #mp-skip:active { opacity: .6; } #mp-skip:focus-visible { outline: 2px solid #c40000; }
    #mp-skip kbd { font: inherit; padding: 2px 7px; margin-right: 8px; border: 1px solid rgba(216,216,212,.5); }
    html:not([data-device="desktop"]) #mp-skip { top: max(8px, env(safe-area-inset-top)); bottom: auto; min-width: 72px; }   /* the thumb's buttons own the lower corner */
    html:not([data-device="desktop"]) #mp-skip kbd { display: none; }
    @keyframes mp-retry-in { from { opacity: 0; } }
    #mp-join { position: fixed; z-index: 22; left: calc(64px + env(safe-area-inset-left)); top: max(8px, env(safe-area-inset-top)); max-width: min(400px, 44vw); display: none;
      padding: 8px 0; color: #a9b5b3; font: 500 13px/1.35 var(--font-body, sans-serif); text-decoration: none; text-shadow: 0 1px 3px #000; transition: opacity 500ms ease-out; }
    html[data-device="phone"] #mp-join, html[data-device="tablet"] #mp-join { left: calc(134px + env(safe-area-inset-left)); max-width: min(360px, 52vw); font-size: 12px; }   /* beside full screen + sound */
    #mp-join.on { display: block; } #mp-join.fade { opacity: 0; pointer-events: none; } #mp-join u { text-underline-offset: 3px; } #mp-join:hover { color: #f3efe6; } #mp-join:focus-visible { outline: 2px solid #b5c0be; outline-offset: 3px; }
    @media (prefers-reduced-motion: reduce) { #loadart i::after { animation: none; } #mp-retry b, #mp-skip { animation: none; } }`;
  document.head.append(css);
  const load = document.createElement('div'), img = new Image(), retry = document.createElement('button'), label = document.createElement('b');
  load.id = 'loadart'; load.setAttribute('aria-hidden', 'true'); img.alt = ''; load.append(img, document.createElement('i'));
  retry.id = 'mp-retry'; retry.type = 'button'; retry.append(label);
  const skip = document.createElement('button'), key = document.createElement('kbd'); key.textContent = 'Enter';
  skip.id = 'mp-skip'; skip.type = 'button'; skip.tabIndex = -1;
  // The invitation: small, only over the game's own menu, never in play.
  const join = document.createElement('a'); join.id = 'mp-join'; join.href = MP_GITHUB; join.target = '_blank'; join.rel = 'noopener'; join.tabIndex = -1;
  for (const e of ['pointerdown', 'mousedown', 'touchstart']) join.addEventListener(e, x => x.stopPropagation());
  document.body.append(load, retry, skip, join);
  let covers = {}, order = [], want = '', last = '', deadAt = 0, held = false, joinAt = 0, joinGone = false;
  fetch('launcher/chapters.json').then(r => r.json()).then(c => { for (const l of c.levels) if (l.cover?.path) { covers[l.id] = (c.base || '/gamefile/') + l.cover.path; order.push(l.id); } }).catch(() => {});
  const show = id => { if (covers[id] && want !== id) { want = id; img.src = covers[id]; } };
  // The game's own way out of the death camera: the Use key, held long enough for one slow frame.
  const again = e => { e?.preventDefault?.(); e?.stopPropagation?.(); if (held) return; held = true; input.key(USE, true); setTimeout(() => { input.key(USE, false); held = false; }, 120); };
  retry.addEventListener('pointerdown', again);
  addEventListener('keydown', e => { if (retry.classList.contains('on') && (e.code === 'Enter' || e.code === 'Space')) again(e); }, true);
  addEventListener('mousedown', e => { if (retry.classList.contains('on') && document.pointerLockElement) again(e); }, true);   // a locked mouse never hits the button
  // startup_level ends by itself with gm_init(part0_level1) after its comic: the same message, sent now. A comic: its own Esc (host/jump.c).
  // part0_level1 opens on a camera ride of 14.6 s before the first control (rea/map/levels/part0_level1.md). It is run fast, not cut: every message of it
  // still goes out in order, and its last step (::startroom::d_timer.DO) sets the speed back to 1 right before it gives the controls.
  const RIDE = 'part0_level1', SPEED = v => [`!maxpayne_gamemode->gm_changeglobalgamespeed(${v}, 0);`];
  // A press in the ride's last instant can land after that step: 1 is sent once more at the first control.
  const rush = async () => { await MPFF.send(SPEED(20), 30000);
    for (let s, k = 0; k < 400 && (s = MPFF.read())?.level === RIDE; k++) { if (s.control & 1) return MPFF.send(SPEED(1), 30000); await new Promise(r => setTimeout(r, 50)); } };
  const COMIC = 2, INTRO = 'startup_level', TO_GAME = ['maxpayne_gamemode->gm_init(part0_level1);', 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'];
  let scene = '', skipping = false, rode = false, rushed = false;
  const goOn = async e => { e?.preventDefault?.(); e?.stopPropagation?.(); if (skipping || !scene) return; skipping = true; skips++; skip.classList.remove('on'); if (scene === RIDE) rushed = true;
    try { if (scene === RIDE) await rush(); else await MPFF.send(scene === INTRO ? TO_GAME : ['@skipcomic'], 30000); } finally { skipping = false; } };
  skip.addEventListener('pointerdown', goOn);
  addEventListener('keydown', e => { if (e.code === 'Enter' && !e.repeat && skip.classList.contains('on')) goOn(e); }, true);
  // The next level's pack (tools/level_pack.py) goes into the browser's HTTP cache while the player is in the menu, in a comic or already playing: the
  // engine's own requests for it then come from disk. At 20 Mbit/s New Game waited 21 s for the opening and then for 32 MB more (2026-12-27).
  // One segment at a time and low priority; a load of another level stops it. They wait on disk (Cache API) and web/workers.js hands them to the engine
  // through MPFiles.held: Safari's engine did not take them from its HTTP cache and downloaded the opening twice, 27 + 27 MB (2026-12-27).
  const SHELF = 'mp-ahead'; let shelf = null;
  const shelve = async (url, signal) => {
    if (!globalThis.caches || !globalThis.MPFiles?.held || window.MP_LITE) return ahead.keep(url, signal);
    const c = await (shelf ||= caches.delete(SHELF).then(() => caches.open(SHELF)));      // what the last visit left goes first
    const here = (async () => { const r = await fetch(url, { signal, priority: 'low', cache: 'no-store' }); if (!r.ok) throw new Error(r.status); await c.put(url, r); })();
    MPFiles.held.set(url, { then: (ok, no) => here.then(() => c.match(url)).then(r => r ? r.blob() : null).catch(() => null).then(ok, no) });
    try { await here; return true; } catch (e) { MPFiles.held.delete(url); if (signal.aborted) throw e; return ahead.keep(url, signal); }
  };
  const ahead = (() => {
    const done = new Set(); let now = '', stop = null, table = null, tuned = '', song = '';
    const id = async lv => { table ||= (async () => (await (await fetch('/packs.tsv')).text()).split('\n').map(l => l.split('\t')))(); const pf = window.MP_PROFILE === 'full' ? 'hd' : 'light'; return (await table).find(r => r[0] === lv && r[1] === pf)?.[2]; };
    const keep = async (url, signal, priority = 'low') => { const r = await fetch(url, { signal, priority }); if (!r.ok) return false; const rd = r.body.getReader(); while (!(await rd.read()).done); return true; };
    // A pack ends when the player gets control; the music it started goes on reading x_music.ras (sndmfc 0x1030cac0 -> R_UnbufferedFileStream::read 0x100153f0
    // -> ReadFile) and the game waits for each read: one that took 4 s froze the picture for 5.0 s (tools/lab/slow_read.mjs). So the pieces after each track's
    // last byte in the pack are fetched too: `from`..`to` pieces on.
    let pieces = null; const FILE = 'game/x_music.ras', got = new Set();
    async function music(lv, from, to, signal, priority) {
      const pack = await id(lv); if (!pack) return;
      const z = await (pieces ||= fetch('/game-z.json').then(r => r.ok ? r.json() : null).catch(() => null)), names = z?.files?.[FILE]; if (!names) return;
      const rows = (await (await fetch(`/packs/${pack}/index.tsv`, { signal })).text()).split('\n'), file = rows.filter(r => r.startsWith('file ')).indexOf('file ' + FILE), last = new Map();
      for (const r of rows) { const [e, f, at, n] = r.split(' '); if (e !== 'e' || +f !== file) continue; const end = +at + +n; for (const t of last.keys()) if (Math.abs(t - at) < 65536) last.delete(t); last.set(end, 1); }
      for (let k = from; k <= to; k++) await Promise.all([...last.keys()].map(async t => { const u = names[Math.floor(t / z.piece) + k]; if (!u || got.has(u)) return; got.add(u); await keep(`/game-z/${u}.gz`, signal, priority).catch(() => got.delete(u)); }));
    }
    async function run(lv, signal) {
      const pack = await id(lv); if (!pack) return;
      const base = `/packs/${pack}/`, n = +(await (await fetch(base + 'index.tsv', { signal })).text()).split(' ', 2)[1];
      for (let k = 0; k < n; k++) if (!await shelve(`${base}${k}.br`, signal)) return;
      await music(lv, 0, 0, signal);
    }
    return {
      keep,
      want(list) { if (navigator.connection?.saveData) return; const lv = list.find(l => l && !done.has(l)); if (!lv || now) return;
        now = lv; stop = new AbortController(); const s = stop.signal;
        run(lv, s).then(() => { done.add(lv); }, () => { if (!s.aborted) done.add(lv); }).finally(() => { now = ''; }); },
      loading(lv) { if (now && now !== lv) stop.abort(); if (lv && tuned !== lv) { tuned = lv; music(lv, 0, 0, undefined, 'high').catch(() => {}); } },
      playing(lv) { if (lv && song !== lv && !navigator.connection?.saveData) { song = lv; music(lv, 0, 3).catch(() => {}); } },
    };
  })();
  let calm = 0;
  // Beacons (docs/debug.md): how long from the first picture to moving Max, and how each page ended. 2,060 of 2,101 visits that saw the game and did not
  // reach a minute said nothing more (2026-12-25/27). A page the system kills sends nothing either: its last state waits in storage for the next visit.
  const born = performance.now(), secs = () => Math.round((performance.now() - born) / 1000), LAST = 'mp.last'; let moved = false, skips = 0, at = '', ends = 0, saved = 0;
  let play = 0, deaths = 0, wasDead = false, presses = 0, tick = born, pics = -1, picAt = born, still = 0;
  const state = () => `${secs()} s play ${Math.round(play / 1000)} ${at} moved ${+moved} deaths ${deaths} still ${(still / 1000).toFixed(1)} keys ${presses} pics ${Math.max(0, pics)} skips ${skips}`;
  const store = v => { try { v ? localStorage.setItem(LAST, v) : localStorage.removeItem(LAST); } catch { /* no storage: a killed page stays unknown */ } };
  try { const v = localStorage.getItem(LAST); if (v) { store(''); MPCrash.tap(`died ${v}`.slice(0, 120)); } } catch { /* no storage */ }
  const end = () => { if (!at) return; store(''); saved = Infinity; if (ends++ < 2) MPCrash.tap(`end ${state()}`.slice(0, 120)); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) end(); else { saved = 0; tick = picAt = performance.now(); } }); addEventListener('pagehide', end);
  for (const e of ['keydown', 'pointerdown']) addEventListener(e, () => { presses++; }, { capture: true, passive: true });
  setInterval(() => {
    const s = window.MPFF?.read?.(); if (!s) return;
    const game = s.mode === MODE_GAME, up = !!(s.flags & F_LEVEL), now = performance.now();
    if (!document.hidden) {
      const n = window.RN_PACE?.shown || 0; if (n !== pics) { pics = n; picAt = now; } else if (game && up) still = Math.max(still, now - picAt);      // the longest still picture in a level
      if (game && (s.flags & 3) === 3) play += Math.min(1000, now - tick); tick = now;
      const d = game && !!(s.flags & F_DEAD); if (d && !wasDead) deaths++; wasDead = d;
      if (at && now - saved > 2000) { saved = now; store(state()); }
    }
    if (s.next) MPScreens.level = s.next;
    if (up && s.level) {
      if (last !== s.level) { last = s.level; const n = order[order.indexOf(last) + 1]; if (covers[n]) new Image().src = covers[n]; }   // the next chapter's page, ahead of its load
      MPScreens.level = last;
    }
    const id = MPScreens.level || last, loading = game && !up;
    if (loading) { show(id); ahead.loading(id); calm = 0; }
    else if (!calm) { calm = now; if (game && up) ahead.playing(s.level); }
    else if (now - calm > (game ? 4000 : 1500) && !document.hidden && !window.__mpCoop?.room) {
      let last_ = null; try { last_ = localStorage.getItem('mp.level'); } catch { /* no storage */ }
      if (s.mode === MODE_MENU) ahead.want(last_ ? [last_] : [INTRO, 'part0_level1']);
      else if (up && s.level) { if (s.level !== last_ && s.level !== INTRO && s.level !== 'tutorial') try { localStorage.setItem('mp.level', s.level); } catch { /* no storage */ } ahead.want([s.level === INTRO ? 'part0_level1' : order[order.indexOf(s.level) + 1]]); }
    }
    const art = loading && want === id && img.complete && img.naturalWidth > 0;
    load.classList.toggle('on', art);
    const showJoin = !joinGone && s.mode === MODE_MENU && !window.__mpCoop?.room;
    if (showJoin) {
      if (!joinAt) joinAt = now;
      if (now - joinAt >= 8500) { joinGone = true; join.classList.remove('on', 'fade'); }
      else {
        if (!join.firstChild) join.innerHTML = T('join');
        join.classList.add('on');
        join.classList.toggle('fade', now - joinAt >= 8000);
      }
    } else {
      join.classList.remove('on', 'fade');
    }
    const dead = game && up && !!(s.flags & F_DEAD) && !window.__mpCoop?.room;     // co-op has its own revive
    deadAt = dead ? deadAt || now : 0;
    const ask = dead && now - deadAt > 900;                                        // a finger still firing must not skip the fall
    if (retry.classList.toggle('on', ask) && !label.textContent) label.textContent = T('retry');
    if (loading) rode = false; else if (game && up && ((s.flags >> 8) & 15) === 1 && (s.control & 1)) rode = true;      // only until this load's first control
    const ride = game && up && !rode && !rushed && s.level === RIDE && !(s.flags & F_DEAD) && !(s.control & 1);
    if (loading) rushed = false;
    scene = window.__mpCoop?.room || window.MPFF.state?.state === 'running' || ((s.flags >> 8) & 15) !== 1 ? '' : s.mode === COMIC ? 'comic' : game && up && s.level === INTRO ? INTRO : ride ? RIDE : '';
    if (skip.classList.toggle('on', !!scene && !skipping) && !skip.firstChild) skip.append(key, T('skip'));
    at = `mode ${s.mode} ${s.level || '-'}`;
    if (!moved && game && (s.flags & 3) === 3 && ((s.flags >> 8) & 15) === 1 && (s.control & 1) && !document.body.classList.contains('launcher')) { moved = true; MPCrash.tap(`moves ${secs()} s ${s.level} skips ${skips}`); }
    document.getElementById('touch')?.classList.toggle('away', loading || dead || scene === INTRO);
  }, 80);
}
