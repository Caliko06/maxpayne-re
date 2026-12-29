// Eight faults visitors really hit, made on purpose: does the game come back by itself? Prints PASS or FAIL for each.
// GAME=<game dir> node tools/lab/faults.mjs [case,case,...]   PORT=5251 (own port), OUT=build/faults. Serves this checkout's web/ and web/out.
// Two processes with their own PORT at most: with three on a busy Mac nothing booted. Headless and muted (launchGate).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate, blankPicture } from '../webgate.mjs';

const PHASE = 'now';
const LIMIT = (+process.env.LIMIT || 90) * 1000;   // the time to reach play: a busy Mac needs 38 s for the tutorial, 40 s gave false failures
const ONLY = process.argv[2] ? new Set(process.argv[2].split(',')) : null;
const PORT = +(process.env.PORT || 5251);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = path.resolve(process.env.OUT || 'build/faults');
const REPO = path.resolve(import.meta.dirname, '../..');
const GAME = process.env.GAME;
if (!GAME || PORT < 5186) { console.log('GAME=<game dir> is needed, and a PORT from 5186 up'); process.exit(2); }
const SAVE = path.join(path.dirname(path.resolve(GAME)), `save-${PORT}`);   // the test port's own saves (tools/serve.py)

fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(SAVE, { recursive: true, force: true });
fs.mkdirSync(SAVE, { recursive: true });

const srv = spawn('python3', ['-u', path.join(REPO, 'tools/serve.py'), GAME, String(PORT)], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});
const cleanup = () => { try { srv.kill(); } catch {} };
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(1); });
for (let k = 0; k < 60; k++) {
  try { const r = await fetch(`${BASE}/`); if (r.ok) break; } catch {}
  await sleep(150);
}

async function runCase(name, fn) {
  if (ONLY && !ONLY.has(name)) return null;
  const tag = `-${PHASE}-${name}`;
  const prof = path.join(REPO, `build/chrome-gate-${PORT}${tag}`);
  fs.rmSync(prof, { recursive: true, force: true });
  const ctx = await launchGate(BASE, { profileTag: tag });
  const page = ctx.pages()[0] || await ctx.newPage();
  const logs = [];
  const stops = [];
  page.on('console', m => {
    const s = m.text();
    logs.push(((performance.now())|0)+' '+s);
    if (/^(STOP|JS error:|JS rejection:)/.test(s)) stops.push(s);
  });
  page.on('pageerror', e => {
    const s = 'pageerror: ' + e.message;
    logs.push(((performance.now())|0)+' '+s);
    stops.push(s);
  });
  let res;
  try {
    res = await fn(page, ctx, logs, stops);
  } catch (e) {
    res = { pass: false, detail: 'EXCEPTION: ' + (e?.message || e) };
  }
  const shotPath = (fs.writeFileSync(OUT+'/'+name+'.txt',logs.join('\n')),path.join(OUT, `${PHASE}_${name}.png`));
  await page.screenshot({ path: shotPath, timeout: 8000 }).catch(() => {});
  const blank = await blankPicture(page).catch(e => 'err:' + e.message.split('\n')[0]);
  await ctx.close().catch(() => {});
  fs.rmSync(prof, { recursive: true, force: true });
  const out = { name, phase: PHASE, ...res, blank, stops: stops.slice(0, 4), shot: shotPath };
  console.log(`[${PHASE}] ${name}: ${out.pass ? 'PASS' : 'FAIL'} | ${out.detail} | blank=${blank || 'no'} | stops=${stops.length}`);
  if (stops.length) console.log('   stops:', stops.slice(0, 3));
  if (!out.pass) console.log('   tail:', logs.slice(-10));
  return out;
}

const stateOf = page => page.evaluate(() => {
  const s = window.MPFF?.read?.();
  return {
    mode: s?.mode || 0,
    flags: s?.flags || 0,
    fade: ((s?.flags || 0) >> 8) & 15,
    ctl: s?.control || 0,
    hp: s?.health || 0,
    level: s?.level || '',
    shown: window.RN_PACE?.shown || 0,
    t: Math.round(performance.now()),
    lose: typeof window.MPGpuLose,
    gl: !!navigator.gpu_js,
    phase: typeof appFsm === 'object' ? appFsm.phase : '',
  };
}).catch(() => ({}));

async function waitForPlay(page, maxMs = LIMIT) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const s = await stateOf(page);
    if (s.mode === 3 && s.fade === 1 && (s.ctl & 1)) return s;
    await sleep(250);
  }
  return await stateOf(page);
}

const results = [];

