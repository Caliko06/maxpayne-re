// On by default (?resume=0 off, ?resume=gl straight to WebGL 2; docs/debug.md): the GPU device died and web/gpu.js cannot rebuild it in place (the HD
// edition keeps no texture copies). The game's CPU state is still good: web/gpu.js swallows the packets (drain), the game writes
// its own autosave (S_AutoSaveGame, exe 0x417ba0: no HUD text, no save-limit use), the bytes are taken on their way to storage
// (Module.rnSave) and cross a page reload in sessionStorage. The new page boots them as slot 13, the way a co-op joiner boots the
// host's world (web/index.html joinSave), so none of the player's slots, 0 included, is written.
// A comic or the pause menu over a live game is closed first, then saved. While a level loads (and before the first one) there is no
// game to save: the page starts again by itself on that level, restart(). 18 of the 22 losses reported for the live build on 2026-12-24
// were of these two kinds. What is left (too many losses, no Module.rnSave) ends in the old stop: MPResume.lost -> stopAsBefore.
// Online co-op (docs/coop.md, GPU loss): this side leaves the room first (coop.js away: no host_end, so the partner plays on), and `back`
// tells the new page its room, role and level epoch, so it is in the room again before its engine starts. A host always comes back with
// its own world. So does a client in play; one with nothing to save takes the host's world, as an invite link does.
'use strict';
window.MPResume = (() => {
  const KEY = 'mp.resume', KEY_C = 'mp.resume.coop', KEY_N = 'mp.resume.n', WINDOW = 600000, MAX = 2, SAVE_MS = 3000, WAIT_MS = 1500, GPU_WAIT_MS = 150000, GL_AFTER_MS = 10000, AWAY_MS = 200;
  const mode = new URLSearchParams(location.search).get('resume') ?? '1';   // on by default; ?resume=0 = the old stop
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const get = k => { try { return JSON.parse(sessionStorage.getItem(k) || 'null'); } catch { return null; } };
  const pipe = async (u8, t) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(t)).arrayBuffer());
  const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  const steady = s => s && s.mode === 3 && (s.flags & 3) === 3 && ((s.flags >> 8) & 15) === 1;
  const SCENE_MS = 90000;                                   // the longest opening scene seen is about 50 s
  const SPEED = v => `!maxpayne_gamemode->gm_changeglobalgamespeed(${v}~ 0);`;
  let busy = false;
  // The level the player has had control in. One that opened from this page's own start and never gave control starts over: nothing is lost,
  // and the scene is seen. Waiting it out took 23 s on a fast machine and never ended inside SCENE_MS on a slow one.
  let played = '';
  if (mode && mode !== '0') setInterval(() => { const s = window.MPFF?.read?.(); if (steady(s) && s.control & 1) played = s.level; }, 100);
  const opening = s => !!s.level && played !== s.level && !(steady(s) && s.control & 1) && (MPResume.pick?.env?.RN_JUMP || '').includes(`gm_init(${s.level})`);

  // The game's autosave, caught before storage; null when it does not come. Whatever else the game writes meanwhile is stored as usual.
  async function capture(M) {
    const orig = M.rnSave;
    let timer = 0;
    const got = new Promise(ok => {
      timer = setTimeout(() => ok(null), SAVE_MS);
      M.rnSave = (method, rel, dir, body) => {
        if (!/(^|\/)savegame000\.mps$/i.test(rel)) return /(^|\/)registry\.tsv$/i.test(rel) ? Promise.resolve() : orig(method, rel, dir, body);
        if (method === 'PUT' && body?.length) ok(new Uint8Array(body));
        return Promise.resolve();
      };
    });
    // The thumbnail path is part of the message (web/coop.js snapTake: without it the host dies in DirectDrawError).
    window.MPFF.send(['x_modeswitch->S_AutoSaveGame(database\\levels\\autosave\\P0L1.jpg);'], SAVE_MS, true).catch(() => {});
    const bytes = await got;
    clearTimeout(timer);
    if (!bytes) M.rnSave = orig;
    return bytes;
  }

  // Chrome can refuse every adapter for a while after GPU process deaths, and the new page would find none. The save is already in
  // sessionStorage, so the player's own reload also continues from it. After a second GPU process kill Chrome 159 gave WebGL 2 at
  // once and no WebGPU adapter for over a minute (Air, 2026-12-22): past GL_AFTER_MS the resume takes WebGL 2. '' = none came.
  const usable = async gl => {
    // A page canvas, as the boot uses: an OffscreenCanvas still answered while Chrome refused the page's own (Air, 2026-12-22).
    if (gl) {
      let c = null;
      try {
        c = document.createElement('canvas').getContext('webgl2');
        return !!c && !c.isContextLost() && !!c.getParameter(c.VERSION);
      } catch { return false; }
      finally { try { c?.getExtension('WEBGL_lose_context')?.loseContext(); } catch {} }
    }
    return !!await navigator.gpu?.requestAdapter({ featureLevel: 'compatibility' }).catch(() => null);
  };
  // Do not burn the 150 s graphics timeout while the tab is hidden (iOS Safari / Android Firefox refuse WebGL2 contexts
  // while backgrounded; returning to the tab after 3 minutes must resume, not show a STOP).
  const waitVisible = () => !document.hidden ? Promise.resolve() : new Promise(ok => {
    const onVis = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', onVis); ok(); } };
    document.addEventListener('visibilitychange', onVis);
  });
  async function graphicsBack(gl) {
    let waited = 0, noted = false;
    while (waited < GPU_WAIT_MS) {
      if (document.hidden) {
        if (!noted) {
          noted = true;
          line('[boot] resume: tab hidden, waiting to resume when visible', 'dim');
          pageNote(T('Your place is saved. Waiting for the browser to give graphics back; reloading the page continues from here'), GPU_WAIT_MS);
        }
        await waitVisible();
        await sleep(300);
      }
      if (await usable(gl)) return gl ? 'webgl2' : 'webgpu';
      if (!gl && waited >= GL_AFTER_MS && await usable(true)) return 'webgl2';
      if (!noted && waited >= 2000) {
        noted = true;
        line('[boot] resume: the browser gives no graphics adapter yet, waiting', 'dim');
        pageNote(T('Your place is saved. Waiting for the browser to give graphics back; reloading the page continues from here'), GPU_WAIT_MS);
      }
      await sleep(2000);
      if (!document.hidden) waited += 2000;
    }
    return '';
  }

  // The pick that brings the player back when there is no game to save. A level that was loading starts as a chapter, on the difficulty in
  // play; a dead player or a save that was loading: the last save; before any level: the same start again.
  const DIFFICULTY = ['', 'normal', 'nightmare', 'hell', 'timedmode'], DEAD = 4;
  async function again(s, online) {
    const old = MPResume.pick || {}, was = old.env?.RN_JUMP || '', lv = s?.next || (s?.flags & DEAD ? '' : s?.level);
    let jump = was;                                          // everything else the player chose stays as it is
    if (lv) {
      const d = DIFFICULTY[s.difficulty];
      jump = (d && d !== 'normal' ? `maxpayne_gamemode->gm_setgamelevel(${d});|` : '') + MPLaunch.apply({ mode: 'chapter', level: lv }).env.RN_JUMP;
      if (!online && !was.includes('@skipcomic')) jump = jump.replace('|!@skipcomic', '');       // its opening comic was not seen yet
    } else if (s?.mode === 3 && (!/s_loadgame/i.test(was) || /S_LoadGame\(13\)/.test(was)) && (await MPLaunch.saves()).length) jump = MPLaunch.apply({ mode: 'continue' }).env.RN_JUMP;
    // Online the partner is in play already. The skip goes before the loadout lines: they wait for control, which waits for the comic's end.
    if (online && /gm_init/.test(jump) && !jump.includes('@skipcomic')) jump = jump.replace(/s_modeswitch\(game\);/, '$&|!@skipcomic');
    const cheats = /(^|\|)(@cheats:\d+)/.exec(was)?.[2];
    if (cheats && jump !== was) jump += '|' + cheats;
    const env = { ...old.env, RN_JUMP: jump, RN_LEVELHINT: lv || old.env?.RN_LEVELHINT };
    for (const k in env) if (!env[k]) delete env[k];
    return { ...old, env, ff: null, note: undefined, controls: undefined };   // controls: in the registry already
  }
  async function restart(s, stop, past, at, gl, co) {
    const next = await again(s, !!co), rejoin = co?.role === 'client' && !!co.level;
    if (co && !rejoin) {
      const lv = s?.next || (s?.flags & DEAD ? '' : s?.level) || '';
      // The partner loads the level again only when it is not the one it was last told about; '' = the last save, coop.js counts it when it is up.
      keepRoom(lv === co.level ? co : { ...co, level: lv, epoch: co.epoch + (lv ? 1 : 0) }, at);
    } else if (co) keepRoom(co, at);
    // Out of graphics memory, a WebGL 2 loss or a second loss: the same start would die the same way, so one size lighter (not over ?profile=).
    const r = ratchetRead(), smaller = /memory|CreateCommittedResource/i.test(stop) || gl || past.length ? PROFILES[r?.cur]?.next : '';
    ratchetWrite({ ...r, armed: false, ...(smaller ? { floor: smaller } : {}) });
    if (rejoin) { sessionStorage.removeItem('mp.pick'); sessionStorage.setItem('mp.autojoin', co.room); }
    else sessionStorage.setItem('mp.pick', JSON.stringify(smaller ? { ...next, profile: null } : next));
    sessionStorage.setItem(KEY_N, JSON.stringify([...past, at]));
    line(`[boot] resume: nothing to save yet (mode ${s?.mode}, ${s?.next || s?.level || 'no level'}), ${rejoin ? 'joining the partner again' : 'starting there again'}${smaller ? ', at most ' + smaller : ''}`, 'dim');
    pageNote(T('The graphics driver restarted. Saving your place…'), 20000);
    await sleep(WAIT_MS);
    const glDriverBug = /glTexStorage2D|GL_BGRA8|GL_INVALID_|CreateTexture/i.test(stop);
    const back = await graphicsBack(gl || past.length > 0 || glDriverBug);
    if (back === 'webgl2' && !gl) sessionStorage.setItem('mp.forceWebGL2', '1');
    if (!back) return line(stop);                       // the pick stays for the player's own reload
    setPhase(PHASE.RELOADING);
    location.reload();
  }

  // The address of an invite link, whatever this page was opened with: ?level= and ?coop_role= would win over the way back.
  function keepRoom(co, at) {
    sessionStorage.setItem(KEY_C, JSON.stringify({ ...co, at }));
    const u = new URL(location.href);
    u.searchParams.set('coop', co.room); u.searchParams.delete('level'); u.searchParams.delete('coop_role');
    history.replaceState(history.state, '', u);
  }

  async function lost(stop, gl = !!navigator.gpu_js) {        // gl: the engine draws on WebGL 2 (lite: its worker says so)
    if (busy) return;
    busy = true;
    globalThis.MPCrash?.tap(`gpu lost ${String(stop).replace(/^STOP webgpu: device lost: /, '').replace(/[\u0000-\u001f]+/g, ' ').slice(0, 100)}`);   // the losses that come back send no crash report
    const t0 = performance.now(), at = Date.now();
    const stopAsBefore = why => {
      line(`[boot] resume: not possible, ${why}`, 'dim');
      if (!gl) try { sessionStorage.setItem('mp.forceWebGL2', '1'); } catch { /* storage off */ }
      line(stop);
    };
    try {
      const M = window.RN_M, c = window.__mpCoop;
      const past = (get(KEY_N) || []).filter(t => at - t < WINDOW);
      if (appFsm.phase === PHASE.RELOADING || appFsm.phase === PHASE.FAILED) return;
      if (past.length >= MAX) return stopAsBefore(`${past.length} resumes in ${WINDOW / 60000} minutes`);
      if (appFsm.phase !== PHASE.PLAYING) return await restart(null, stop, past, at, gl, null);
      // Out of the room before anything else: the engine lets go of the partner's stand-in and of the enemies a client holds still (they
      // would go into the save), and the partner has HOST_GONE_MS (coop.js) from here.
      const co = c?.room && c.away ? c.away() : null;
      // A scene (no player control) cannot be saved, and it is where most losses fell (20 of 30 reports, 2026-12-23: the level's opening
      // scene). The game runs on without a picture: wait for the scene's end, then save.
      let s = window.MPFF?.read?.();
      const live = s => s?.health > 0 && s.mode > 0 && !(s.flags & DEAD);
      if (!live(s) || opening(s)) return await restart(s, stop, past, at, gl, co);
      const noSave = why => {                                 // the host's world for a client, else the last save (again(): as a dead player)
        line(`[boot] resume: ${why}, back to the last save`, 'dim');
        return restart(co?.role === 'client' && co.level ? s : { ...s, mode: 3, next: '', flags: s.flags | DEAD }, stop, past, at, gl, co);
      };
      if (typeof M?.rnSave !== 'function') return await noSave('saves go to the server');
      if (typeof CompressionStream !== 'function') return await noSave('no CompressionStream');
      if (live(s) && !(steady(s) && s.control & 1)) {
        line(`[boot] resume: ${{ 1: 'the menu', 2: 'a comic' }[s.mode] || 'a scene'} is up, saving when it ends`, 'dim');
        pageNote(T('The graphics driver restarted. Saving your place…'), SCENE_MS);
        window.MPDrain?.(SCENE_MS);
        if (s.mode === 1) window.MPFF.send(['x_modeswitch->s_modeswitch(game);'], 10000, true).catch(() => {});
        const asked = new Set([1]);
        for (const end = Date.now() + SCENE_MS; Date.now() < end && live(s) && !(steady(s) && s.control & 1); s = window.MPFF.read()) {
          // Nobody sees or hears it: the scene runs at the speed of the F key (web/ffwd.js), so the player waits a quarter of it.
          const ask = s.mode === 2 ? '!@skipcomic' : s.mode === 3 && s.control !== 1 ? SPEED(4) : '';
          if (ask && !asked.has(s.mode)) { asked.add(s.mode); window.MPFF.send([ask], SCENE_MS, true).catch(() => {}); }
          await sleep(50);
        }
        if (asked.has(3)) await window.MPFF.send([SPEED(1)], 5000, true).catch(() => {});
        s = window.MPFF.read();
        window.MPDrain?.(6000);                               // from here as for any loss: the save, then the game stands still
      }
      if (!steady(s) || !(s.control & 1) || !(s.health > 0)) return await noSave(`no save here (mode ${s?.mode}, control ${s?.control}, health ${s?.health})`);
      pageNote(T('The graphics driver restarted. Saving your place…'), 20000);
      if (co) await sleep(AWAY_MS);
      const save = await capture(M);
      if (!save) return await noSave('the game wrote no save');
      const saveMs = Math.round(performance.now() - t0);
      const old = MPResume.pick || {};
      const pick = { ...old, resume: s.level, ff: undefined, note: undefined,
        controls: undefined,                             // in the registry already; writing them again kills the blob: URL the engine reads it from
        env: { ...old.env, RN_JUMP: 'x_modeswitch->S_LoadGame(13);|x_modeswitch->s_modeswitch(game);', RN_LEVELHINT: s.level } };
      const text = b64(await pipe(save, new CompressionStream('deflate-raw')));
      // Second loss in the window, deterministic Dawn GLES texture bug, or ?resume=gl: WebGL 2 from here on.
      const toGl = gl || mode === 'gl' || past.length > 0 || /glTexStorage2D|GL_BGRA8|GL_INVALID_|CreateTexture/i.test(stop);
      try { sessionStorage.setItem(KEY, JSON.stringify({ at, level: s.level, pos: s.pos, pick, save: text })); }
      catch { return await noSave('save too large for sessionStorage'); }
      if (co) keepRoom(s.level === co.level ? co : { ...co, level: s.level, epoch: co.epoch + 1 }, at);
      sessionStorage.setItem(KEY_N, JSON.stringify([...past, at]));
      line(`[boot] resume: ${s.level} at ${s.pos.map(x => x.toFixed(1))}, ${save.length} B saved in ${saveMs} ms (${text.length} chars), reloading`, 'dim');
      const r = ratchetRead(); if (r?.armed) ratchetWrite({ ...r, armed: false });   // a GPU loss is not a memory strike
      await sleep(Math.max(0, WAIT_MS - (performance.now() - t0)));                   // the driver and the GPU process come back
      const back = await graphicsBack(toGl);
      if (back === 'webgl2' && !gl) sessionStorage.setItem('mp.forceWebGL2', '1');
      if (!back) return line(stop);                                // the save stays for the player's own reload
      setPhase(PHASE.RELOADING);
      location.reload();
    } catch (e) { try { sessionStorage.removeItem(KEY); sessionStorage.removeItem(KEY_C); } catch { /* storage off */ } stopAsBefore(e?.message || String(e)); }
  }

  // Boot side. The entry leaves the storage once this page has an adapter (taken), so a page that dies while resuming comes back to
  // the launcher, and one the browser refuses graphics keeps the save: noAdapter waits and reloads, for ENTRY_MS after the loss.
  const ENTRY_MS = 600000, stored = mode && mode !== '0' ? get(KEY) : null, entry = stored && Date.now() - stored.at < ENTRY_MS ? stored : null;
  const taken = () => { try { sessionStorage.removeItem(KEY); sessionStorage.removeItem(KEY_C); } catch { /* storage off */ } };
  // The room of the loss, for coop.js and the join gate. own: this page brings its own world (a save or a start); else it joins the host's.
  const back = (() => {
    const b = mode && mode !== '0' ? get(KEY_C) : null;
    if (!b || Date.now() - b.at >= ENTRY_MS || new URLSearchParams(location.search).get('coop') !== b.room) return null;
    const own = !!entry || !!get('mp.pick');
    return own || b.role === 'client' && b.level ? { ...b, own } : null;
  })();
  if (!entry) taken();
  async function noAdapter() {
    const gl = sessionStorage.getItem('mp.forceWebGL2') === '1';
    line('[boot] resume: no graphics adapter in the new page, the save is kept', 'dim');
    entry.tries = (entry.tries || 0) + 1;                      // reloads of this one save: each waits longer
    sessionStorage.setItem(KEY, JSON.stringify(entry));
    await sleep(Math.min(20000, 1000 * 2 ** entry.tries));
    const back = await graphicsBack(gl);
    if (!back) return false;
    if (back === 'webgl2') sessionStorage.setItem('mp.forceWebGL2', '1');
    location.reload();
    return true;
  }
  const bytes = () => pipe(Uint8Array.from(atob(entry.save), c => c.charCodeAt(0)), new DecompressionStream('deflate-raw'));

  // The level is back, after 20 s or more of waiting and with no mouse capture: the game holds on its own pause until the first input.
  async function arrived(tap, pauseKey) {
    if (!entry) return;
    for (const end = Date.now() + 180000; ; await sleep(50)) {
      const s = window.MPFF?.read?.();
      if (steady(s) && s.level === entry.level && (s.control & 1)) {
        globalThis.MPCrash?.tap(`gpu back ${((Date.now() - entry.at) / 1000).toFixed(1)} s`);
        line(`[boot] resume: playing again ${((Date.now() - entry.at) / 1000).toFixed(1)} s after the loss, ${s.level} at ${s.pos.map(x => x.toFixed(1))}`, 'dim');
        break;
      }
      if (Date.now() > end) return line('[boot] resume: the level did not come back in 180 s', 'dim');
    }
    if (!back) await tap(pauseKey);                          // online the partner is waiting: the game goes on
    pageNote(T('Back where you were. Click to continue'), back ? 6000 : 600000);
    const go = () => {
      removeEventListener('pointerdown', go, true); removeEventListener('keydown', go, true);
      pageNote('', 1); if (!back) tap(pauseKey);
    };
    addEventListener('pointerdown', go, true); addEventListener('keydown', go, true);
  }
  return { on: !!mode && mode !== '0', entry, back, bytes, taken, noAdapter, lost, arrived, pick: null };
})();
