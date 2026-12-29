// Open the page and be where you were: the running game is kept in the browser's storage (web/store.js) and wakes from there, at its
// frame (host/moment.c op 6, born_boot), in about 0.15 s. No start-up, menu or level load.
// Waking has no order of steps: early() starts the world's read and the engine's compile as the page's first script, draw() the renderer
// at the canvas, start() the engine. The first picture then waits, frozen, for the player's click (hold, web/index.html).
// A slow PC needs 3 to 15 s for the 250 MB or more of a world and its engine. It sees its own last picture (localStorage mp.born.pic, kept with each save)
// and the button with the page's first paint (show), and a click made before the world is there counts.
// localStorage mp.born: what the page must know before it has read any file; the world has the same note (head.page), since the browser
// writes localStorage seconds late and a crash can lose it (find). ?born=0 leaves it all out, ?born=1 wakes without the wait.
'use strict';
window.MPBorn = (() => {
  const PIC = 'mp.born.pic', STALL = 20, OUT = window.RN_V ? `out/${window.RN_V}/` : 'out/', BUILD = (window.RN_V || '') + (window.MP_SIMD ? '' : '/scalar'), KEY = 'mp.born', q = new URLSearchParams(location.search), here = document.currentScript?.src || 'born.js', ask = q.get('born');
  const engineUrls = () => [window.MP_WASM_OUT + 'maxpayne.wasm', window.MP_WASM_OUT + 'maxpayne.deferred.wasm', OUT + 'maxpayne.warm.bin'].map(u => new URL(u, location.href).href);
  const get = (s, k) => { try { return s.getItem(k); } catch { return null; } };
  // Fetch the visitor's language file right away (shared with web/index.html) so a non-English seed wake carries RN_MENU and localizes the gate.
  window.MP_MENU = null;
  window.MP_MENU_P = window.MP_LANG && window.MP_LANG !== 'en'
    ? fetch(`menu_${window.MP_LANG}.json`, { signal: AbortSignal.timeout?.(15000) }).then(r => r.ok ? r.json() : null)
      .then(j => { if (j) { window.MP_PAGE = j.page; delete j.page; window.MP_MENU = j; } return window.MP_MENU; }).catch(() => null)
    : Promise.resolve(null);
  const GATE_W = { en: ['Play', 'Menu', 'Starting…'], es: ['Jugar', 'Menú', 'Iniciando…'], pt: ['Jogar', 'Menu', 'Iniciando…'], de: ['Spielen', 'Menü', 'Startet…'], ru: ['Играть', 'Меню', 'Запуск…'], pl: ['Graj', 'Menu', 'Uruchamianie…'], fr: ['Jouer', 'Menu', 'Démarrage…'], it: ['Gioca', 'Menu', 'Avvio…'], nl: ['Spelen', 'Menu', 'Starten…'], tr: ['Oyna', 'Menü', 'Başlatılıyor…'], cs: ['Hrát', 'Menu', 'Spouštění…'], uk: ['Грати', 'Меню', 'Запуск…'] };
  const phone = window.MP_DEVICE === 'phone';
  // Any other wish in the address or from the page before this one goes first: a level, an invite, a pick, a resume after a GPU loss.
  const other = window.MP_LITE || (window.MP_DEVICE !== 'desktop' && !phone) || ['level', 'coop', 'launcher', 'state', 'go', 'env', 'gpu'].some(k => q.has(k)) || ['mp.pick', 'mp.resume', 'mp.born.no'].some(k => get(sessionStorage, k));
  let L = null, ended = false, seedUrl = '';
  if (ask !== '0' && (ask === '1' || !other)) try { L = JSON.parse(get(localStorage, KEY)); } catch { /* the usual start */ }
  const bad = L?.bad || 0, note = !phone && !!L?.mb && L.build === BUILD; if (phone || !L?.mb || L.build !== BUILD) L = null;        // a world is of one engine; phones use only the shipped seed
  // A first visitor wakes in a world the package brings (window.RN_SEED on desktop, window.RN_SEED_PHONE on phones: tools/firstframe_seed.mjs),
  // in any shipped language (host/cheats.c menulang_born_apply patches menu/HUD/stringtable/fonts from RN_MENU) and without OPFS.
  // Everyone else, and whatever fails later, gets the usual start. ?seed=1 asks for it, ?seed=0 leaves it out.
  const G = phone ? window.RN_SEED_PHONE : window.RN_SEED, wantSeed = q.get('seed') ?? (G?.on ? '1' : '0');
  const newHere = () => { try { return !Object.keys(localStorage).some(k => /^mp/.test(k) && !/^mp\.born/.test(k)); } catch { return false; } };
  const okDesktop = !phone && navigator.gpu && (navigator.deviceMemory || 8) > 4 && !/Firefox/.test(navigator.userAgent);
  const okPhone = phone;
  if (!L && !bad && !other && ask !== '0' && wantSeed !== '0' && G?.build === BUILD && crossOriginIsolated && (okDesktop || okPhone) &&
    !q.has('profile') && !get(sessionStorage, 'mp.ratchet.v1') && (q.get('seed') === '1' || newHere())) { L = G; seedUrl = new URL(G.seed, location.href).href; }
  // The browser ended this tab's last start with no word (web/index.html ratchet: armed, no pagehide): a world of 1 GB woke again at each of
  // Safari's own reloads, 122 times in 100 minutes on one Mac (2026-12-27). The usual start has smaller sizes to step down to.
  const died = (() => { try { const r = JSON.parse(get(sessionStorage, 'mp.ratchet.v1')); return !!r && (r.strikes > 0 || r.armed && Date.now() - (r.at || 0) <= 90000); } catch { return false; } })();
  if (L && died && ask !== '1') { L = null; console.log('born: the last start of this tab died, the usual start'); }
  if (L && !seedUrl && (L.lang || '') !== (get(localStorage, 'mp.lang') || '')) L = null;                   // a saved world whose menus speak another language: the usual start
  // A world that stops the game each time it wakes: after it went on twice with no save since, the usual start (release() counts, save() clears).
  const TRY = 'mp.born.try', tries = +get(localStorage, TRY) || 0;
  if (L && tries >= 2 && ask !== '1') { L = null; try { localStorage.setItem(TRY, '0'); } catch { /* no storage */ } }
  const why = get(sessionStorage, 'mp.born.no'); if (why?.startsWith('failed')) console.log('born: ' + why);
  if (!L) try { sessionStorage.removeItem('mp.born.no'); } catch { /* no storage */ }
  const again = page => { try { localStorage.setItem(KEY, JSON.stringify(page)); } catch { return; } location.reload(); };
  const find = async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born');
    const all = await Promise.all(['head0', 'head1'].map(async n => { try { return JSON.parse(await (await (await d.getFileHandle(n)).getFile()).slice(8).text()); } catch { return null; } }));
    const o = all.filter(Boolean).sort((a, b) => b.seq - a.seq)[0];
    if (o?.page && o.page.build === BUILD && o.page.when > bad && !B.memory && performance.now() < 3000) again(o.page);
  };
  if (!L && !note && !why && ask !== '0' && !other && !phone) find().catch(() => { /* nothing kept */ });
  const canSave = !phone && !!navigator.storage?.getDirectory;
  const ch = new MessageChannel();                       // web/store.js <-> the renderer
  // The game's thread reads the list of file pieces with a blocking request on its first file (host/files.c web_files): with the list in the
  // browser's cache that is one short question to the host, not 128 KB behind the next level's download (1.3 s without a picture at 20 Mbit).
  // A world that wakes in another language rebuilds its letters from x_english.ras (host/cheats.c menulang_born_apply): the same pieces a usual start
  // reads, plus the archive's end. Asked for now, they are in the browser's cache by then; asked for by the game, one at a time behind the next level's
  // download, the picture stood still 4.2 to 4.5 s after the first control (Polish, 20 Mbit; 68 ms on a fast link).
  if (L) fetch('/game-z.json').then(r => r.json()).then(z => {
    const F = 'game/x_english.ras', all = z.files?.[F] || []; if (window.MP_LANG === 'en' || !all.length) return;
    const want = new Set([...(z.boot || []).filter(([f]) => f === F).map(([, n]) => n), ...all.slice(-3)]);
    return Promise.all([...want].map(n => fetch('/game-z/' + n + '.gz').then(x => x.arrayBuffer())));
  }).catch(() => { /* a host without pieces */ });
  // Bytes of the world, the renderer's copy and the engine, as they are read: the bar, and the sign of life (beat).
  let beat = 0, got = 0; const need = L?.bytes || 370e6;
  let sawIt = () => {}, store = null; const asked = new Map(); let seq = 0;
  const B = {
    on: !!L, seed: seedUrl, head: L, tl: [], first: null, packet: null, log: [], say: s => B.log.push([0, s]), print: s => B.log.push([1, s]), keepPort: ch.port1,
    mark: n => { if (L) { beat = 0; B.tl.push(n + ' ' + performance.now().toFixed(0)); } },
    read(n) { beat = 0; got += n; document.getElementById('borngate')?.style.setProperty('--p', Math.min(.97, got / need).toFixed(3)); },
    // The usual start, once: nothing the world does may keep the player out.
    leave(why) { if (ended) return; ended = true; if (why) console.log('born: left, ' + why + ' | ' + B.tl.join(', ') + ' | ' + B.log.map(x => x[1]).join(' / ').slice(0, 900)); try { if (why) localStorage.setItem(KEY, JSON.stringify({ bad: Date.now() })); sessionStorage.setItem('mp.born.no', why || '1'); } catch { /* no storage */ }
      window.MPCrash?.funnel('left', 'reload: born ' + (why || 'menu') + ' at ' + performance.now().toFixed(0) + ' ms, ' + B.tl.at(-1)); location.reload(); },      // our own reload is not a player who left
    disk(m, move) {
      if (!store) {
        store = new Worker(new URL('store.js', here));
        store.onmessage = ({ data: r }) => { if (r.op === 'still') B.still?.(); else if (r.op === 'saved') { const [ok, no] = asked.get(r.id); asked.delete(r.id); r.error ? no(new Error(r.error)) : ok(r.r); } else if (r.op === 'read') B.read(r.n); else if (r.op === 'pic') try { localStorage.setItem(PIC, r.url); } catch { /* no room: the gate stands on black */ } else if (r.op === 'loaded') { B.at = r.at; B.seq = r.seq; B.mark('world'); if (seedUrl && !canSave) { store.terminate(); store = null; } B.up(); } else if (r.op === 'other') again(r.page); else B.down?.(new Error(r.error)); };
        store.onerror = e => { B.down?.(new Error(e.message)); for (const [, no] of asked.values()) no(new Error(e.message)); asked.clear(); };
      }
      store.postMessage(m.op === 'start' ? { ...m, build: BUILD, scalar: !window.MP_SIMD } : m, move || []);
    },
    early() {
      B.mark('page');
      const ultraAndroid = phone && (navigator.deviceMemory || 0) > 0 && navigator.deviceMemory <= 4 && /Android/.test(navigator.userAgent);
      window.MP_VIDEO = ultraAndroid ? { up: 'bilinear', sharp: 0, aniso: 1, fps: 30, gamma: 1, hidpi: false } : L.video;
      const memory = B.memory = new WebAssembly.Memory({ initial: L.mb * 16, maximum: L.mb * 16, shared: true });
      B.loaded = new Promise((ok, no) => { B.up = ok; B.down = no; });
      B.disk({ op: 'start', load: true, seed: seedUrl || undefined, memory, box: L.moment, gs: L.gs, port: ch.port2 }, [ch.port2]);
      // Its own workers read the engine, compile it, and then its frame's functions (web/warm.js): they never wait for this thread.
      const N = seedUrl ? 0 : 4, ws = Array.from({ length: N }, () => new Worker(new URL('warm.js', here))), ports = [];
      for (let k = 1; k < N; k++) { const c = new MessageChannel(); ports.push(c.port1); ws[k].postMessage({ from: c.port2, k, n: N }, [c.port2]); }
      let left = N, ran = 0;
      const stopWarm = () => { for (const w of ws) w.terminate(); };
      const comp = async u => { const r = await fetch(u, { credentials: 'same-origin' }); if (!r.ok) throw new Error(u + ': HTTP ' + r.status); return WebAssembly.compileStreaming ? WebAssembly.compileStreaming(r) : WebAssembly.compile(await r.arrayBuffer()); };
      if (seedUrl) B.wasm = Promise.all(['maxpayne.wasm', 'maxpayne.deferred.wasm'].map(n => comp(window.MP_WASM_OUT + n))).then(m => { B.mark('engine compiled'); return m; });      // a first visit has no engine on disk
      else B.wasm = new Promise((ok, no) => {
        for (const w of ws) { w.onerror = e => { stopWarm(); no(new Error(e.message)); }; w.onmessage = ({ data: m }) => { if (m.read) B.read(m.read); else if (m.modules) { B.mark('engine compiled'); ok(m.modules); } else if (m.error) { stopWarm(); no(new Error(m.error)); } else { ran += m.ran; w.terminate(); if (!--left) B.mark(ran + ' functions warm'); } }; }
      });
      ws[0]?.postMessage({ to: ports, k: 0, n: N, urls: window.MP_SIMD ? null : engineUrls() }, ports);
      const no = e => B.leave('failed: ' + (e?.message || e));
      B.loaded.catch(no); B.wasm.catch(no);
      // Given up only when nothing has moved for STALL s of a visible page: until 2026-12-27 it was 8 s from the start, whatever the disk, and 162 of 551
      // visits on a PC (51 of 94 with 4 cores) threw the half-read world away, loaded the page again and began at zero.
      const dog = setInterval(() => { if (B.glassAt || ended) return clearInterval(dog); if (!document.hidden && ++beat > STALL) no(`nothing moved for ${STALL} s after ${B.tl.at(-1)}`); }, 1000);
    },
    // The gate, before any script of the page's body: last picture, place, button. taken resolves with the player's click or key.
    show() {
      const el = document.getElementById('borngate'), go = el.querySelector('.go'), menu = el.querySelector('.menu'), w = L.words || {}, pic = get(localStorage, PIC);
      const gw = GATE_W[window.MP_LANG] || GATE_W.en;
      if (pic?.startsWith('data:image/jpeg')) { const i = new Image(); i.className = 'pic'; i.alt = ''; i.src = pic; el.prepend(i); }
      el.querySelector('.bornwhere').textContent = w.where || ''; go.textContent = w.go || (seedUrl ? gw[0] : 'Continue'); menu.textContent = w.menu || gw[1];
      el.className = 'waking'; el.hidden = false; go.focus({ preventScroll: true }); B.mark('gate'); B.gateAt = Math.round(performance.now());
      B.taken = new Promise(ok => {
        const take = e => {
          if (e.target.closest?.('.menu') && e.type === 'click') return B.leave('');
          if (e.type === 'keydown') { if (e.metaKey || e.ctrlKey || e.altKey || !/^(Enter| )$/.test(e.key) || e.target === menu) return; e.preventDefault(); e.stopPropagation(); }
          el.removeEventListener('click', take); removeEventListener('keydown', take, true); el.classList.add('taken'); go.textContent = w.wait || gw[2] || go.textContent; go.setAttribute('aria-busy', 'true');
          if (phone && document.documentElement.requestFullscreen && !document.fullscreenElement)
            document.documentElement.requestFullscreen({ navigationUI: 'hide' }).then(() => screen.orientation?.lock?.('landscape')).catch(() => {});
          ok();
          menu.addEventListener('click', () => B.leave(''));
        };
        el.addEventListener('click', take); addEventListener('keydown', take, true);
      });
    },
    // The renderer, as soon as there is a canvas.
    draw(canvas) {
      const memory = B.memory;
      const b = memory.buffer, M = { wasmMemory: memory, HEAPU8: new Uint8Array(b), HEAP32: new Int32Array(b), HEAPU32: new Uint32Array(b), HEAPF32: new Float32Array(b), _rn_gpu_mailbox: () => L.box, _rn_gamestate_addr: () => L.gs, _rn_coop_cam: () => L.cam, _rn_input_ring: () => L.ring, _rn_mid_band: () => L.band };
      B.gpu = startGpuWorker(M, canvas, s => B.say(s), () => { B.seen = true; B.first?.(); }, (...a) => B.packet?.(...a), new Promise(ok => { B.go = ok; }))
        .catch(e => { B.leave('failed: ' + (e?.message || e)); return new Promise(() => {}); });
      B.mark('all started');
    },
    // The engine, beside the rest of the page: its workers load while its two halves compile, and no thread runs before both are there.
    start() {
      B.mark('engine script');
      MPWorkers(B.memory, L.pool, s => B.say(s));
      const maxSabBytes = (phone || L.profile === 'compact' || L.profile === 'ultralite' || L.profile === 'low') ? 0 : (48 << 20);
      B.engine = MaxPayne({
        arguments: ['/game'], rnPool: L.pool, wasmMemory: B.memory,
        instantiateWasm: (imports, ok) => {
          Promise.all([B.wasm, B.loaded, window.MP_MENU_P]).then(([[mod, deferred]]) => __rnSplitMainInstantiate(mod, imports, { primaryUrl: window.MP_WASM_OUT + 'maxpayne.wasm', maxSabBytes, preload: 'eager', modules: { deferred },
            onEvent: (ev, d) => { if (ev === 'placeholder-hit') B.say(`[boot] split cold call ${d.slot} held the ${d.thread} thread ${d.ms} ms`); } }))
            .then(r => { B.mark('instance'); ok(r.instance, r.module); }).catch(e => B.leave('failed: ' + (e?.message || e)));
          return {};
        },
        rnSave: L.opfs ? (...a) => MPFiles.save(...a) : undefined, rnSaveFailed: w => B.saveFailed?.(w),
        print: s => B.print(s), printErr: s => B.say(s), onAbort: w => B.print('STOP wasm abort: ' + w),
        preRun: [m => {
          Object.assign(m.ENV, L.env, { RN_BORN: B.at, RN_BORN_HOLD: ask === '1' ? '0' : '1' });
          if (window.MP_MENU) m.ENV.RN_MENU = Object.entries(window.MP_MENU).map(e => e.join('\t')).join('\n');
          else delete m.ENV.RN_MENU;
        }],
      }).then(M => { B.mark('engine'); B.M = M; if (M._rn_gpu_mailbox() >>> 0 !== L.box) throw new Error('the world is of another engine'); B.go(); return M; });
      B.engine.catch(e => B.leave('failed: ' + (e?.message || e)));
    },
    // The page has caught up: its log, its files, its input take over.
    async ready({ print, printErr, saveFailed, filesUrl }) {
      const M = await B.engine;
      Object.assign(B, { print, say: printErr, saveFailed });
      for (const [f, s] of B.log.splice(0)) (f ? print : printErr)(s);
      const p = M._rn_files_slot(), n = new TextEncoder().encode(filesUrl || ''); M.HEAPU8.set(n, p + 4); M.HEAPU8[p + 4 + n.length] = 0;
      Atomics.store(M.HEAP32, p >> 2, 1); Atomics.notify(M.HEAP32, p >> 2); B.mark('files');
      return M;
    },
    attach(M, say, first, packet) { Object.assign(B, { first, packet }); if (B.seen) first(); return B.gpu; },
    drawn: L ? new Promise(ok => { sawIt = ok; }) : null,       // never by a clock: a click made early lets the game go on only behind its own picture
    // The graphics card has finished the first picture: the honest end of the wait.
    glass(at) { B.glassAt = at; const el = document.getElementById('borngate'); el.className = ''; if (!B.held) el.hidden = true; document.querySelector('#borngate .pic')?.remove(); sawIt(); B.say(`[boot] born: the first picture is drawn at ${at.toFixed(0)} ms`); },
    woken(tl, blob) { B.gtl = tl; B.blob = blob; B.say('[boot] born, page: origin ' + (performance.timeOrigin % 1e7).toFixed(0) + ', ' + B.tl.join(', ')); B.say('[boot] born, renderer: ' + tl.join(', ')); },
    // The frozen game goes on (host/moment.c born_run).
    held: !!L && ask !== '1',
    release() { if (!B.held) return; B.held = false; try { localStorage.setItem(TRY, tries + 1); } catch { /* no storage */ } const i = B.M.HEAP32, x = (B.M._rn_moment_box() >>> 2) + 16; Atomics.store(i, x, 0); Atomics.notify(i, x); },
    open(M) { if (!store) B.disk({ op: 'start', load: false, memory: B.memory, box: M._rn_moment_box() >>> 0, gs: M._rn_gamestate_addr() >>> 0, port: ch.port2 }, [ch.port2]); },
    // One save; resolves with its times.
    save(info = {}, hurry = false) {
      const M = window.RN_M;
      B.open(M);
      const engine = !window.MP_SIMD || (L && !seedUrl) || B.engineKept ? null : engineUrls();
      const id = ++seq, page = { lang: get(localStorage, 'mp.lang') || '', build: BUILD, mb: M.HEAPU8.buffer.byteLength / 1048576, profile: window.MP_PROFILE, video: window.MP_VIDEO, env: Object.fromEntries(Object.entries(B.env).filter(([k]) => !/^RN_(JUMP|LEVELHINT|FILES)$/.test(k))), pool: B.pool, opfs: B.opfs, box: M._rn_gpu_mailbox() >>> 0, gs: M._rn_gamestate_addr() >>> 0, cam: M._rn_coop_cam() >>> 0, ring: M._rn_input_ring() >>> 0, band: M._rn_mid_band() >>> 0, moment: M._rn_moment_box() >>> 0, when: Date.now(), ...info };
      return new Promise((ok, no) => { asked.set(id, [ok, no]); store.postMessage({ op: 'save', id, page, engine, hurry }); }).then(r => {
        if (!B.engineKept && !L) fetch(new URL('warm.js', here)).catch(() => {});       // the one script only a waking page needs: here before it, so a wake waits for no download
        B.engineKept = true; B.bytes = r.bytes; B.snap();
        localStorage.setItem(KEY, JSON.stringify(page)); localStorage.setItem(TRY, '0');
        return r;
      });
    },
    // The picture for the next visit's gate, small, made into a JPEG by the store's worker: this thread only copies.
    async snap() {
      const c = document.getElementById('screen'), on = c.style.opacity === '0' ? c.previousElementSibling : c;       // a rebuilt renderer draws on a canvas under the first
      try { const w = 960, b = await createImageBitmap(on, { resizeWidth: w, resizeHeight: Math.round(w * on.height / on.width), resizeQuality: 'medium' }); store.postMessage({ op: 'pic', b }, [b]); } catch { /* this save has none */ }
    },
    // While the player plays: every EVERY ms, and at once when the tab goes away or Esc is pressed (beforeEsc: web/input.js holds the key
    // back until the moment is taken, some 30 ms, so the world is of the game and not of its pause menu).
    auto(say) {
      if (ask === '0' || window.MP_LITE || window.MPSoft || window.MP_DEVICE !== 'desktop' || window.MPFiles?.mode === 'ephemeral' || B.env?.RN_GROW) return;
      const EVERY = (+q.get('born_every') || 20) * 1000;      // ?born_every=s: tests
      let busy = false, last = performance.now(), fails = 0, timer = 0;
      // web/opfs.js: no room for a game save. The kept world gives its own back; there is none until the next visit.
      B.yield = () => new Promise((ok, no) => { fails = 9; clearInterval(timer); try { localStorage.removeItem(KEY); } catch { /* no storage */ } B.open(window.RN_M);      // no world yet: the renderer's file is there all the same
        const id = ++seq; asked.set(id, [ok, no]); store.postMessage({ op: 'yield', id }); setTimeout(() => { asked.delete(id); ok(); }, 15000); });
      const tick = async force => {
        const s = window.MPFF?.read?.(), now = performance.now();
        const playing = s && s.level && (s.flags & 3) === 3 && !(s.flags & 4) && (s.flags >> 8 & 15) === 1 && s.health > 0 && s.mode === 3 && s.control & 1 && !B.held && !window.__mpCoop?.room;
        if (busy || fails > 2 || !playing || !(force || now - last > EVERY && !document.hidden)) return false;
        busy = true; last = now;
        try { const r = B.last = await B.save({ level: s.level, hp: s.health }, force); B.saves = (B.saves || 0) + 1; fails = 0; last = performance.now(); if (B.saves < 3 || r.whole) say(`born: kept in ${r.ms.toFixed(0)} ms, the game stood still ${r.frozen.join(' + ')} ms, ${r.pages} pages, ${r.gpu_kb} KB of pictures`); }
        catch (e) { if (/living/.test(e.message)) last = now - EVERY + 1000; else if (++fails > 2) clearInterval(timer); say('born: not kept: ' + (e?.message || e)); }
        busy = false;
      };
      timer = setInterval(() => tick(false), 250); if (L) setTimeout(() => store.postMessage({ op: 'settle' }), 1500);
      B.beforeEsc = () => {
        if (busy || !(B.saves || L)) return null;
        const p = new Promise(ok => { B.still = ok; setTimeout(ok, 150); }); tick(true); return busy ? p : null;
      }; document.addEventListener('visibilitychange', () => { if (document.hidden) tick(true); });
    },
  };
  return B;
})();
// No memory for the world (a PC short of it right after a reload), or anything else thrown here: the usual start, which has smaller sizes to
// fall back on. Off first: the rest of the page still runs until the reload, and with nothing started it would end in a STOP, at each visit.
if (MPBorn.on) try { MPBorn.early(); } catch (e) { MPBorn.on = false; MPBorn.leave('failed: ' + (e?.message || e)); }