// 1. WebGPU rebuild fails AFTER locking cv to 'webgpu' context, then tries 1-2 have no WebGPU adapter -> try 3 switches to WebGL 2.
// BEFORE: reuses locked cv -> getContext('webgl2') returns null -> rebuild fails -> STOP!
// AFTER: requests freshCanvas() on failed rebuild -> WebGL 2 succeeds in-place, game continues without reload or stop!
results.push(await runCase('webgpu_ctx_lock', async (page, ctx, logs, stops) => {
  await page.addInitScript(() => {
    if (navigator.gpu && navigator.gpu.requestAdapter) {
      const origReq = navigator.gpu.requestAdapter.bind(navigator.gpu);
      let phase = 0; // 0=normal boot, 1=first rebuild (returns adapter whose device dies right after ctx.configure!), 2=refuse WebGPU
      window.__armLockFault = () => { phase = 1; };
      navigator.gpu.requestAdapter = async (...a) => {
        if (phase === 2) return null;
        const ad = await origReq(...a);
        if (phase === 1 && ad) {
          phase = 2;
          const origDev = ad.requestDevice.bind(ad);
          ad.requestDevice = async (...da) => {
            const dev = await origDev(...da);
            // Destroy this rebuilt device as soon as startGpu configures the canvas & checks !ready (locks cv to 'webgpu' first!)
            const origCfg = GPUCanvasContext.prototype.configure;
            GPUCanvasContext.prototype.configure = function (...ca) {
              GPUCanvasContext.prototype.configure = origCfg;
              const r = origCfg.apply(this, ca);
              dev.destroy();
              return r;
            };
            return dev;
          };
        }
        return ad;
      };
    }
  });
  await page.goto(`${BASE}/?nolauncher&level=tutorial&gpuworker=0&gpulose=1&resume=0&gpuretry=1&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const before = await waitForPlay(page, LIMIT);
  if (!(before.mode === 3 && (before.ctl & 1))) return { pass: false, detail: `never entered play: ${JSON.stringify(before)}` };
  await sleep(600);
  const a = await stateOf(page);
  await page.evaluate(() => { window.__armLockFault?.(); window.MPGpuLose?.(); });
  let fin = a;
  const t0 = Date.now();
  while (Date.now() - t0 < 18000) {
    await sleep(400);
    fin = await stateOf(page);
    if (fin.gl && fin.shown > a.shown + 15) break;
    if (stops.length) break;
  }
  const ok = fin.gl && fin.shown > a.shown + 15 && stops.length === 0;
  return { pass: ok, detail: `gl=${fin.gl} shown=${a.shown}->${fin.shown} hp=${fin.hp} in ${((Date.now() - t0) / 1000).toFixed(1)}s` };
}));

// 2. WebGL context lost with no in-place rebuild (gpuretry=0) when tab is hidden -> MPResume waits until visible, saves & reloads cleanly!
results.push(await runCase('webgl_resume', async (page, ctx, logs, stops) => {
  await page.addInitScript(() => {
    window.RN_PUBLIC = 1;
  });
  let loads = 0;
  page.on('load', () => loads++);
  await page.goto(`${BASE}/?nolauncher&level=tutorial&gl=webgl2&gpulose=1&gpuretry=0&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const before = await waitForPlay(page, LIMIT);
  if (!(before.mode === 3 && (before.ctl & 1))) return { pass: false, detail: `never entered play: ${JSON.stringify(before)}` };
  await sleep(600);
  await page.evaluate(() => {
    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    setTimeout(() => { hidden = false; document.dispatchEvent(new Event('visibilitychange')); }, 2500);
    window.MPGpuLose?.();
  });
  const t0 = Date.now();
  let fin = {};
  while (Date.now() - t0 < LIMIT) {
    if (loads >= 2) {
      fin = await stateOf(page);
      logs.push("ST "+JSON.stringify(fin)); if (fin.mode === 3 && fin.fade === 1 && (fin.ctl & 1)) break;
    }
    if (stops.length && Date.now() - t0 > 6000) break;
    await sleep(300);
  }
  if (loads >= 2 && fin.mode === 3) { await sleep(500); await page.mouse.click(640, 450); await sleep(1500); fin = await stateOf(page); }
  const resumed = logs.some(l => /resume: playing again/.test(l));
  const ok = loads >= 2 && resumed && fin.mode === 3 && fin.hp > 0 && fin.shown > 30 && stops.length === 0;
  return { pass: ok, detail: `loads=${loads} mode=${fin.mode} hp=${fin.hp} shown=${fin.shown} in ${((Date.now() - t0) / 1000).toFixed(1)}s` };
}));

// 3. HTTP 304 on game-files.json + HTTP 403 on /img/ + the first two reads of game data refused (403, 503) -> must boot & play cleanly!
results.push(await runCase('http_range_fault', async (page, ctx, logs, stops) => {
  await page.addInitScript(() => { window.RN_PUBLIC = 1; });
  let gfHits = 0, img403 = 0, rangeFails = 0;
  await ctx.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.pathname === '/game-files.json' && gfHits++ === 0) {
      return route.fulfill({ status: 304, body: '' });
    }
    if (u.pathname.startsWith('/img/') && img403 < 2) {
      img403++;
      return route.fulfill({ status: 403, body: 'Forbidden' });
    }
    if (/^\/(game|game-z|packs)\//.test(u.pathname) && rangeFails < 2) {
      rangeFails++; logs.push('FAULT ' + u.pathname + ' ' + (route.request().headers().range || 'no range'));
      return route.fulfill({ status: rangeFails === 1 ? 403 : 503, body: '' });
    }
    return route.continue();
  });
  await page.goto(`${BASE}/?nolauncher&level=tutorial&files=opfs&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const t0 = Date.now();
  let fin = {};
  while (Date.now() - t0 < LIMIT) {
    fin = await stateOf(page);
    logs.push("ST "+JSON.stringify(fin)); if (fin.mode === 3 && fin.fade === 1 && (fin.ctl & 1)) break;
    if (stops.length && Date.now() - t0 > 3000) break;
    await sleep(300);
  }
  const ok = fin.mode === 3 && (fin.ctl & 1) && stops.length === 0 && gfHits >= 2 && img403 === 2 && rangeFails === 2;
  return { pass: ok, detail: `gfHits=${gfHits} img403=${img403} rangeFails=${rangeFails} mode=${fin.mode} shown=${fin.shown}` };
}));

// 4. Stale page: pthread worker receives STALE_JS ('this page is older than the engine') on first load -> must reload cleanly & play!
results.push(await runCase('stale_worker', async (page, ctx, logs, stops) => {
  let reqN = 0, poisoned = 0;
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
  });
  await ctx.route('**/out/maxpayne.js*', async route => {
    reqN++;
    // Request 1 = <link preload> or <script src="out/maxpayne.js">, Request 2+ on first load = em-pthread worker!
    // Identify worker fetch reliably by checking if we already served the page script (reqN >= 2) and haven't poisoned yet,
    // or if sec-fetch-dest === 'worker'.
    const dest = route.request().headers()['sec-fetch-dest'] || '';
    const isWorker = dest === 'worker' || (dest !== 'script' && reqN >= 2);
    if (isWorker && poisoned === 0) {
      poisoned++;
      return route.fulfill({
        status: 200,
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
        contentType: 'text/javascript',
        body: "if (!self.document) { try { postMessage({ mpStale: 1 }); } catch {} throw new Error('this page is older than the engine'); }\n",
      });
    }
    return route.continue();
  });
  let loads = 0;
  page.on('load', () => loads++);
  await page.goto(`${BASE}/?nolauncher&level=tutorial&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const t0 = Date.now();
  let fin = {};
  while (Date.now() - t0 < LIMIT) {
    fin = await stateOf(page);
    if (loads >= 2 && fin.mode === 3 && fin.fade === 1 && (fin.ctl & 1)) break;
    if (loads < 2 && stops.length && Date.now() - t0 > 6000) break;
    await sleep(300);
  }
  const ok = poisoned >= 1 && loads >= 2 && fin.mode === 3 && (fin.ctl & 1) && stops.filter(s => !/^pageerror:/.test(s)).length === 0;
  return { pass: ok, detail: `reqN=${reqN} poisoned=${poisoned} loads=${loads} mode=${fin.mode} shown=${fin.shown}` };
}));

