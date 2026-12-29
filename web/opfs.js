// The OWNER's game folder and saves in the browser's private storage (OPFS), so the page needs no game server:
// the folder is picked once (<input webkitdirectory>, all browsers) and copied to OPFS game/; saves live in OPFS save/.
// host/files.c reads them from its worker with synchronous range requests on blob: URLs of the OPFS files
// (RN_FILES, made here at boot); save writes go behind the game to the worker half of this file (sync access handles).
// Nothing leaves the machine: OPFS is this origin's local storage.
'use strict';
const MARK = '.mp-copied';            // written last by a copy: its absence means no game (or a copy cut short)

if (typeof window === 'undefined') {
  // ---- worker: every write to OPFS, one at a time --------------------------------------------------------------------
  const dirOf = async (root, parts, create) => { let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, { create }); return d; };
  const split = rel => {
    const parts = String(rel || '').split('/').filter(Boolean);
    if (parts.some(p => p === '.' || p === '..')) throw new Error('invalid OPFS path: ' + rel);
    return parts;
  };
  const writeChecked = async (dir, name, src) => {
    const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
    try {
      h.truncate(0);
      if (src instanceof Blob) {
        for (let at = 0; at < src.size; at += 8 << 20) {
          const buf = new Uint8Array(await src.slice(at, at + (8 << 20)).arrayBuffer());
          const wrote = h.write(buf, { at });
          if (wrote !== buf.byteLength) throw new Error(`short OPFS write: ${wrote}/${buf.byteLength}`);
        }
      } else {
        for (let off = 0; off < src.byteLength;) {
          const wrote = h.write(src.subarray(off), { at: off });
          if (wrote <= 0) throw new Error(`short OPFS write: ${off}/${src.byteLength}`);
          off += wrote;
        }
      }
      h.flush();
    } finally { h.close(); }
  };
  const writeFile = async (dir, name, src) => {        // src: a Blob (copied in 8 MB slices) or bytes
    const tmp = name + '.mp-tmp';
    try { await writeChecked(dir, tmp, src); }
    catch (e) { await dir.removeEntry(tmp).catch(() => {}); throw e; }
    const th = await dir.getFileHandle(tmp);
    if (typeof th.move === 'function') {
      try { await th.move(name); return; } catch {}    // same-dir rename works in both Chrome and Safari (2-arg move throws in Safari)
    }
    await writeChecked(dir, name, src);
    await dir.removeEntry(tmp).catch(() => {});
  };
  let q = Promise.resolve();
  onmessage = ({ data: m }) => { q = q.then(() => run(m)).catch(e => postMessage({ id: m.id, error: String(e && e.message || e), errName: String(e && e.name || '') })); };
  async function run(m) {
    const root = await navigator.storage.getDirectory();
    if (m.op === 'copy') {           // m.files: [[rel, File]]; the old copy goes first
      await root.removeEntry('game', { recursive: true }).catch(() => {});
      const game = await root.getDirectoryHandle('game', { create: true });
      let done = 0;
      for (const [rel, file] of m.files) {
        const p = split(rel);
        await writeFile(await dirOf(game, p.slice(0, -1), true), p[p.length - 1], file);
        done += file.size;
        postMessage({ id: m.id, progress: done });
      }
      await writeFile(game, MARK, new TextEncoder().encode(JSON.stringify({ files: m.files.length, bytes: done, at: new Date().toISOString() })));
    } else {                         // host/files.c save_send: put / mkdir / del under save/
      const save = await root.getDirectoryHandle('save', { create: true }), p = split(m.rel);
      if (m.op === 'mkdir') await dirOf(save, p, true);
      else if (m.op === 'put') {
        if (!p.length) throw new Error('empty OPFS put path');
        await writeFile(await dirOf(save, p.slice(0, -1), true), p[p.length - 1], new Uint8Array(m.data));
      } else if (m.op === 'del') {
        if (!p.length) throw new Error('empty OPFS del path');
        await (async () => (await dirOf(save, p.slice(0, -1), false)).removeEntry(p[p.length - 1], { recursive: true }))()
          .catch(e => { if (e.name !== 'NotFoundError') throw e; });      // deleting what is gone: done
      }
    }
    postMessage({ id: m.id, done: true });
  }
} else {
  // ---- page -----------------------------------------------------------------------------------------------------------
  // fetch with 3 retries (400, 1200, 2500 ms) for a network error, 304/403 (broken proxy/cache or transient WAF burst), or 408/429/5xx.
  // web/index.html uses it for the engine and images (and mpNetRetry there for a body that breaks after the headers).
  // An answer the page's first script already asked for (MPEarly, web/index.html) is taken from there, once.
  globalThis.mpFetch = async (url, opts) => {
    const early = globalThis.MPEarly?.[url]; if (early) { delete globalThis.MPEarly[url]; const r = await early; if (r?.ok) return r; }
    const wait = [400, 1200, 2500];
    let curOpts = opts;
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url, curOpts);
        if (r.ok || i === wait.length) return r;
        const retryable = r.status >= 500 || r.status === 408 || r.status === 429 || r.status === 304 || r.status === 403;
        if (!retryable) return r;
        if (r.status === 304 || r.status === 403) curOpts = { ...opts, cache: 'no-store' };
      } catch (e) { if (i === wait.length) throw e; }
      await new Promise(ok => setTimeout(ok, wait[i]));
    }
  };
  globalThis.MPFiles = (() => {
    let worker, seq = 0, activeUrls = [];
    const self_ = globalThis.document?.currentScript?.src || 'opfs.js';   // the package serves it from b/<hash>/
    const waits = new Map();
    const revokeUrls = list => { for (const u of list) URL.revokeObjectURL(u); };
    const failAll = why => {
      const dead = worker; worker = null;
      try { dead?.terminate?.(); } catch {}
      for (const w of waits.values()) w.reject(new Error(why));
      waits.clear();
    };   // a dead worker answers nobody
    const call = (m, onProgress) => {
      worker ||= Object.assign(new Worker(self_), { onerror: e => failAll('opfs worker: ' + (e.message || 'error')), onmessageerror: () => failAll('opfs worker: bad message'), onmessage: ({ data: r }) => {
        const w = waits.get(r.id);
        if (!w) return;
        if (r.progress !== undefined) return w.onProgress?.(r.progress);
        waits.delete(r.id);
        if (r.error) { const e = new Error(r.error); e.name = r.errName || 'Error'; w.reject(e); } else w.resolve();
      } });
      const id = ++seq;
      const transfer = m.data instanceof ArrayBuffer ? [m.data] : [];
      return new Promise((resolve, reject) => {
        waits.set(id, { resolve, reject, onProgress });
        try { worker.postMessage({ ...m, id }, transfer); }
        catch (e) { waits.delete(id); reject(e); }
      });
    };
    // Every file under dir: [path, size, blob URL] (directories [path, -1, '']).
    // copy (the save tree): the bytes as they are now. A File from getFile() stops loading once its file is written again, and
    // the game rewrites registry.tsv while it boots: on the lite engine the read came after that write and never ended.
    async function walk(dir, pre, out, urls, copy) {
      for await (const [name, h] of dir.entries()) {
        if (name.endsWith('.mp-tmp')) continue;
        const p = pre + name;
        if (h.kind === 'directory') { out.push([p, -1, '']); await walk(h, p + '/', out, urls, copy); }
        else { const f = await h.getFile(); const u = URL.createObjectURL(copy ? new Blob([await f.arrayBuffer()]) : f); urls?.push(u); out.push([p, f.size, u]); }
      }
      return out;
    }
    // Every profile but full plays the original 2001 textures (OWNER 2026-11-20, light version): the install's HD pack, data/database
    // (587 files, 1.1 GB; Part1_Level1 is 466 Mpx of JPEG against 3.9 in retail, decoded by the game's own lifted code), is left out of
    // the listing, and the game reads each of those files from its retail twin inside x_*.ras (all 587 have one). Phones never
    // play full; a desktop that fell to medium/low/compact (web/index.html PROFILES) must not decode 1.1 GB of JPEG either.
    const hdPack = p => (window.MP_PROFILE ? window.MP_PROFILE !== 'full' : window.MP_DEVICE !== 'desktop') && /^data\/database(\/|$)/i.test(p);
    // compact/ultralite and ?nomovies=1 leave out movies/ (the install has one, intro.mpg, 10.6 MB; host/ has no MPEG player).
    const noMovies = () => window.MP_PROFILE === 'compact' || window.MP_PROFILE === 'ultralite' || new URLSearchParams(location.search).get('nomovies') === '1';
    // Music stays on by default across every profile; ?nomusic=1 or launcher Lite Audio omits x_music.ras (host/files.c RN_NOMUSIC=1 supplies silent keys).
    const noMusic = () => !!window.MP_NOMUSIC || new URLSearchParams(location.search).get('nomusic') === '1';
    const skipAsset = p => hdPack(p) || (noMovies() && (/^movies\//i.test(p) || /\.(mpg|bik|avi)$/i.test(p))) || (noMusic() && /^x_music\.ras$/i.test(p));
    // OPFS root, or null: missing (old browser), refused (Safari private mode, strict privacy, some WebViews) or silent for 4 s.
    const opfsRoot = async () => {
      if (!navigator.storage?.getDirectory) return null;
      let timer = 0;
      try {
        const root = await Promise.race([navigator.storage.getDirectory(), new Promise(ok => { timer = setTimeout(() => ok(null), 4000); })]);
        if (root) await root.getDirectoryHandle('save', { create: true });     // a root that cannot hold a folder cannot hold saves
        return root;
      } catch (e) { console.warn('opfs: unavailable', e); return null; } finally { clearTimeout(timer); }
    };
    // /packs.tsv once per page: web/index.html reads it too (whether a boot pack replaces the game-z boot pieces).
    let packsP = null;
    const packsTsv = () => packsP ||= globalThis.RN_LIST?.boot ? Promise.resolve(Object.entries(RN_LIST.boot).map(([k, [id]]) => `boot\t${k}\t${id}`).join('\n')) : mpFetch('/packs.tsv').then(r => r.ok ? r.text() : '').catch(() => '');
    const prefetchJson = () => mpFetch('/prefetch.json').then(r => r.ok ? r.json() : { whole: [] }).catch(() => ({ whole: [] }));
    const hasFile = async (dir, name) => { try { await dir.getFileHandle(name); return true; } catch (e) { if (e.name !== 'NotFoundError') console.warn('opfs hasFile', name, e); return false; } };
    return {
      // 'ok' (saves in OPFS) or 'ephemeral' (no OPFS: saves live only in host/files.c's table until the tab closes), after files().
      mode: '',
      // {game, save[, packs]} of the last manifest files() returned: web/index.html adds slot 13 to it without reading the blob back.
      lastManifest: null,
      // URL -> Promise of its Blob (null: it failed, ask the server): what the page downloads behind the engine, which starts without it.
      // A read of one of these waits for that piece alone (web/index.html answers the pthreads' mpFetch from here).
      held: new Map(),
      // The text of /packs.tsv ('' without one), one fetch per page.
      get packsTsv() { return packsTsv(); },
      // The value of RN_FILES for host/files.c (a blob: URL of {game, save}), or null when OPFS holds no complete game.
      // Public build or ?files=opfs (ephemeral): the game tree from /game-files.json even with no OPFS at all, and save: [].
      async files(ephemeral = !!globalThis.RN_PUBLIC) {
        // The public build always lists from the server: the listing, prefetch.json and packs.tsv start with the OPFS probe, not after it.
        const early = globalThis.RN_PUBLIC ? Promise.all([mpFetch('/game-files.json'), prefetchJson(), packsTsv()]) : null;
        early?.catch(() => {});
        const root = await opfsRoot();
        this.mode = root ? 'ok' : 'ephemeral';
        this.listedFor = window.MP_PROFILE || '';        // web/index.html lists again if the profile changes after this
        if (!root && !ephemeral) return null;
        const nextUrls = [];
        try {
          if (globalThis.RN_PUBLIC || !root) {
            const [response, pre, tsv] = await (early || Promise.all([mpFetch('/game-files.json'), prefetchJson(), packsTsv()]));
            if (!response.ok) throw new Error('game-files.json: HTTP ' + response.status);
            const game = (await response.json()).filter(e => !skipAsset(e[0]));
            let save = [];
            const saveWalk = async () => {
              if (!root) return;
              const saveUrls = [];
              try {
                save = await walk(await root.getDirectoryHandle('save', { create: true }), '', [], saveUrls, true);
                nextUrls.push(...saveUrls);
              } catch (e) {
                revokeUrls(saveUrls);
                console.warn('opfs: save walk unavailable, falling back to ephemeral', e);
                this.mode = 'ephemeral';
                save = [];
              }
            };
            // The small files the boot and the first menu read (web/prefetch.json) come whole, 6 at a time, and the guest reads
            // them from blob: URLs in memory. A Range request is one round trip each, and Safari does not answer it from the
            // HTTP cache the way Chrome does (2026-11-19: menu at 23 s in Safari vs 12 s in Chrome, 50 ms per request).
            const all = (pre.whole || []).filter(p => !skipAsset(p.slice('/game/'.length))), blobs = new Map();
            const size = new Map(game.map(e => [e[0], e[1]]));
            let at = 0, asked = 0, got = 0;
            for (const p of all) asked += size.get(p.slice('/game/'.length)) || 0;
            // A public package ships them as one or two bundles (tools/build_public.py boot_bundles): one request each, cut here into
            // the same blobs. A bundle that fails, or a file it lacks, falls back to the per-file requests below.
            // The first picture needs the engine, the game's images and the first pack segment: 27 reads, none of the bundles' (2026-12-24).
            // So the rest waits for the engine and the images (MPFirst, web/index.html) and the engine does not wait for the rest. The lite engine reads
            // on its own worker, with no page to answer it: it keeps the blobs, all of them before it starts.
            const late = !!window.MPFirst && !window.MP_LITE, held = this.held;
            const behind = (u, when) => when.then(() => mpFetch(u)).then(r => r?.ok ? r.blob() : null).catch(() => null);
            const bundles = () => Promise.all((pre.bundles || []).map(async b => {
              const rows = b.files.filter(([p]) => all.includes(p));
              if (!rows.length) return;
              if (late) {
                const blob = behind(b.url, window.MPFirst);
                for (const [p, off, n] of rows) {
                  const u = p.split('/').map(encodeURIComponent).join('/');
                  held.set(u, blob.then(x => x && off + n <= x.size ? x.slice(off, off + n) : null)); blobs.set(p.slice('/game/'.length), u); got += n;
                }
                return;
              }
              try {
                const r = await mpFetch(b.url);
                if (!r?.ok) return;
                const blob = await r.blob();
                for (const [p, off, n] of rows) {
                  if (off + n > blob.size) continue;
                  const part = blob.slice(off, off + n), u = URL.createObjectURL(part);
                  nextUrls.push(u); blobs.set(p.slice('/game/'.length), u); got += n;
                }
              } catch { /* per-file requests below */ }
            }));
            // The boot pack (tools/level_pack.py boot): the exact bytes the engine reads from its start to the first GM_Init, in
            // first-read order, a few brotli segments (~10 MB for 23 MB read) fetched here while the engine downloads, handed over as
            // blob: URLs (host/files.c pk_fetch). It replaces ~52 MB of 1 MB gzip pieces and ranges; a byte it lacks is read as before.
            const packs = {};
            const bootPack = async () => {
              const row = tsv.split('\n').map(l => l.split('\t')).find(f => f[0] === 'boot' && f[1] === (hdPack('data/database') ? 'light' : 'hd'));
              if (!row) return;
              const base = '/packs/' + row[2] + '/', known = Object.values(globalThis.RN_LIST?.boot || {}).find(([id]) => id === row[2])?.[1];
              const idx = known ? '' : await mpFetch(base + 'index.tsv').then(r => r.ok ? r.text() : '').catch(() => '');
              const n = known || +(/^seg (\d+)/m.exec(idx) || [])[1] || 0;
              if (n && late) {
                for (let k = 0; k < n; k++) {
                  const u = base + k + '.br', b = behind(u, k ? window.MPFirst : Promise.resolve());
                  held.set(u, b); packs[u] = u;
                }
                packs[base + 'index.tsv'] = base + 'index.tsv'; window.MP_BOOTPACK = row[2];
                return;
              }
              const segs = await Promise.all(Array.from({ length: n }, (_, k) => mpFetch(base + k + '.br').then(r => r.ok ? r.blob() : null).catch(() => null)));
              if (!n || segs.some(b => !b)) return;      // all or nothing: the engine asks the server for each segment itself
              segs.forEach((b, k) => { const u = URL.createObjectURL(b); nextUrls.push(u); packs[base + k + '.br'] = u; });
              packs[base + 'index.tsv'] = base + 'index.tsv';
              window.MP_BOOTPACK = row[2];
            };
            // When waking from a stored or seeded world, boot has already happened: skip boot bundles, boot pack, and prefetch requests so
            // they do not compete with the wake or waste bytes before control.
            if (window.MPBorn?.on) {
              await saveWalk();
              this.lastManifest = { game, save, packs };
              const manifest = URL.createObjectURL(new Blob([JSON.stringify({ game, save, packs })], { type: 'application/json' }));
              nextUrls.push(manifest);
              revokeUrls(activeUrls); activeUrls = nextUrls;
              return manifest;
            }
            // The save walk, the boot bundles and the boot pack are independent: one round trip for all three.
            await Promise.all([saveWalk(), bundles(), bootPack()]);
            const whole = all.filter(p => !blobs.has(p.slice('/game/'.length)));
            await Promise.all(Array.from({ length: 6 }, async () => {
              while (at < whole.length) {
                const p = whole[at++];
                try {
                  const r = await mpFetch(p);
                  if (r?.ok) { const b = await r.blob(); got += b.size; const u = URL.createObjectURL(b); nextUrls.push(u); blobs.set(p.slice('/game/'.length), u); }
                } catch { /* prefetch miss falls back to Range */ }
              }
            }));
            window.MPCrash?.setMeta({ kb_of: Math.round(asked / 1024), kb: Math.round(got / 1024) });
            for (const e of game) if (blobs.has(e[0])) e[2] = blobs.get(e[0]);
            this.lastManifest = { game, save, packs };
            const manifest = URL.createObjectURL(new Blob([JSON.stringify({ game, save, packs })], { type: 'application/json' }));
            nextUrls.push(manifest);
            revokeUrls(activeUrls); activeUrls = nextUrls;
            return manifest;
          }
          const game = await root.getDirectoryHandle('game').catch(() => null);
          if (!game || !await hasFile(game, MARK)) return null;
          const save = await root.getDirectoryHandle('save', { create: true });
          const g = (await walk(game, '', [], nextUrls)).filter(([p, n]) => n >= 0 && p !== MARK && !skipAsset(p));
          const s = await walk(save, '', [], nextUrls, true);
          // Files tools/serve.py adds to the game folder (a_cheats.ras, tools/ras.py): the game finds them next to its own.
          const extra = await fetch('/extra-files.json').then(r => r.ok ? r.json() : []).catch(() => []);
          for (const [name, size] of extra) {
            try {
              const r = await fetch('/game/' + name);
              if (r?.ok) { const u = URL.createObjectURL(await r.blob()); nextUrls.push(u); g.push([name, size, u]); }
            } catch { /* optional extra file */ }
          }
          // The game takes the first *.RAS the listing names as the first archive searched (rea/map/ras_overlay.md), and OPFS lists in
          // its own order: sort by path as tools/serve.py does, so a_cheats.ras comes before x_data.ras.
          g.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
          this.lastManifest = { game: g, save: s };
          const manifest = URL.createObjectURL(new Blob([JSON.stringify({ game: g, save: s })], { type: 'application/json' }));
          nextUrls.push(manifest);
          revokeUrls(activeUrls); activeUrls = nextUrls;
          return manifest;
        } catch (e) {
          revokeUrls(nextUrls);
          throw e;
        }
      },
      // Asks for the game folder in el (a button and an <input webkitdirectory>), copies it to OPFS, resolves when done.
      pick(el) {
        return new Promise(resolve => {
          el.innerHTML = 'Pick the folder where Max Payne is installed (the one with <b>MaxPayne.exe</b>).<br>' +
            'It is copied once to this browser (about 2 GB) and never leaves your device.<br><br>' +
            '<button id="mp-pick">Choose folder…</button> <span id="mp-pickmsg"></span>' +
            '<input id="mp-dir" type="file" webkitdirectory multiple hidden>';
          const input = el.querySelector('#mp-dir'), msg = el.querySelector('#mp-pickmsg');
          el.querySelector('#mp-pick').onclick = () => input.click();
          input.onchange = async () => {
            // webkitRelativePath is "<folder>/<path>": the picked folder itself is dropped.
            const files = [...input.files].map(f => [f.webkitRelativePath.split('/').slice(1).join('/'), f]).filter(([p]) => p);
            const top = new Set(files.filter(([p]) => !p.includes('/')).map(([p]) => p.toLowerCase()));
            if (!top.has('maxpayne.exe') || !top.has('x_data.ras')) { msg.textContent = 'that folder does not have MaxPayne.exe and x_data.ras'; return; }
            el.querySelector('#mp-pick').disabled = true;
            const total = files.reduce((a, [, f]) => a + f.size, 0), gb = n => (n / 2 ** 30).toFixed(2);
            await navigator.storage.persist?.().catch(() => {});
            try {
              await call({ op: 'copy', files }, done => { msg.textContent = `copying ${gb(done)} / ${gb(total)} GB`; });
              resolve();
            } catch (e) { msg.textContent = 'could not copy: ' + e.message; el.querySelector('#mp-pick').disabled = false; }
          };
        });
      },
      // host/files.c save_send: method PUT (body: bytes) / PUT of a directory / DELETE, of a path under save/.
      // Ephemeral: the write is done once host/files.c's own table has it (save/load work until the tab closes).
      // globalThis.MP_STORE (nothing reads it yet; the perf beacon asks navigator.storage itself): {persisted, persist_asked, last_err}; last_err: quota | transient | not_found | other.
      // persist() is asked once, after the first good save write (Firefox prompts then, with context); it never blocks or fails a save.
      save(method, rel, dir, body) {
        if (MPFiles.mode === 'ephemeral') return Promise.resolve();
        const st = globalThis.MP_STORE ||= { persisted: null, persist_asked: false, last_err: null };
        const again = e => { const y = e?.name === 'QuotaExceededError' && globalThis.MPBorn?.yield; if (!y) throw e; return y().then(() => MPFiles.save1(method, rel, dir, body)); };
        return MPFiles.save1(method, rel, dir, ArrayBuffer.isView(body) ? body.slice() : body).catch(again)      // a copy: save1 gives its bytes away
          .then(() => {
          if (method !== 'DELETE' && !dir && !st.persist_asked && navigator.storage?.persist) {
            st.persist_asked = true;
            Promise.resolve().then(() => navigator.storage.persist()).then(v => { st.persisted = !!v; }, () => { st.persisted = false; });
          }
        }, e => {
          const n = e?.name || '';
          st.last_err = n === 'QuotaExceededError' ? 'quota' : n === 'NotFoundError' ? 'not_found'
            : (n === 'NotReadableError' || n === 'InvalidStateError' || n === 'NoModificationAllowedError') ? 'transient' : 'other';
          if (st.last_err === 'quota') window.dispatchEvent(new CustomEvent('mp-store-error', { detail: { cls: 'quota' } }));
          // a new Error: a DOMException's message is read-only in strict code. Do not promise the old file survived: the game deletes a
          // save before writing it again (rea/map/files.md R_File::save; host/files.c gf_delete), so a failed PUT can leave that slot empty.
          const e2 = new Error((st.last_err === 'quota' ? '[quota] storage full, this save not written: ' : '[' + st.last_err + '] ') + (e?.message || e));
          e2.name = n || 'Error'; throw e2;    // host/files.c -> rnSaveFailed -> web/index.html saveFailed
        });
      },
      save1(method, rel, dir, body) {
        const op = method === 'DELETE' ? 'del' : dir ? 'mkdir' : 'put';
        let data = body;
        if (ArrayBuffer.isView(body)) {   // only this view's bytes, never the whole backing buffer (subarray / SharedArrayBuffer)
          if (body instanceof Uint8Array && body.byteOffset === 0 && body.byteLength === body.buffer.byteLength &&
              (typeof SharedArrayBuffer === 'undefined' || !(body.buffer instanceof SharedArrayBuffer))) {
            data = body.buffer;
          } else {
            data = new ArrayBuffer(body.byteLength);
            new Uint8Array(data).set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
          }
        }
        return call({ op, rel, data });
      },
    };
  })();
}
