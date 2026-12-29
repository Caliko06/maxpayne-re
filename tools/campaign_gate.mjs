#!/usr/bin/env node
// Full-campaign verification gate against a built CDN package (e.g. build/pkg-next).
// Modes:
//   --mode per-map  (default): per map, enter as the chapter menu does (?level=<id>), reach control,
//                   check non-blank + screenshot, QuickSave (F5 -> OPFS), reload & S_LoadGame(1) from OPFS,
//                   check non-blank + screenshot, then run the level's own route to its real exit.
//   --mode chain:   one browser session from part0_level1 through all 25 maps to credits/menu,
//                   recording memory (JS heap, wasm memory, RN_HEAPPEAK) and screenshots per map.
//                   --levels part3_level2b,part3_level3 plays only that part of the chain (no gaps).
//   --mode chapter-menu: verify the in-game Root -> Jump to Chapter menu entry (and optional cheats) on one map.
//
// Usage:
//   node tools/campaign_gate.mjs --dist build/pkg-next [--mode per-map|chain|chapter-menu]
//     [--levels a,b] [--jobs 2] [--secs 300] [--port-base 6060] [--out out/campaign] [--cheats 0]
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { brotliCompressSync, constants } from 'node:zlib';
import { blankPicture, gateStop, launchGate } from './webgate.mjs';

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.tsv': 'text/plain', '.txt': 'text/plain',
  '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2',
};
const EDGE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg', '.txt', '.tsv']);

function createPkgServer(dist, port) {
  const cache = new Map();
  const object = rel => {
    if (cache.has(rel)) return cache.get(rel);
    const f = join(dist, rel), ext = extname(rel);
    let r = null;
    if (f.startsWith(dist) && existsSync(f) && statSync(f).isFile()) {
      if (rel.startsWith('game/')) {
        r = { file: f, size: statSync(f).size, type: 'application/octet-stream' };
      } else {
        let body = readFileSync(f), enc = '';
        const type = TYPES[ext] || 'application/octet-stream';
        if (/^out\/.*\.wasm$/.test(rel) && existsSync(f + '.br')) { body = readFileSync(f + '.br'); enc = 'br'; }
        else if (/^(packs|img)\/.*\.br$/.test(rel)) enc = 'br';
        else if (rel.startsWith('game-z/')) enc = 'gzip';
        else if (EDGE.has(ext)) {
          body = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
          enc = 'br';
        }
        r = { body, enc, type, etag: '"' + createHash('md5').update(body).digest('hex') + '"' };
      }
    }
    cache.set(rel, r);
    return r;
  };
  const cc = rel => /^(b\/|out\/[0-9a-f]{10}\/|game-z\/|packs\/.*\.br$)/.test(rel)
    ? 'public, max-age=31536000, immutable'
    : rel.startsWith('game/') ? 'public, max-age=86400' : 'no-cache';

  return new Promise((ok, bad) => {
    const srv = createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/$/, '/index.html').slice(1);
      const h = {
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      };
      if (req.method === 'POST') {
        req.resume();
        res.writeHead(204, { ...h, 'Content-Length': 0 });
        return res.end();
      }
      const o = object(rel);
      if (!o) { res.writeHead(404, { ...h, 'Content-Length': 0 }); return res.end(); }
      Object.assign(h, {
        'Content-Type': o.type, 'Cache-Control': cc(rel), 'Accept-Ranges': 'bytes',
        ...(o.enc ? { 'Content-Encoding': o.enc } : {}),
        ...(o.etag ? { ETag: o.etag } : {}),
      });
      if (o.etag && req.headers['if-none-match'] === o.etag) { res.writeHead(304, h); return res.end(); }
      let body = o.body ?? readFileSync(o.file), status = 200;
      const m = !o.enc && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (m) {
        const size = body.length, e = Math.min(m[2] ? +m[2] : size - 1, size - 1);
        body = body.subarray(+m[1], e + 1);
        status = 206;
        h['Content-Range'] = `bytes ${m[1]}-${e}/${size}`;
      }
      h['Content-Length'] = body.length;
      res.writeHead(status, h);
      res.end(req.method === 'HEAD' ? undefined : body);
    });
    srv.once('error', bad);
    srv.listen(port, '127.0.0.1', () => ok(srv));
  });
}

function loadOrder() {
  const sandbox = { window: {}, fetch: () => new Promise(() => {}) };
  runInNewContext(readFileSync('web/ffwd.js', 'utf8'), sandbox);
  return sandbox.window.MPFF.ORDER;
}

const round = n => (n == null || !Number.isFinite(n) ? null : +n.toFixed(2));
const profileDir = (port, tag) => resolve(`build/chrome-gate-${port}${tag}`);

