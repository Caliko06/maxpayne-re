// Anonymous crash and funnel beacons (port of RE-NFSU web/boot.js crashSend/funnelSend). On the public build (RN_PUBLIC)
// or with ?crash=1, one small JSON goes to POST /crash per event; ?crash=0 sends nothing. No address, no account, no saves:
// the build, the browser family, the memory profile, the load times and, for a crash, the log lines around the stop.
// tools/serve.py answers /crash on loopback (build/crash_test.ndjson).
//   mp-funnel-1: 'open' when the boot checks start, then at most one ending: 'run' (the game reached a playable frame),
//   'stop' (a fatal stop) or 'left' (the tab closed while loading). A 'left' sent when the page goes hidden is soft: if the
//   player comes back, a later 'run' or 'stop' still goes out.
//   mp-crash-1: the first fatal stop only, at most 32 KB.
'use strict';
window.MPCrash = (() => {
  const Q = new URLSearchParams(location.search);
  const on = Q.get('crash') !== '0' && (!!window.RN_PUBLIC || Q.get('crash') === '1');
  // One random id per page load, never stored (GoatCounter's session id pattern): the funnel and the crash of one visit join.
  const sid = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random() * 1e9 | 0}`;
  const meta = {}, st = { opened: false, done: false, hid: false, crashed: false };
  let log = [], seen = { n: 0, had: false };
  const u = navigator.userAgent;
  const os = /iPhone|iPad|iPod/.test(u) || (/Macintosh/.test(u) && navigator.maxTouchPoints > 1) ? 'iOS' : /Android/.test(u) ? 'Android'
    : /Windows/.test(u) ? 'Windows' : /Macintosh|Mac OS X/.test(u) ? 'macOS' : /CrOS/.test(u) ? 'ChromeOS' : /Linux/.test(u) ? 'Linux' : 'Other';
  const br = /; wv\)/.test(u) ? 'webview' : /FBAN|FBAV|Instagram/.test(u) ? 'meta-app' : /Edg\//.test(u) ? 'edge' : /OPR\/|OPX\//.test(u) ? 'opera'
    : /SamsungBrowser/.test(u) ? 'samsung' : /FxiOS|Firefox/.test(u) ? 'firefox' : /CriOS|Chrome\//.test(u) ? 'chrome' : /Safari\//.test(u) ? 'safari' : 'other';
  const cut = (s, n = 300) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '...' : s; };
  const ms = () => Math.round(performance.now());

  function post(obj) {
    if (!on) return;
    const body = JSON.stringify(obj);
    try { if (navigator.sendBeacon?.('/crash', new Blob([body], { type: 'application/json' }))) return; } catch { /* fall through */ }
    fetch('/crash', { method: 'POST', body, keepalive: body.length < 60000, headers: { 'Content-Type': 'application/json' } }).catch(() => {});
  }
  // The fields every beacon carries: what was measured so far (mark/setMeta) and what the page knows about the device.
  function common() {
    return {
      v: window.RN_V || '', sid, t: Date.now(), tr: ms(), framed: window.top !== window,
      device: window.MP_DEVICE || '', coarse: matchMedia('(pointer: coarse)').matches, os, br, up: innerHeight > innerWidth,
      profile: window.MP_PROFILE || '', coi: !!navigator.serviceWorker?.controller, n: seen.n, had: seen.had,
      mem: navigator.deviceMemory || 0, ...meta,
    };
  }

  // ev: 'open' | 'run' | 'stop' | 'left'. soft: a 'left' that is not an ending.
  function funnel(ev, reason = '', soft = false) {
    if (st.done) return;
    if (ev === 'open') {
      if (st.opened) return;
      st.opened = true;
      try { seen = { n: (Number(localStorage.getItem('mp_tries')) || 0) + 1, had: !!localStorage.getItem('mp_ran') }; localStorage.setItem('mp_tries', seen.n); } catch { /* no storage */ }
    } else if (!soft) st.done = true;
    if (ev === 'run') try { localStorage.setItem('mp_ran', '1'); } catch { /* no storage */ }
    post({ format: 'mp-funnel-1', ev, load_ms: ms(), reason: reason ? cut(reason, 120) : '', ...common() });
  }

  // The first fatal stop of this page. extra: {phase, filename, lineno, opaque, ...}. A clean ExitProcess(0) is not a crash.
  function crash(msg, extra = {}) {
    msg = String(msg ?? '');
    if ((/ExitProcess\(0\)(\s|$)/.test(msg) && !/MessageBoxA/.test(msg)) || st.crashed) return;   // clean Quit is not a crash; MessageBoxA + ExitProcess(0) is a caught exception
    st.crashed = true;
    const head = log.filter(l => /gpu\.js: (adapter|WebGL)|\[boot\] (profile|wasm|memory|game files)|webgpu|opfs/.test(l)).slice(0, 8).map(l => cut(l));
    let tail = log.slice(-40).map(l => cut(l));
    const pace = globalThis.RN_PACE, jm = performance.memory;
    const perf = [pace ? `shown ${pace.shown} dropped ${pace.dropped}` : '', jm ? `js ${(jm.usedJSHeapSize / 1048576).toFixed(0)}/${(jm.jsHeapSizeLimit / 1048576).toFixed(0)} MB` : ''].filter(Boolean).join(', ');
    const out = () => ({
      format: 'mp-crash-1', stop: cut(msg, 600), at: ms(), ua: cut(u, 400), screen: `${innerWidth}x${innerHeight} dpr ${devicePixelRatio}`,
      cores: navigator.hardwareConcurrency || 0, perf, filename: cut(extra.filename || '', 200), lineno: extra.lineno || 0,
      opaque: !!extra.opaque || /^Script error\.?/.test(msg), phase: extra.phase || '', head, tail, ...common(),
    });
    const utf8Len = s => new TextEncoder().encode(s).length;
    let body = out();
    while (utf8Len(JSON.stringify(body)) > 32768 && tail.length) { tail = tail.slice(Math.ceil(tail.length / 4)); body = out(); }
    if (utf8Len(JSON.stringify(body)) > 32768) { tail = []; body = out(); body.head = []; }
    post(body);
  }

  // mark('ff') -> ff_ms = now; mark('wasm', 812) -> wasm_ms = 812. The first value of a phase stays.
  function mark(phase, value) {
    const k = phase + '_ms';
    if (!(k in meta)) meta[k] = Math.round(value ?? performance.now());
  }
  // Any field for the next beacons (gpu, opfs, mem_mb, guest_mb, memtry, compact, nomovies, warm, kb_of, kb, ...).
  // `log` is special: the page's log lines, read only by crash() for its head and tail.
  function setMeta(obj) {
    for (const [k, v] of Object.entries(obj || {})) if (k === 'log') log = v; else meta[k] = v;
  }

  // 'left' while loading: iOS Safari and Android often kill a hidden tab with no pagehide (RE-NFSU funnel 2026-11-30..12-03).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' || st.hid || !st.opened || st.done) return;
    st.hid = true; funnel('left', 'hidden', true);
  });
  addEventListener('pagehide', () => { if (st.opened && !st.done && !st.hid) funnel('left', 'pagehide'); });

  return { sid, on, funnel, crash, mark, setMeta, get done() { return st.done; } };
})();
