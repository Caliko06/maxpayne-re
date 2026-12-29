// Anonymous crash and funnel beacons (port of RE-NFSU web/boot.js crashSend/funnelSend). On the public build (RN_PUBLIC)
// or with ?crash=1, one small JSON goes to POST /crash per event; ?crash=0 sends nothing. No address, no account, no saves:
// the build, the browser family, the memory profile, the load times and, for a crash, the log lines around the stop.
// tools/serve.py answers /crash on loopback (build/crash_test.ndjson).
//   mp-funnel-1: 'open' when the boot checks start, then at most one ending: 'run' (the game reached a playable frame),
//   'stop' (a fatal stop) or 'left' (the tab closed while loading). A 'left' sent when the page goes hidden is soft: if the
//   player comes back, a later 'run' or 'stop' still goes out.
//   'tap' (reason 'intent' | 'copy') is a click on a way out of the in-app browser stop; it is not an ending. The link those
//   buttons open or copy carries ?from=intent|copy, and every beacon of that arrival carries it as `from`.
//   'perf' is how the game ran on this device after 60 s of play (frame and guest CPU ms percentiles); not an ending.
//   'perf2' is the same 60 s window measured again once 10 minutes of visible play have passed (post-turbo floor); not an ending.
//   'open' and 'run' also carry the engine facts (cross_iso, jspi, engine, dev_mem, hw_conc); 'stop' and mp-crash-1 carry the GPU
//   loss facts (lost_reason, rebuilds, keep_over, keep_mb, gpu_path) from the boot log lines.
//   mp-crash-1: the first fatal stop only, at most 32 KB.
'use strict';
window.MPCrash = (() => {
  const Q = new URLSearchParams(location.search);
  const on = Q.get('crash') !== '0' && (!!window.RN_PUBLIC || Q.get('crash') === '1');
  // One random id per page load, never stored (GoatCounter's session id pattern): the funnel and the crash of one visit join.
  const sid = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random() * 1e9 | 0}`;
  // Read once: the 'open' beacon drops it from the address, so a reload or a bookmark does not count a second arrival.
  const from = ['intent', 'copy'].find(f => f === Q.get('from')) || '';
  const meta = {}, st = { opened: false, done: false, ran: false, hid: false, crashed: false };
  let log = [], seen = { n: 0, had: false };
  const u = navigator.userAgent;
  const os = /iPhone|iPad|iPod/.test(u) || (/Macintosh/.test(u) && navigator.maxTouchPoints > 1) ? 'iOS' : /Android/.test(u) ? 'Android'
    : /Windows/.test(u) ? 'Windows' : /Macintosh|Mac OS X/.test(u) ? 'macOS' : /CrOS/.test(u) ? 'ChromeOS' : /Linux/.test(u) ? 'Linux' : 'Other';
  const br = /; wv\)/.test(u) ? 'webview' : /FBAN|FBAV|Instagram/.test(u) ? 'meta-app' : /Edg\//.test(u) ? 'edge' : /OPR\/|OPX\//.test(u) ? 'opera'
    : /SamsungBrowser/.test(u) ? 'samsung' : /FxiOS|Firefox/.test(u) ? 'firefox' : /CriOS|Chrome\//.test(u) ? 'chrome' : /Safari\//.test(u) ? 'safari' : 'other';
  const cut = (s, n = 300) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '...' : s; };
  const ms = () => Math.round(performance.now());

  // Engine facts for 'open' and 'run' (no PII; all read from the page, nothing requested from the device).
  const engineFacts = () => {
    try {
      const jspi = typeof WebAssembly === 'object' && typeof WebAssembly.Suspending === 'function';
      return { cross_iso: !!window.crossOriginIsolated, jspi, engine: window.MP_LITE ? 'lite' : window.crossOriginIsolated ? 'pthread' : 'none',
        dev_mem: navigator.deviceMemory ?? null, hw_conc: navigator.hardwareConcurrency || 0 };
    } catch { return {}; }   // never cost the beacon that carries it
  };
  // GPU loss facts, read from the boot log lines web/gpu.js already reports (do not reword them). Returns {} when the page never
  // touched the GPU, and {} on any error: it must never cost the beacon that carries it.
  function gpuFacts() { try { return gpuFacts1(); } catch { return {}; } }
  function gpuFacts1() {
    const o = {};
    const find = re => { for (let i = log.length - 1; i >= 0; i--) { const m = re.exec(log[i]); if (m) return m; } return null; };
    const lost = find(/device lost: (\S+) ?([^\n]*)/), rb = log.filter(l => /gpu\.js: device lost .*rebuilding/.test(l)).length, kept = find(/rebuilding, (\d+) MB kept/);
    const adapter = find(/gpu\.js: adapter .* (core|compat)(?: \[worker\])?$/);
    const lr = (lost ? lost[1] + (lost[2] ? ' ' + lost[2] : '') : '');
    if (lr) o.lost_reason = cut(lr.replace(/[\u0000-\u001f]/g, ' '), 80);   // no control chars (6 bytes each in JSON): the 2048 B funnel cap
    const rebuilds = rb;
    if (rebuilds || lr) o.rebuilds = rebuilds | 0;
    const over = !!find(/resources over \d+ MB, no in-place device recovery/);
    if (over || lr) o.keep_over = !!over;
    const mb = (kept ? +kept[1] : null);
    if (mb != null && (lr || over)) o.keep_mb = Math.round(mb);
    const path = (navigator.gpu_js ? 'webgl2' : adapter ? (adapter[1] === 'core' ? 'webgpu' : 'compat') : '');
    if (path && (lr || over || rebuilds)) o.gpu_path = cut(path, 16);
    return o;
  }
  // Perf extras: storage state (async, bounded to 1.5 s).
  async function perfFacts() {
    const o = {}, st = navigator.storage;
    const lim = p => Promise.race([p, new Promise(r => setTimeout(r, 1500, undefined))]);
    try { const v = st?.persisted ? await lim(st.persisted()) : undefined; o.persisted = typeof v === 'boolean' ? v : null; } catch { o.persisted = null; }
    try {
      const e = st?.estimate ? await lim(st.estimate()) : null;
      o.est_usage_mb = e ? Math.round((e.usage || 0) / 1048576) : null; o.est_quota_mb = e ? Math.round((e.quota || 0) / 1048576) : null;
    } catch { o.est_usage_mb = o.est_quota_mb = null; }
    return o;
  }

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
      mem: navigator.deviceMemory || 0, from, ...meta,
    };
  }

  // ev: 'open' | 'run' | 'stop' | 'left'. soft: a 'left' that is not an ending.
  function funnel(ev, reason = '', soft = false) {
    if (st.done) return;
    if (ev === 'open') {
      if (st.opened) return;
      st.opened = true;
      if (from) { const url = new URL(location.href); url.searchParams.delete('from'); history.replaceState(history.state, '', url); }
      try { seen = { n: (Number(localStorage.getItem('mp_tries')) || 0) + 1, had: !!localStorage.getItem('mp_ran') }; localStorage.setItem('mp_tries', seen.n); } catch { /* no storage */ }
    } else if (!soft) st.done = true;
    if (ev === 'run') {
      st.ran = true;
      try { localStorage.setItem('mp_ran', '1'); } catch { /* no storage */ }
    }
    post({ format: 'mp-funnel-1', ev, load_ms: ms(), reason: reason ? cut(reason, 120) : '', ...(ev === 'open' || ev === 'run' ? engineFacts() : {}),
      ...(ev === 'stop' ? gpuFacts() : {}), ...common() });
  }

  function tap(reason) { post({ format: 'mp-funnel-1', ev: 'tap', load_ms: ms(), reason, ...common() }); }
  const webkit = os === 'iOS' || (os === 'macOS' && br === 'safari');
  const watchBoot = on && webkit;
  function boot(stage, detail = '') {
    if (watchBoot && st.opened) tap(cut(`webkit ${stage}${detail ? ' ' + detail : ''}`, 120));
  }
  function describeError(value) {
    // Emscripten rethrows the worker's ErrorEvent. The outer event has its string
    // representation, while the inner event still has the worker's message and location.
    const cause = value?.error;
    const message = cause?.message || value?.message || (value instanceof ErrorEvent ? 'Error event without a message' : String(value ?? ''));
    const filename = cause?.filename || value?.filename || '';
    return { message, filename, lineno: cause?.lineno || value?.lineno || 0,
      stack: String(cause?.error?.stack || cause?.stack || value?.stack || '') };
  }
  // How the game ran on this device (web/index.html perfSample): not an ending, at most one per page load.
  // ev 'perf' (minute 1) and 'perf2' (minute 10 of visible play) each go out at most once, with their own flag.
  const perfSent = { perf: false, perf2: false };
  async function perf(fields, ev = 'perf') {
    if (!(ev in perfSent) || perfSent[ev]) return;
    perfSent[ev] = true;
    const extra = await perfFacts().catch(() => ({}));
    post({ format: 'mp-funnel-1', ev, load_ms: ms(), ...fields, ...extra, ...common() });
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
      opaque: !!extra.opaque || /^Script error\.?/.test(msg), phase: extra.phase || '', head, tail, ...engineFacts(), ...gpuFacts(), ...common(),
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
  let sawHide = false, sawReturn = false;
  document.addEventListener('visibilitychange', () => {
    if (watchBoot && st.ran) {
      if (document.hidden && !sawHide) { sawHide = true; boot('background'); }
      else if (!document.hidden && sawHide && !sawReturn) { sawReturn = true; boot('foreground'); }
    }
    if (document.visibilityState !== 'hidden' || st.hid || !st.opened || st.done) return;
    st.hid = true; funnel('left', 'hidden', true);
  });
  addEventListener('pagehide', e => {
    if (st.ran) boot('pagehide', `bfcache=${+e.persisted}`);
    else if (st.opened && !st.done && !st.hid) funnel('left', 'pagehide');
  });

  return { sid, on, webkit, funnel, tap, boot, describeError, perf, crash, mark, setMeta, get done() { return st.done; } };
})();