async function attachMemoryHook(page) {
  await page.addInitScript(() => {
    const N = WebAssembly.Memory;
    window.__mpMem = { list: [] };
    WebAssembly.Memory = new Proxy(N, {
      construct(T, a) {
        const m = new T(...a);
        window.__mpMem.list.push(m);
        return m;
      },
    });
  });
}

// --trace: one console line per change of the game's own state (host/gamestate.c words), to order a level change against a death.
// req = GM+0xb4 (1 new level, 2 load a save), cf = C+0x454.. bytes: 1 immortal, 0x10000 invulnerable.
async function attachTrace(page) {
  await page.addInitScript(() => {
    let last = '';
    setInterval(() => {
      const M = window.MPFF?.module?.();
      if (!M) return;
      const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32, f = new Float32Array(u.buffer), s = window.MPFF.read();
      if (!s) return;
      const now = `mode=${s.mode} fade=${(s.flags >> 8) & 15} req=${u[b + 5]} level=${s.level} next=${s.next || '-'} hp=${s.health.toFixed(0)}`
        + ` dead=${s.flags & 4 ? 1 : 0} ctl=${s.control} cf=${u[b + 359].toString(16)} spd=${f[b + 354].toFixed(1)} ff=${window.MPFF.state.state}/${window.MPFF.state.step}`;
      if (now !== last) { last = now; console.log(`TRACE f${u[b + 2]} ${now} pos=${s.pos.map(v => v.toFixed(1))}`); }
    }, 10);
  });
}

// A dead Max still starts the next level; its death reload then goes back to the last save. So an exit counts only if he is alive.
const isDead = s => !!(s.flags & 4);                                // GSF_DEAD, host/gamestate.c
const DEAD_EXIT = 'Max is dead at the exit: the death reload will undo the level change';

async function readState(page) {
  return page.evaluate(() => {
    const ff = window.MPFF;
    const st = ff?.read?.();
    const { step, level: routeLevel, state: ffState } = ff?.state || {};
    const m = window.RN_M;
    const mem = window.__mpMem?.list?.at(-1);
    return {
      mode: st?.mode ?? 0,
      flags: st?.flags ?? 0,
      control: st?.control ?? 0,
      level: st?.level || '',
      next: st?.next || '',
      hp: st?.health ?? null,
      enemies: st?.enemies ?? null,
      inControl: !!(st && ff.inControl(st)),
      step: step ?? -1,
      routeLevel: routeLevel || '',
      ffState: ffState || '',
      routeTotal: st?.level ? ff.routeTotal(st.level) : 0,
      routeError: window.__campRouteError || '',
      jsHeapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      wasmMB: mem ? +(mem.buffer.byteLength / 1048576).toFixed(1) : (m?.HEAPU8 ? +(m.HEAPU8.byteLength / 1048576).toFixed(1) : null),
      gpu: navigator.gpu_js ? 'webgl2' : 'webgpu',
      statusStop: document.getElementById('status')?.className === 'stop',
    };
  }).catch(() => null);
}

async function flushSoundReport(page) {
  await page.evaluate(() => { try { window.RN_M?._rn_sound_report?.(); } catch {} }).catch(() => {});
  await sleep(150);
}

function attachListeners(page, state, logStream, t0) {
  page.on('console', m => {
    const s = m.text();
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    logStream.push(`${dt} ${s}`);
    if (gateStop.test(s) && !state.stopLines.includes(s)) state.stopLines.push(s);
    if (/^MessageBoxA\s+"/.test(s) && !state.msgBoxes.includes(s)) state.msgBoxes.push(s);
    if (s.startsWith('dsound cue lost: ')) {
      const cue = s.slice('dsound cue lost: '.length).split(' ')[0];
      state.lostCues.add(cue);
      state.lostCueLines.push(s);
    }
    if (s.startsWith('dsound virtual: ')) state.virtualSummary = s;
    if (s.startsWith('heap peak:')) state.heapPeaks.push(s);
  });
  page.on('pageerror', e => {
    const msg = 'pageerror: ' + (e?.message || String(e));
    logStream.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${msg}`);
    state.pageErrors.push(msg);
  });
  page.on('crash', () => {
    const msg = 'page crashed';
    logStream.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${msg}`);
    state.pageErrors.push(msg);
  });
}