// 5. Transient 503 drops <script src="out/maxpayne.js"> -> must retry script load instead of 'MaxPayne is not defined'!
results.push(await runCase('maxpayne_undef', async (page, ctx, logs, stops) => {
  let dropped = 0;
  await ctx.route('**/out/maxpayne.js*', async route => {
    // Drop the initial <link preload> + <script src="out/maxpayne.js"> (no ?r= retry param) once each (first 2 hits)
    if (dropped < 2 && !route.request().url().includes('?r=')) {
      dropped++;
      return route.fulfill({ status: 503, contentType: 'text/plain', body: 'Service Unavailable' });
    }
    return route.continue();
  });
  await page.goto(`${BASE}/?nolauncher&level=tutorial&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const t0 = Date.now();
  let fin = {};
  while (Date.now() - t0 < LIMIT) {
    fin = await stateOf(page);
    logs.push("ST "+JSON.stringify(fin)); if (fin.mode === 3 && fin.fade === 1 && (fin.ctl & 1)) break;
    if (stops.length && Date.now() - t0 > 5000) break;
    await sleep(300);
  }
  const ok = dropped >= 1 && fin.mode === 3 && (fin.ctl & 1) && stops.length === 0;
  return { pass: ok, detail: `dropped=${dropped} mode=${fin.mode} shown=${fin.shown}` };
}));

// 6. Android-like 320 MB memory ceiling under GROW=1 -> must step down to 64..320 MB instead of 'no memory size fits'!
results.push(await runCase('grow_320_mem', async (page, ctx, logs, stops) => {
  await page.addInitScript(() => {
    const Orig = WebAssembly.Memory;
    WebAssembly.Memory = function (desc) {
      if (desc && desc.maximum > 320 * 16) throw new RangeError('WebAssembly.Memory(): could not allocate memory');
      return new Orig(desc);
    };
    WebAssembly.Memory.prototype = Orig.prototype;
  });
  await page.goto(`${BASE}/?nolauncher&level=tutorial&grow=1&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const t0 = Date.now();
  let fin = {};
  while (Date.now() - t0 < LIMIT) {
    fin = await stateOf(page);
    logs.push("ST "+JSON.stringify(fin)); if (fin.mode === 3 && fin.fade === 1 && (fin.ctl & 1)) break;
    if (stops.length && Date.now() - t0 > 4000) break;
    await sleep(300);
  }
  const ok = fin.mode === 3 && (fin.ctl & 1) && stops.length === 0;
  return { pass: ok, detail: `mode=${fin.mode} shown=${fin.shown} hp=${fin.hp}` };
}));

// 7. Lite engine in play + Esc (window is not defined regression check) + GPU loss!
results.push(await runCase('lite_play', async (page, ctx, logs, stops) => {
  await page.goto(`${BASE}/?engine=lite&nolauncher&level=tutorial&gpulose=1`, { waitUntil: 'commit' });
  const before = await waitForPlay(page, LIMIT);
  if (!(before.mode === 3 && (before.ctl & 1))) return { pass: false, detail: `never entered play: ${JSON.stringify(before)}` };
  await page.keyboard.press('Escape', { delay: 80 });
  await sleep(400);
  await page.keyboard.press('Escape', { delay: 80 });
  await sleep(400);
  const a = await stateOf(page);
  await page.evaluate(() => window.MPGpuLose?.());
  const t0 = Date.now();
  let fin = a;
  while (Date.now() - t0 < 15000) {
    await sleep(400);
    fin = await stateOf(page);
    if (fin.shown > a.shown + 15) break;
    if (stops.length) break;
  }
  const ok = fin.shown > a.shown + 15 && stops.length === 0;
  return { pass: ok, detail: `shown=${a.shown}->${fin.shown} mode=${fin.mode} hp=${fin.hp}` };
}));

// 8. Every <script src> of the page refused once (503): each one is asked for again in its place, and the game plays.
results.push(await runCase('scripts_refused', async (page, ctx, logs, stops) => {
  const refused = new Set();
  await ctx.route(/\.js(\?|$)/, async route => {
    const u = new URL(route.request().url());
    if (route.request().resourceType() !== 'script' || u.searchParams.has('r') || refused.has(u.pathname)) return route.continue();
    refused.add(u.pathname);
    return route.fulfill({ status: 503, contentType: 'text/plain', body: 'Service Unavailable' });
  });
  await page.goto(`${BASE}/?nolauncher&level=tutorial&mid=0&jtex=0&pipes=0`, { waitUntil: 'commit' });
  const t0 = Date.now();
  let fin = {};
  while (Date.now() - t0 < LIMIT) {
    fin = await stateOf(page);
    if (fin.mode === 3 && fin.fade === 1 && (fin.ctl & 1)) break;
    if (stops.length && Date.now() - t0 > 5000) break;
    await sleep(300);
  }
  const ok = refused.size >= 20 && refused.has('/gamepad.js') && fin.mode === 3 && (fin.ctl & 1) && stops.length === 0;
  return { pass: !!ok, detail: `refused=${refused.size} (${[...refused].join(' ')}) mode=${fin.mode} shown=${fin.shown}` };
}));

cleanup();
fs.writeFileSync(path.join(OUT, `results_${PORT}.json`), JSON.stringify(results.filter(Boolean), null, 2));
process.exit(results.filter(Boolean).every(r => r.pass) ? 0 : 1);
