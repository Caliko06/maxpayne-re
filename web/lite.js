// Page end of the single-worker engine: DOM input, audio output and OPFS stay on the page.
'use strict';
function createLite(report, memTry) {
  const scriptUrl = name => document.querySelector(`script[src$="${name}.js"]`)?.src || name + '.js';
  const workerUrl = new URL(scriptUrl('lite'));
  workerUrl.pathname = workerUrl.pathname.replace(/lite\.js$/, 'lite_worker.js');
  const worker = new Worker(workerUrl);
  let blank = null, live = null;               // a copy of the canvas before its transfer; the canvas a rebuild draws on
  let pending, hooks, gsValid = false, exclusive = false;
  // The worker's mirror of the guest words the page's modules read (web/lite_worker.js MIR): gamestate and its arrays, the jump
  // box, the coop camera and HUD data. Word 0 stays 0 so readers can use 0 as "no gamestate". Sized by the worker at 'ready'.
  let HEAPU32 = new Uint32Array(49), mir = null, owned = null, sent = null;
  let rxSent = 0, headSent = '', tailSent = 0;
  const M = {
    HEAPU32,
    HEAPU8: new Uint8Array(HEAPU32.buffer),
    _rn_gamestate_addr: () => gsValid ? 4 : 0,
    _rn_jump_box: () => mir ? mir.JB * 4 : 0,
    _rn_coop_cam: () => mir ? mir.CAM * 4 : 0,
    _rn_coop_hud_data: () => mir ? mir.HUD * 4 : 0,
    _rn_coop_box: () => mir ? mir.BOX * 4 : 0,
    _rn_menu_bridge: () => mir ? mir.MB * 4 : 0,
    _rn_prefetch_buf: () => mir ? mir.PRE * 4 : 0,
    _rn_prefetch_go: () => worker.postMessage({ type: 'prefetch', text: M.HEAPU8.slice(mir.PRE * 4, mir.PRE * 4 + 64) }),
    // web/coop.js writes the savegame to be staged through wasmMemory at the address given here: a buffer of its own on this engine.
    _rn_snap_buf: n => { M.wasmMemory = { buffer: new ArrayBuffer(n + 16) }; return 16; },
    _rn_snap_stage: (slot, n) => {
      const bytes = new Uint8Array(M.wasmMemory.buffer).slice(16, 16 + n);
      delete M.wasmMemory;
      worker.postMessage({ type: 'snap', slot, bytes }, [bytes.buffer]);
      return 0;
    },
    rnCoopFlush: () => coopFlush(),
    rnInput: {
      remote: true,
      push: e => sendInput('push', e),
      add: (word, n) => sendInput('add', word, n),
      cursor: (x, y) => sendInput('cursor', x, y),
      exclusive: () => exclusive,
    },
    rnSetSubs: on => worker.postMessage({ type: 'subtitle_toggle', on }),
  };
  const pace = window.RN_PACE = { worker: true, shown: 0, dropped: 0 };
  // CoopBox, page to game: the RX block goes with its sequence in one message, as soon as web/coop.js has written it.
  const coopFlush = () => {
    if (!mir) return;
    const b = mir.BOX, seq = HEAPU32[b + 6], head = HEAPU32.slice(b + 2, b + 5), key = head.join();
    if (seq & 1 || (seq === rxSent && key === headSent)) return;
    const msg = { type: 'coop_rx', head, ms: window.MP_DEVICE === 'desktop' ? 33 : 66 };
    if (seq !== rxSent) Object.assign(msg, { seq, rx: HEAPU32.slice(b + 470, b + 921), peer: HEAPU32.slice(b + 923, b + 925) });
    rxSent = seq; headSent = key;
    worker.postMessage(msg);
  };
  const mirrorInit = (layout, box, menu) => {
    mir = layout;
    HEAPU32 = M.HEAPU32 = new Uint32Array(layout.WORDS);
    M.HEAPU8 = new Uint8Array(HEAPU32.buffer);
    M.HEAPF32 = new Float32Array(HEAPU32.buffer);
    // Words the page writes (web/hint.js nav_req; web/ffwd.js the jump box's seq, cancel and line): sent back when they change.
    owned = [layout.GS + 337, layout.JB, layout.JB + 4];
    for (let w = layout.JB + 5; w < layout.CAM; w++) owned.push(w);
    // MenuBridge: the game writes cmd_head (3) and the command ring (16..31); subs (5) has its own message. The rest is the page's.
    for (let w = 2; w < layout.MB_WORDS; w++) if (w !== 3 && w !== 5 && (w < 16 || w > 31)) owned.push(layout.MB + w);
    HEAPU32.set(box, layout.BOX); HEAPU32.set(menu, layout.MB);
    rxSent = HEAPU32[layout.BOX + 6]; tailSent = HEAPU32[layout.MB + 4];
    headSent = HEAPU32.slice(layout.BOX + 2, layout.BOX + 5).join();
    sent = Uint32Array.from(owned, w => w >= layout.MB ? HEAPU32[w] : 0);
    setInterval(flushWrites, 50);
  };
  const ownedSet = () => new Set(owned);
  let ownedLookup = null;
  const flushWrites = () => {
    if (!mir || document.hidden) return;
    const writes = [], tail = HEAPU32[mir.MB + 4], answered = tail !== tailSent;
    tailSent = tail;
    coopFlush();
    for (let k = 0; k < owned.length; k++) {
      const v = HEAPU32[owned[k]];
      // The game flips its own toggles before the page answers: after a command the page's state goes back whole.
      if (v !== sent[k] || (answered && owned[k] >= mir.MB + 6 && owned[k] < mir.MB + 15)) { sent[k] = v; writes.push([owned[k], v]); }
    }
    if (writes.length) worker.postMessage({ type: 'mirror_write', writes });
  };
  // parts: [mirror word, Uint32Array, ...]; a page-owned word is never overwritten by the worker's copy.
  const mirrorApply = parts => {
    if (!mir) return;
    ownedLookup ||= ownedSet();
    for (let k = 0; k < parts.length; k += 2) {
      const at = parts[k], words = parts[k + 1];
      const navReq = mir.GS + 337;
      if ((at + words.length <= mir.JB || at >= mir.CAM) && (navReq < at || navReq >= at + words.length)) { HEAPU32.set(words, at); continue; }
      for (let i = 0; i < words.length; i++) if (!ownedLookup.has(at + i)) HEAPU32[at + i] = words[i];
    }
  };
  const sendInput = (op, ...values) => worker.postMessage({ type: 'input', op, values });
  const fail = message => {
    worker.terminate();
    if (pending) { const { reject } = pending; pending = null; reject(new Error(message)); }
    else report('STOP lite worker: ' + message);
  };
  const complete = value => {
    const p = pending;
    pending = null;
    p?.resolve(value);
  };
  const request = (data, transfer = []) => new Promise((resolve, reject) => {
    pending = { resolve, reject };
    try { worker.postMessage(data, transfer); }
    catch (e) { fail(e.message); }
  });

  worker.onerror = e => { e.preventDefault(); fail(e.message || 'worker script failed'); };
  worker.onmessage = ({ data }) => {
    switch (data.type) {
      case 'error': fail(data.message); break;
      case 'refused':
        memTry.push(data.mb);
        report(`[boot] memory: ${data.mb} MB refused (${data.why}), one size down`);
        break;
      case 'reserved': complete({ name: data.name, grow: data.grow || 0 }); break;
      case 'ready': mirrorInit(data.mirror, data.box, data.menu); complete(data.audioSize); break;
      case 'coop_tx':                       // tx_seq, then TX; words 6 and 470..920 of the box are the page's
        HEAPU32.set(data.words.subarray(2, 465), mir.BOX + 7);
        HEAPU32.set(data.words.subarray(916), mir.BOX + 921);
        HEAPU32[mir.BOX + 5] = data.words[0];
        break;
      case 'mirror': flushWrites(); mirrorApply(data.parts); break;
      case 'log': report(data.text); break;
      case 'print': hooks.print(data.text); break;
      case 'first': hooks.firstFrame(); break;
      case 'present':
        HEAPU32.set(data.state, 1);
        if (data.mirror) mirrorApply(data.mirror);
        gsValid = true;
        exclusive = data.exclusive;
        pace.shown++;
        break;
      case 'aspect':
        hooks.canvas.gameW = data.w; hooks.canvas.gameH = data.h;
        break;
      case 'screen_frame': window.RN_SCREEN_FRAME = data.frame; break;
      case 'fresh_canvas': {                // as web/gpu_worker.js: the new canvas shows the picture under the first one, which keeps size and input
        const c = blank.cloneNode(false);
        c.removeAttribute('id');
        c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none';
        live?.remove();
        hooks.canvas.before(c); live = c;
        hooks.canvas.style.opacity = '0';
        const o = c.transferControlToOffscreen();
        worker.postMessage({ type: 'canvas', canvas: o }, [o]);
        break;
      }
      case 'gpu_lost': MPResume.lost(data.stop, data.gl); break;
      case 'force_webgl2': try { sessionStorage.setItem('mp.forceWebGL2', '1'); } catch {} break;
      case 'subtitle': M.rnSub?.(...data.args); break;
      case 'subtitle_toggle': window.MPSubs?.set(data.on); break;
      case 'save_failed': hooks.saveFailed(data.what); break;
      case 'save':
        (M.rnSave || MPFiles.save)(data.method, data.rel, data.dir, data.body).then(
          () => worker.postMessage({ type: 'save_result', id: data.id }),
          e => worker.postMessage({ type: 'save_result', id: data.id, error: e.message }),
        );
        break;
    }
  };

  return {
    reserve: profiles => request({ type: 'reserve', profiles }),
    async boot({ canvas, wasm, filesUrl, env, images, video, print, saveFailed, firstFrame }) {
      hooks = { canvas, print, saveFailed, firstFrame };
      if (filesUrl) M.rnSave = (...a) => MPFiles.save(...a);         // web/coop.js reads the host's autosave on its way to storage
      const viewport = () => {
        const r = canvas.getBoundingClientRect();
        return { cssW: r.width, cssH: r.height, dpr: window.devicePixelRatio || 1, hidden: document.hidden };
      };
      const resize = () => worker.postMessage({ type: 'viewport', viewport: viewport() });
      blank = canvas.cloneNode(false);
      const channel = new MessageChannel(), offscreen = canvas.transferControlToOffscreen();
      const search = new URLSearchParams(location.search);
      try { if (sessionStorage.getItem('mp.forceWebGL2') === '1') search.set('gl', 'webgl2'); } catch {}
      const imagesToTransfer = images.map(([, bytes]) => bytes.buffer);
      const size = await request({
        type: 'boot', canvas: offscreen, env, filesUrl, args: ['/game'], images, wasm,
        audioPort: channel.port2, pageTimeOrigin: performance.timeOrigin, search: search.toString(),
        video, deviceKind: window.MP_DEVICE, viewport: viewport(), subs: !!window.MPSubs?.on,
        gpuUrl: scriptUrl('gpu'), inputUrl: scriptUrl('input'), engineUrl: (window.RN_V ? `out/${window.RN_V}/` : 'out/') + 'lite/maxpayne.js',   // tools/build_public.py: the engine's own folder
      }, [offscreen, channel.port2, ...imagesToTransfer]);
      if (typeof ResizeObserver === 'function') new ResizeObserver(resize).observe(canvas);
      else window.addEventListener('resize', resize);
      window.addEventListener('orientationchange', resize);
      window.visualViewport?.addEventListener('resize', resize);
      document.addEventListener('visibilitychange', resize);
      resize();
      if (search.get('gpulose') === '1') window.MPGpuLose = () => worker.postMessage({ type: 'lose' });
      window.MPDrain = ms => worker.postMessage({ type: 'drain', ms });
      window.RN_M = M;
      return { M, audio: { port: channel.port1, size } };
    },
  };
}