async function waitForControl(page, targetLevel, stopAt, rec, { allowComicEsc = true } = {}) {
  let comicAt = 0, lastEsc = 0, controlSince = 0, strayAt = 0;
  while (Date.now() < stopAt && !rec.stopLines.length && !rec.pageErrors.length) {
    const s = await readState(page);
    if (s) {
      if (s.mode === 2) {
        rec.comicSeen = true;
        if (!comicAt) comicAt = Date.now();
        if (allowComicEsc && Date.now() - comicAt >= 3500 && Date.now() - lastEsc >= 2500) {
          lastEsc = Date.now();
          await page.focus('#screen').catch(() => {});
          await page.keyboard.press('Escape', { delay: 100 }).catch(() => {});
          rec.comicTaps = (rec.comicTaps || 0) + 1;
        }
      } else {
        comicAt = 0;
      }
      if (s.level === targetLevel && s.inControl && s.ffState !== 'running') {   // autoplay() ignores a call while the last one hands Max back
        if (!controlSince) controlSince = Date.now();
        if (Date.now() - controlSince >= 750) return { ok: true, state: s, controlAt: controlSince };
      } else {
        controlSince = 0;
      }
      // Playing another level for 5 s: the game went back (a death reload), waiting longer changes nothing.
      strayAt = s.inControl && s.level && s.level !== targetLevel ? strayAt || Date.now() : 0;
      if (strayAt && Date.now() - strayAt >= 5000) break;
      if (s.statusStop) {
        rec.stopLines.push('page status=stop');
        break;
      }
    }
    await sleep(120);
  }
  return { ok: false, state: await readState(page) };
}

async function waitForSaveOpfs(page, expectedLevel, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const res = await page.evaluate(async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const save = await root.getDirectoryHandle('save');
        const dir = await save.getDirectoryHandle('Max Payne Savegames');
        const fh = await dir.getFileHandle('savegame001.mps');
        const f = await fh.getFile();
        const list = window.MPLaunch?.saves ? await window.MPLaunch.saves() : [];
        const slot1 = list.find(x => x.id === '1') || null;
        return { size: f.size, slot1 };
      } catch {
        return null;
      }
    }).catch(() => null);
    if (res && res.size > 0 && (!res.slot1 || res.slot1.level === expectedLevel)) return res;
    await sleep(250);
  }
  return null;
}

async function clearOpfsSaves(page) {
  await page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry('save', { recursive: true }).catch(() => {});
      localStorage.clear();
      sessionStorage.clear();
    } catch {}
  }).catch(() => {});
}

