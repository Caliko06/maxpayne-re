// What the engine's own workers (Emscripten pthreads) need from the page, before the first one is made: web/index.html and web/born.js.
'use strict';
window.MPWorkers = (memory, pool, line) => {
  // A thread that finds the pool empty still starts: Emscripten makes one more worker, silently in a release build. That
  // worker is the evidence the formula above is short (tools/webgate.mjs gateStop).
  let pthreads = 0;
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, opts) {
      super(url, opts);
      if (opts?.name === 'em-pthread' && ++pthreads > pool) line(`threads: pool exceeded, worker ${pthreads} past pool ${pool}`, 'stop');
      if (opts?.name === 'em-pthread') {
        // Intercept stale-page worker errors before Emscripten re-throws them as an opaque '[object ErrorEvent]'.
        this.addEventListener('error', e => {
          const msg = String(e?.message || '');
          if (window.MPReloadIfStale?.(msg)) { e.preventDefault?.(); e.stopImmediatePropagation?.(); }
        });
        // Sync XHR inside a pthread worker that never returns to its event loop leaks Blink's SharedBuffer + ArrayBuffer
        // (~65 MB/reload in Chromium). Run pack/range fetches on the main thread (which yields every frame so Oilpan sweeps),
        // copy directly into wasmMemory, detach the ArrayBuffer, and wake the worker with Atomics.notify.
        this.addEventListener('message', async e => {
          const d = e.data;
          if (!d) return;
          if (d.mpStale) { e.stopImmediatePropagation(); window.MPReloadIfStale?.('this page is older than the engine'); return; }
          if (!d.mpFetch) return;
          e.stopImmediatePropagation();
          let status = 0, len = -1;
          const waits = [300, 900, 2000];
          for (let attempt = 0; attempt <= waits.length; attempt++) {
            status = 0; len = -1;
            let reqOpts = d.range ? { headers: { Range: d.range } } : undefined;
            if (attempt > 0) reqOpts = { ...reqOpts, cache: 'no-store' };
            try {
              const h = attempt === 0 ? await window.MPFiles?.held.get(d.u) : null, from = d.off || 0;
              const r = h ? new Response(d.exact ? h : h.slice(from, from + d.cap), { status: d.exact ? 200 : 206 }) : await fetch(d.u, reqOpts);
              status = r.status;
              if (status === 200 || status === 206) {
                const b = await r.arrayBuffer();
                const off = status === 206 ? 0 : (d.off || 0);
                const avail = b.byteLength - off;
                if (avail > 0 || (d.cap === 0 && avail === 0)) {
                  if (d.exact && (status !== 200 || b.byteLength > d.cap)) len = -2;
                  else if (d.range && status === 200 && avail < d.cap) len = -2;
                  else {
                    const take = d.cap ? Math.min(avail, d.cap) : avail;
                    const buf = memory.buffer;
                    if (d.dst + take <= buf.byteLength) {
                      new Uint8Array(buf, d.dst, take).set(new Uint8Array(b, off, take));
                      len = take;
                    } else {
                      line(`files: mpFetch ${d.u}: dst ${d.dst}+${take} past memory ${buf.byteLength}`, 'dim');
                    }
                  }
                }
                try { if (b.transfer) b.transfer(0); } catch {}
              }
            } catch (err) {
              if (attempt === waits.length) line(`files: mpFetch ${d.u}: ${err?.message || err}`, 'dim');
            }
            if (len >= 0) break;
            const retryable = status === 0 || status === 304 || status === 403 || status === 408 || status === 429 || status >= 500 || (status === 200 && len < 0);
            if (!retryable || attempt === waits.length) break;
            await new Promise(ok => setTimeout(ok, waits[attempt]));
          }
          Atomics.store(d.sig, 1, len);
          Atomics.store(d.sig, 2, status);
          Atomics.store(d.sig, 0, 1);
          Atomics.notify(d.sig, 0);
        });
      }
    }
  };
};