async function runSingleMap(level, idx, order, opts, outDir, port, workerTag = '') {
  const expectedNext = idx + 1 < order.length ? order[idx + 1] : 'menu';
  const lastLevel = idx === order.length - 1;
  const dir = join(outDir, level);
  mkdirSync(dir, { recursive: true });
  const reuseProfile = !!workerTag;
  const tag = workerTag || `-camp-${level}`;
  const pdir = profileDir(port, tag);
  if (!reuseProfile) rmSync(pdir, { recursive: true, force: true });

  const t0 = Date.now();
  const stopAt = t0 + (lastLevel && !opts.skipExit ? Math.max(opts.secs, 420) : opts.secs) * 1000;
  const logLines = [];
  const rec = {
    level, expectedNext, port,
    reachedControl: false, timeToControlS: null, blankControl: '',
    savedOk: false, saveBytes: 0, saveLevel: '',
    loadedOk: false, loadTimeS: null, loadedLevel: '', blankLoaded: '',
    exit: opts.skipExit ? 'untested' : '', exitTimeS: null, creditsSeen: false,
    comicSeen: false, comicTaps: 0,
    stopLines: [], msgBoxes: [], pageErrors: [],
    lostCues: new Set(), lostCueLines: [], virtualSummary: '',
    heapPeaks: [], jsHeapMB: null, wasmMB: null, gpu: '',
    error: '', status: 'FAIL',
  };

  let browser;
  try {
    const envParts = ['RN_SOUNDLOG=1', 'RN_HEAPPEAK=1'];
    const baseUrl = `http://127.0.0.1:${port}/?level=${level}&nolauncher=1&nomovies=1&env=${encodeURIComponent(envParts.join(','))}`;
    browser = await launchGate(baseUrl, { profileTag: tag });
    const page = browser.pages()[0] || await browser.newPage();
    if (reuseProfile) {
      // Wipe OPFS saves on the same origin before booting so every map starts with an empty save dir while keeping Chrome's wasm code cache warm.
      await page.goto(`http://127.0.0.1:${port}/notice.html`, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await clearOpfsSaves(page);
    }
    await attachMemoryHook(page);
    attachListeners(page, rec, logLines, t0);

    // 1. Enter as chapter menu does (?level=<id> -> MPLaunch.apply chapter: gm_init + s_modeswitch + !@skipcomic + !@inv)
    const navT0 = Date.now();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const ctl = await waitForControl(page, level, Math.min(stopAt, Date.now() + 140000), rec);
    if (!ctl.ok) {
      rec.error = `never reached control (last=${JSON.stringify(ctl.state)})`;
      await page.screenshot({ path: join(dir, 'fail.png') }).catch(() => {});
      return finish();
    }
    rec.reachedControl = true;
    rec.timeToControlS = round((ctl.controlAt - navT0) / 1000);
    rec.gpu = ctl.state.gpu;
    rec.jsHeapMB = ctl.state.jsHeapMB;
    rec.wasmMB = ctl.state.wasmMB;

    // 2. Picture at control + blank check
    await page.screenshot({ path: join(dir, 'control.png'), timeout: 5000 });
    rec.blankControl = await blankPicture(page);
    if (rec.blankControl) {
      rec.error = `control ${rec.blankControl}`;
      return finish();
    }

    // 3. Save (F5 -> OPFS savegame001.mps)
    await page.focus('#screen');
    await page.keyboard.press('F5', { delay: 100 });
    const saved = await waitForSaveOpfs(page, level, 20000);
    if (!saved) {
      rec.error = 'F5 quicksave did not appear in OPFS';
      await page.screenshot({ path: join(dir, 'save_fail.png') }).catch(() => {});
      return finish();
    }
    rec.savedOk = true;
    rec.saveBytes = saved.size;
    rec.saveLevel = saved.slot1?.level || level;
    await sleep(500);
    await flushSoundReport(page);

    // 4. Reload page & load that exact OPFS save (S_LoadGame(1) + s_modeswitch(game))
    const loadStart = Date.now();
    const loadJump = 'x_modeswitch->S_LoadGame(1);|x_modeswitch->s_modeswitch(game);';
    const loadUrl = `http://127.0.0.1:${port}/?nolauncher=1&nomovies=1&env=${encodeURIComponent(`RN_SOUNDLOG=1,RN_HEAPPEAK=1,RN_JUMP=${loadJump}`)}`;
    await page.goto(loadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const loaded = await waitForControl(page, level, Math.min(stopAt, Date.now() + 150000), rec);
    if (!loaded.ok) {
      rec.error = `loaded save never reached control (last=${JSON.stringify(loaded.state)})`;
      await page.screenshot({ path: join(dir, 'load_fail.png') }).catch(() => {});
      return finish();
    }
    rec.loadedOk = true;
    rec.loadTimeS = round((loaded.controlAt - loadStart) / 1000);
    rec.loadedLevel = loaded.state.level;
    await page.screenshot({ path: join(dir, 'loaded.png'), timeout: 5000 });
    rec.blankLoaded = await blankPicture(page);
    if (rec.blankLoaded) {
      rec.error = `loaded ${rec.blankLoaded}`;
      return finish();
    }

    // 5. Take the level's exit to the next map (unless --skip-exit)
    if (!opts.skipExit) {
      const exitStart = Date.now();
      await page.evaluate(lv => {
        window.__campRouteError = '';
        window.MPFF.autoplay(lv).catch(e => { window.__campRouteError = String(e); });
      }, level);

      let lastEsc = 0, comicSince = 0, creditsShot = false, turboCredits = false, diedAtExit = false;
      while (Date.now() < stopAt && !rec.stopLines.length && !rec.pageErrors.length) {
        const s = await readState(page);
        if (s) {
          if (s.routeError) { rec.error = 'routeError: ' + s.routeError; break; }
          diedAtExit = isDead(s);
          if (s.statusStop) { rec.stopLines.push('page status=stop'); break; }
          if (lastLevel) {
            // Ending sequence on part3_level7: final comic (mode 2) -> End_Credits (mode 3, no control) -> menu (mode 1)
            if (s.mode === 2) {
              if (!comicSince) comicSince = Date.now();
              if (Date.now() - comicSince >= 3500 && Date.now() - lastEsc >= 2500) {
                lastEsc = Date.now();
                await page.focus('#screen').catch(() => {});
                await page.keyboard.press('Escape', { delay: 100 }).catch(() => {});
                rec.comicTaps++;
              }
            } else {
              if (comicSince && s.mode === 3) {
                // Just left the ending graphic novel -> End_Credits rolling!
                rec.creditsSeen = true;
                if (!creditsShot) {
                  await sleep(2500);
                  await page.screenshot({ path: join(dir, 'credits.png'), timeout: 5000 }).catch(() => {});
                  creditsShot = true;
                }
                if (!turboCredits) {
                  turboCredits = true;
                  await page.evaluate(() => window.MPFF?.send?.(['!maxpayne_gamemode->gm_changeglobalgamespeed(4, 0);'], 5000)).catch(() => {});
                }
              }
              comicSince = 0;
            }
            if (s.mode === 1) {
              rec.exit = 'menu';
              rec.exitTimeS = round((Date.now() - exitStart) / 1000);
              break;
            }
          } else {
            if (s.next && s.next !== level) {
              rec.exit = s.next;
              rec.exitTimeS = round((Date.now() - exitStart) / 1000);
              break;
            }
            if (s.level && s.level !== level) {
              rec.exit = s.level;
              rec.exitTimeS = round((Date.now() - exitStart) / 1000);
              break;
            }
          }
        }
        await sleep(150);
      }
      await page.screenshot({ path: join(dir, 'end.png'), timeout: 5000 }).catch(() => {});
      if (diedAtExit) rec.error ||= DEAD_EXIT;
      if (!rec.exit && !rec.error && !rec.stopLines.length && !rec.pageErrors.length) {
        rec.error = `deadline (${opts.secs}s) without exit`;
      }
    }

    await flushSoundReport(page);
    const fin = await readState(page);
    if (fin) {
      rec.jsHeapMB = fin.jsHeapMB ?? rec.jsHeapMB;
      rec.wasmMB = fin.wasmMB ?? rec.wasmMB;
    }
  } catch (e) {
    rec.error ||= e?.message || String(e);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (!reuseProfile) rmSync(pdir, { recursive: true, force: true });
    finish();
  }

  function finish() {
    const out = {
      ...rec,
      lostCues: [...rec.lostCues],
      lostCueCount: rec.lostCues.size,
    };
    const exitBad = !opts.skipExit && out.exit !== expectedNext;
    const bad = out.stopLines.length || out.pageErrors.length || out.error || !out.reachedControl || !out.savedOk || !out.loadedOk || exitBad;
    out.status = bad ? 'FAIL' : 'PASS';
    writeFileSync(join(dir, 'console.log'), logLines.join('\n') + '\n');
    writeFileSync(join(dir, 'result.json'), JSON.stringify(out, null, 2) + '\n');
    return out;
  }

  return JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
}

// `levels` is one unbroken run of the campaign order: all of it, or the part named by --levels.
async function runChain(levels, order, opts, outDir, port) {
  const dir = join(outDir, 'chain');
  mkdirSync(dir, { recursive: true });
  const tag = '-camp-chain';
  const pdir = profileDir(port, tag);
  rmSync(pdir, { recursive: true, force: true });

  const t0 = Date.now();
  const logLines = [];
  const rec = {
    mode: 'chain', port, maps: [],
    stopLines: [], msgBoxes: [], pageErrors: [],
    lostCues: new Set(), lostCueLines: [], virtualSummary: '',
    heapPeaks: [], error: '', status: 'FAIL',
  };

  let browser;
  try {
    const startUrl = `http://127.0.0.1:${port}/?level=${levels[0]}&nolauncher=1&nomovies=1&env=${encodeURIComponent('RN_SOUNDLOG=1,RN_HEAPPEAK=1')}${process.env.GATE_QUERY ? '&' + process.env.GATE_QUERY : ''}`;   // GATE_QUERY: more page switches
    browser = await launchGate(startUrl, { profileTag: tag });
    const page = browser.pages()[0] || await browser.newPage();
    await attachMemoryHook(page);
    if (opts.trace) await attachTrace(page);
    attachListeners(page, rec, logLines, t0);
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    for (const level of levels) {
      const i = order.indexOf(level);
      const expectedNext = i + 1 < order.length ? order[i + 1] : 'menu';
      const lastLevel = i === order.length - 1;
      const mStart = Date.now();
      const mStop = mStart + (lastLevel ? 420000 : 240000);
      const mRec = {
        idx: i + 1, level, expectedNext,
        reachedControl: false, timeS: null, blank: '',
        exit: '', exitS: null,
        jsHeapMB: null, wasmMB: null, lastHeapPeak: '',
        hp: null, enemies: null, lostCuesCount: 0,
        error: '', status: 'FAIL',
      };

      const ctl = await waitForControl(page, level, mStop, rec, { allowComicEsc: true });
      if (!ctl.ok) {
        mRec.error = `never reached control (last=${JSON.stringify(ctl.state)})`;
        await page.screenshot({ path: join(dir, `${String(i + 1).padStart(2, '0')}_${level}_fail.png`) }).catch(() => {});
        rec.maps.push(mRec);
        rec.error = `${level}: ${mRec.error}`;
        break;
      }
      mRec.reachedControl = true;
      mRec.timeS = round((ctl.controlAt - mStart) / 1000);
      mRec.jsHeapMB = ctl.state.jsHeapMB;
      mRec.wasmMB = ctl.state.wasmMB;
      mRec.lastHeapPeak = rec.heapPeaks.at(-1) || '';
      mRec.hp = ctl.state.hp != null ? +ctl.state.hp.toFixed(1) : null;
      mRec.enemies = ctl.state.enemies;
      mRec.lostCuesCount = rec.lostCues.size;

      await page.screenshot({ path: join(dir, `${String(i + 1).padStart(2, '0')}_${level}.png`), timeout: 5000 }).catch(() => {});
      mRec.blank = await blankPicture(page);
      if (mRec.blank) {
        mRec.error = mRec.blank;
        rec.maps.push(mRec);
        rec.error = `${level}: ${mRec.blank}`;
        break;
      }

      const exitStart = Date.now();
      await page.evaluate(lv => {
        window.__campRouteError = '';
        window.MPFF.autoplay(lv).catch(e => { window.__campRouteError = String(e); });
      }, level);

      let comicSince = 0, lastEsc = 0, creditsShot = false, turboCredits = false, diedAtExit = false;
      while (Date.now() < mStop && !rec.stopLines.length && !rec.pageErrors.length) {
        const s = await readState(page);
        if (s) {
          if (s.routeError) { mRec.error = 'routeError: ' + s.routeError; break; }
          diedAtExit = isDead(s);
          if (s.statusStop) { rec.stopLines.push('page status=stop'); break; }
          if (lastLevel) {
            if (s.mode === 2) {
              if (!comicSince) comicSince = Date.now();
              if (Date.now() - comicSince >= 3500 && Date.now() - lastEsc >= 2500) {
                lastEsc = Date.now();
                await page.focus('#screen').catch(() => {});
                await page.keyboard.press('Escape', { delay: 100 }).catch(() => {});
              }
            } else {
              if (comicSince && s.mode === 3) {
                if (!creditsShot) {
                  await sleep(2500);
                  await page.screenshot({ path: join(dir, '25_credits.png'), timeout: 5000 }).catch(() => {});
                  creditsShot = true;
                }
                if (!turboCredits) {
                  turboCredits = true;
                  await page.evaluate(() => window.MPFF?.send?.(['!maxpayne_gamemode->gm_changeglobalgamespeed(4, 0);'], 5000)).catch(() => {});
                }
              }
              comicSince = 0;
            }
            if (s.mode === 1) {
              mRec.exit = 'menu';
              mRec.exitS = round((Date.now() - exitStart) / 1000);
              await page.screenshot({ path: join(dir, '26_end_menu.png'), timeout: 5000 }).catch(() => {});
              break;
            }
          } else if (s.level && s.level !== level) {
            // In chain mode, wait until the engine has actually switched into the next map (or comic of next map)
            mRec.exit = s.level;
            mRec.exitS = round((Date.now() - exitStart) / 1000);
            break;
          } else if (s.mode === 2 && s.next && s.next !== level) {
            // Entered opening comic for next map; let next iteration's waitForControl skip comic and confirm control
            mRec.exit = s.next;
            mRec.exitS = round((Date.now() - exitStart) / 1000);
            break;
          }
        }
        await sleep(150);
      }

      if (diedAtExit) mRec.error ||= DEAD_EXIT;
      if (!mRec.exit && !mRec.error) mRec.error = 'exit timeout or stop';
      mRec.status = (!mRec.error && mRec.exit === expectedNext && !rec.stopLines.length && !rec.pageErrors.length) ? 'PASS' : 'FAIL';
      rec.maps.push(mRec);
      console.log(`CHAIN [${String(i + 1).padStart(2, '0')}/25] ${mRec.status} ${level} -> ${mRec.exit || '-'} ctl=${mRec.timeS}s exit=${mRec.exitS}s js=${mRec.jsHeapMB}MB wasm=${mRec.wasmMB}MB ${mRec.lastHeapPeak} ${mRec.error}`);
      if (mRec.status !== 'PASS') {
        rec.error = `${level}: ${mRec.error || rec.stopLines[0] || rec.pageErrors[0]}`;
        break;
      }
    }

    await flushSoundReport(page);
  } catch (e) {
    rec.error ||= e?.message || String(e);
  } finally {
    if (browser) await browser.close().catch(() => {});
    rmSync(pdir, { recursive: true, force: true });
  }

  const out = {
    ...rec,
    totalS: round((Date.now() - t0) / 1000),
    lostCues: [...rec.lostCues],
    lostCueCount: rec.lostCues.size,
    status: (!rec.error && !rec.stopLines.length && !rec.pageErrors.length && rec.maps.length === levels.length && rec.maps.every(m => m.status === 'PASS')) ? 'PASS' : 'FAIL',
  };
  writeFileSync(join(dir, 'console.log'), logLines.join('\n') + '\n');
  writeFileSync(join(dir, 'result.json'), JSON.stringify(out, null, 2) + '\n');
  return out;
}

// Verify the real in-game Root -> Jump to Chapter menu (and optional cheats mask, e.g. 6 = All Weapons + Inf Ammo)
async function runChapterMenuCheck(level, cheatsMask, outDir, port) {
  const dir = join(outDir, `chapter-menu-${level}`);
  mkdirSync(dir, { recursive: true });
  const tag = `-camp-menu-${level}`;
  const pdir = profileDir(port, tag);
  rmSync(pdir, { recursive: true, force: true });

  // Part + index inside the in-game Jump to Chapter menu (tools/ras.py LEVELS)
  const PARTS = [
    ['part0_level1', 'part1_level1', 'part1_level1b', 'part1_level2', 'part1_level2b', 'part1_level3', 'part1_level3b', 'part1_level4', 'part1_level5', 'part1_level6'],
    ['part2_level0', 'part2_level1', 'part2_level2', 'part2_level2b', 'part2_level3', 'part2_level4'],
    ['part3_level1', 'part3_level2', 'part3_level2b', 'part3_level3', 'part3_level4', 'part3_level5', 'part3_level5b', 'part3_level6', 'part3_level7'],
  ];
  let partIdx = -1, chapIdx = -1;
  for (let p = 0; p < PARTS.length; p++) {
    const k = PARTS[p].indexOf(level);
    if (k >= 0) { partIdx = p; chapIdx = k; break; }
  }
  if (partIdx < 0) throw new Error(`unknown level for chapter-menu: ${level}`);

  const t0 = Date.now();
  const logLines = [];
  const rec = {
    mode: 'chapter-menu', level, cheatsMask,
    reachedControl: false, timeToControlS: null, blank: '',
    stopLines: [], msgBoxes: [], pageErrors: [],
    lostCues: new Set(), lostCueLines: [], virtualSummary: '', heapPeaks: [],
    error: '', status: 'FAIL',
  };
  const key = async (page, k, n = 1) => {
    for (let i = 0; i < n; i++) {
      await page.keyboard.down(k); await sleep(90);
      await page.keyboard.up(k); await sleep(260);
    }
  };
  let browser;
  try {
    const env = ['RN_SOUNDLOG=1', 'RN_JUMPLOG=1'];
    if (cheatsMask) env.push(`RN_JUMP=@cheats:${cheatsMask}`);
    const url = `http://127.0.0.1:${port}/?nolauncher=1&nomovies=1&env=${encodeURIComponent(env.join(','))}`;
    browser = await launchGate(url, { profileTag: tag });
    const page = browser.pages()[0] || await browser.newPage();
    attachListeners(page, rec, logLines, t0);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Wait for main menu (mode === 1)
    for (const end = Date.now() + 90000; Date.now() < end && !rec.stopLines.length; await sleep(150)) {
      const s = await readState(page);
      if (s?.mode === 1) break;
    }
    await sleep(2000);
    await page.mouse.click(8, 8);
    // Root menu: Down x3 = Jump to Chapter (Tutorial is item 0, Part I is 1, Part II is 2, Part III is 3)
    await key(page, 'ArrowDown', 3); await key(page, 'Enter'); await sleep(600);
    await key(page, 'ArrowDown', partIdx + 1); await key(page, 'Enter'); await sleep(600);
    await key(page, 'ArrowDown', chapIdx);
    const clickAt = Date.now();
    await key(page, 'Enter');

    const ctl = await waitForControl(page, level, Date.now() + 180000, rec, { allowComicEsc: true });
    if (!ctl.ok) {
      rec.error = `chapter menu never reached control (last=${JSON.stringify(ctl.state)})`;
    } else {
      rec.reachedControl = true;
      rec.timeToControlS = round((ctl.controlAt - clickAt) / 1000);
      if (cheatsMask) {
        await page.evaluate(m => {
          for (let i = 0; i < 5; i++) if ((m >> i) & 1) window.__mpCoop?.setCheat?.(i, true);
        }, cheatsMask);
        await sleep(3000);
      }
      await page.screenshot({ path: join(dir, 'play.png'), timeout: 5000 });
      rec.blank = await blankPicture(page);
      await flushSoundReport(page);
    }
  } catch (e) {
    rec.error ||= e?.message || String(e);
  } finally {
    if (browser) await browser.close().catch(() => {});
    rmSync(pdir, { recursive: true, force: true });
  }
  const out = {
    ...rec, lostCues: [...rec.lostCues], lostCueCount: rec.lostCues.size,
    status: (!rec.error && !rec.stopLines.length && !rec.pageErrors.length && rec.reachedControl && !rec.blank) ? 'PASS' : 'FAIL',
  };
  writeFileSync(join(dir, 'console.log'), logLines.join('\n') + '\n');
  writeFileSync(join(dir, 'result.json'), JSON.stringify(out, null, 2) + '\n');
  console.log(`CHAPTER_MENU ${out.status} ${level} cheats=${cheatsMask} ctl=${out.timeToControlS}s stops=${out.stopLines.length} err=${out.error || '-'}`);
  return out;
}

const { values: opts } = parseArgs({
  options: {
    dist: { type: 'string', default: 'build/pkg-next' },
    mode: { type: 'string', default: 'per-map' },
    levels: { type: 'string', default: '' },
    jobs: { type: 'string', default: '2' },
    secs: { type: 'string', default: '300' },
    'port-base': { type: 'string', default: '6060' },
    out: { type: 'string', default: 'out/campaign' },
    cheats: { type: 'string', default: '0' },
    trace: { type: 'boolean', default: false },
    'skip-exit': { type: 'boolean', default: false },
  },
});

const dist = resolve(opts.dist);
if (!existsSync(join(dist, 'index.html'))) throw new Error(`package missing index.html: ${dist}`);
const portBase = Number(opts['port-base']);
if (!Number.isInteger(portBase) || portBase < 6060 || portBase > 6179) throw new Error('port-base must be in 6060..6179');
const jobs = Math.min(2, Math.max(1, Number(opts.jobs)));
const secs = Number(opts.secs);
const skipExit = !!opts['skip-exit'];
const outDir = resolve(opts.out);
mkdirSync(outDir, { recursive: true });

const order = loadOrder();
const requested = opts.levels ? opts.levels.split(',').filter(Boolean) : order;
for (const l of requested) if (!order.includes(l)) throw new Error(`unknown level: ${l}`);
const levels = order.filter(l => requested.includes(l));

const srv = await createPkgServer(dist, portBase);
console.log(`campaign_gate: serving ${dist} on http://127.0.0.1:${portBase}/ (mode=${opts.mode}, jobs=${jobs}, skipExit=${skipExit})`);

let exitCode = 0;
try {
  if (opts.mode === 'per-map') {
    const results = new Array(levels.length);
    const workerCount = Math.min(jobs, levels.length);
    const tags = Array.from({ length: workerCount }, (_, w) => `-camp-w${w}`);
    for (const tag of tags) rmSync(profileDir(portBase, tag), { recursive: true, force: true });
    let next = 0;
    try {
      await Promise.all(tags.map(async tag => {
        while (next < levels.length) {
          const i = next++;
          const lv = levels[i];
          const ordIdx = order.indexOf(lv);
          const r = await runSingleMap(lv, ordIdx, order, { secs, skipExit }, outDir, portBase, tag);
          results[i] = r;
          console.log(`${r.status} ${lv} ctl=${r.timeToControlS ?? '-'}s save=${r.savedOk}(${r.saveBytes}B) load=${r.loadedOk}(${r.loadTimeS ?? '-'}s) exit=${r.exit || '-'}(${r.exitTimeS ?? '-'}s) lostSnd=${r.lostCueCount} stop=${r.stopLines[0] || r.pageErrors[0] || r.error || '-'}`);
        }
      }));
    } finally {
      for (const tag of tags) rmSync(profileDir(portBase, tag), { recursive: true, force: true });
    }
    writeFileSync(join(outDir, 'per-map-results.json'), JSON.stringify({ dist, portBase, skipExit, results }, null, 2) + '\n');
    exitCode = results.some(r => r.status !== 'PASS') ? 1 : 0;
  } else if (opts.mode === 'chain') {
    const from = order.indexOf(levels[0]);
    if (levels.some((l, k) => l !== order[from + k])) throw new Error('--mode chain needs --levels without gaps');
    const r = await runChain(levels, order, { secs, trace: opts.trace }, outDir, portBase);
    exitCode = r.status === 'PASS' ? 0 : 1;
  } else if (opts.mode === 'chapter-menu') {
    const r = await runChapterMenuCheck(levels[0], Number(opts.cheats), outDir, portBase);
    exitCode = r.status === 'PASS' ? 0 : 1;
  } else {
    throw new Error(`unknown mode: ${opts.mode}`);
  }
} finally {
  srv.closeAllConnections?.();
  srv.close();
}
process.exit(exitCode);
