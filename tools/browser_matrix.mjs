// Track B: Firefox (1572) and WebKit (2388) headless tests via Playwright on part0_level1.
// Muted, own temporary profile, never touches the real Safari or Firefox app.
// Usage: node tools/browser_matrix.mjs [--port 6245] [--dist build/public-cdn] [--out out/browser-matrix] [--secs 90]
import { mute } from './lab/mute.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { blankPicture, gateStop } from './webgate.mjs';

const require = createRequire(import.meta.url);
const { firefox, webkit } = require('playwright');

const argv = process.argv.slice(2);
const opt = { port: 6245, dist: 'build/public-cdn', out: 'out/browser-matrix', secs: 90, level: 'part0_level1' };
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
mkdirSync(opt.out, { recursive: true });

const srv = spawn('python3', ['tools/static_server.py', String(opt.port), opt.dist], { stdio: 'ignore' });
const cleanup = () => { try { srv.kill(); } catch {} };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });
for (let n = 0; n < 60 && !await fetch(`http://127.0.0.1:${opt.port}/`).then(r => r.ok, () => 0); n++) await sleep(100);

const jtexSrc = readFileSync(new URL('../web/jtex.js', import.meta.url), 'utf8');
const midSrc = readFileSync(new URL('../web/midframe.js', import.meta.url), 'utf8');

async function testBrowser(name, engine, query = '') {
  const tag = query ? `${name}_${query.replace(/[^a-z0-9]/gi, '_')}` : name;
  const prof = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  let browser = null, ctx = null;
  const logs = [], stops = [], soundErrors = [], reqFailed = [];
  const t0 = Date.now();
  try {
    if (name === 'firefox') {
      ctx = await engine.launchPersistentContext(prof, {
        headless: true,
        viewport: { width: 1280, height: 720 },
        firefoxUserPrefs: {
          'media.volume_scale': '0.0',
          'dom.webgpu.enabled': true,
        },
      });
    } else {
      browser = await engine.launch({ headless: true });
      ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } }); await mute(ctx);
    }
    const page = ctx.pages()[0] || await ctx.newPage();
    page.on('console', m => {
      const s = m.text();
      logs.push(s);
      if (gateStop.test(s) || /^webgpu: /.test(s)) stops.push(s);
      if (/audio|dsound|AudioContext|worklet|sound/i.test(s) && /err|fail|block|not mixed|never filled|refus|warn|unsup/i.test(s)) soundErrors.push(s);
    });
    page.on('pageerror', e => stops.push('pageerror: ' + e.message));
    page.on('requestfailed', r => reqFailed.push(`${r.url()} (${r.failure()?.errorText || 'failed'})`));

    // First probe capabilities on the origin
    await page.goto(`http://127.0.0.1:${opt.port}/robots.txt`);
    const caps = await page.evaluate(async () => {
      const c = {
        ua: navigator.userAgent,
        crossOriginIsolated: globalThis.crossOriginIsolated,
        sab: typeof SharedArrayBuffer !== 'undefined',
        jspi: typeof WebAssembly?.Suspending === 'function',
        hasGpu: !!navigator.gpu,
        adapter: null,
        features: [],
        limits: {},
        webgl2: null,
      };
      try {
        const cv = document.createElement('canvas');
        const gl = cv.getContext('webgl2');
        if (gl) {
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          c.webgl2 = {
            version: gl.getParameter(gl.VERSION),
            renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
            vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
          };
        }
      } catch (e) { c.webgl2 = { error: e.message }; }
      if (navigator.gpu) {
        try {
          const ad = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility' }).catch(() => navigator.gpu.requestAdapter());
          if (ad) {
            c.adapter = { vendor: ad.info?.vendor, architecture: ad.info?.architecture, device: ad.info?.device, description: ad.info?.description };
            c.features = [...ad.features].sort();
            for (const k of ['maxComputeWorkgroupSizeX', 'maxComputeInvocationsPerWorkgroup', 'maxStorageBuffersPerShaderStage', 'maxStorageBufferBindingSize', 'maxBufferSize']) c.limits[k] = ad.limits[k];
          }
        } catch (e) { c.adapter = { error: e.message }; }
      }
      return c;
    });

    // If browser exposes WebGPU, also test MidFrame.WGSL & jtex BC7 shader compilation
    let wgslCheck = null;
    if (caps.adapter && !caps.adapter.error) {
      await page.addScriptTag({ content: jtexSrc });
      await page.addScriptTag({ content: midSrc });
      wgslCheck = await page.evaluate(async ({ jtexCode }) => {
        const res = { errors: [], compiled: {} };
        try {
          const ad = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility' }).catch(() => navigator.gpu.requestAdapter());
          const core = ad.features.has('core-features-and-limits');
          const bc = ad.features.has('texture-compression-bc');
          const req = [...(core ? ['core-features-and-limits'] : []), ...(bc ? ['texture-compression-bc'] : [])];
          const dev = await ad.requestDevice(req.length ? { requiredFeatures: req } : {});
          dev.addEventListener('uncapturederror', e => res.errors.push(e.error.message));
          for (const nm of ['DECODE', 'MIP', 'ALPHA', 'BC7']) {
            const code = new RegExp(`const ${nm} = \`([\\s\\S]*?)\`;`).exec(jtexCode)?.[1];
            const mod = dev.createShaderModule({ code });
            const info = await mod.getCompilationInfo();
            res.compiled[nm] = info.messages.filter(m => m.type === 'error').map(m => `${m.lineNum}:${m.message}`);
          }
          const midMod = dev.createShaderModule({ code: MidFrame.WGSL });
          const mi = await midMod.getCompilationInfo();
          res.compiled.MidFrame = mi.messages.filter(m => m.type === 'error').map(m => `${m.lineNum}:${m.message}`);
          dev.destroy();
        } catch (e) { res.errors.push(e.message); }
        return res;
      }, { jtexCode: jtexSrc });
    }

    // Now load the real game on part0_level1
    const url = `http://127.0.0.1:${opt.port}/?level=${opt.level}${query ? '&' + query : ''}`;
    await page.goto(url);
    let state = { reached: false, boot: 1, lite: null, shown: 0, mode: -1 };
    let reachedMs = null;
    while (Date.now() - t0 < opt.secs * 1000) {
      if (stops.some(s => gateStop.test(s) || /^pageerror:/.test(s))) break;
      state = await page.evaluate(lvl => {
        const bootEl = document.getElementById('boot');
        const boot = bootEl && getComputedStyle(bootEl).display !== 'none' ? 1 : 0;
        const stopUi = document.getElementById('status')?.className === 'stop';
        const bootMsg = document.getElementById('bootmsg')?.textContent || '';
        const logText = document.getElementById('log')?.innerText || '';
        const M = window.RN_M;
        const shown = window.RN_PACE?.shown || 0;
        let mode = -1, fl = 0, lv = '', ctrl = 0;
        if (M?._rn_gamestate_addr) {
          const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32;
          if (b) {
            mode = u[b + 3]; fl = u[b + 4]; ctrl = u[b + 351] & 1;
            for (let k = 0; k < 32 && M.HEAPU8[(b + 32) * 4 + k]; k++) lv += String.fromCharCode(M.HEAPU8[(b + 32) * 4 + k]);
          }
        }
        const steady = mode === 3 && (fl & 3) === 3 && ((fl >> 8) & 15) === 1 && lv === lvl;
        const litePlay = !!window.MP_LITE && !boot && /first frame|present|game/i.test(logText);
        return { reached: (steady && !boot && shown >= 4) || litePlay, steady, boot, stopUi, bootMsg, shown, lite: !!window.MP_LITE, mode, fl: fl & 0xfff, ctrl, lv };
      }, opt.level).catch(() => state);
      if (state.reached) { reachedMs = Date.now() - t0; break; }
      if (state.stopUi) break;
      await sleep(500);
    }
    await sleep(1500);
    const shotPath = join(opt.out, `${tag}.png`);
    await page.screenshot({ path: shotPath });
    const blank = await blankPicture(page).catch(e => 'err: ' + e.message);
    const pageLog = await page.evaluate(() => document.getElementById('log')?.innerText || '').catch(() => '');
    const allLogs = [...logs, ...pageLog.split('\n').filter(Boolean)];
    const adapterLine = allLogs.find(l => /gpu\.js: adapter/.test(l)) || '';
    const pipesLine = allLogs.find(l => /pipelines of the game compiled ahead/.test(l)) || '';
    const dsoundLines = allLogs.filter(l => /dsound|audio/i.test(l)).slice(-8);
    writeFileSync(join(opt.out, `${tag}.log`), allLogs.join('\n'));
    return { name, tag, query, caps, wgslCheck, engine: state.lite ? 'lite' : 'threads', adapterLine, pipesLine, reachedMs, state, blank, stops: stops.slice(0, 15), soundErrors: soundErrors.slice(0, 10), dsoundLines, reqFailed: reqFailed.slice(0, 10), shotPath };
  } catch (e) {
    return { name, tag, query, fatal: e.message, stops, logs: logs.slice(-20) };
  } finally {
    try { await ctx?.close(); } catch {}
    try { await browser?.close(); } catch {}
    rmSync(prof, { recursive: true, force: true });
  }
}

const results = [];
results.push(await testBrowser('firefox', firefox));
results.push(await testBrowser('webkit', webkit));
writeFileSync(join(opt.out, 'report.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.map(r => ({
  name: r.name, engine: r.engine, adapter: r.adapterLine, webgpuCap: r.caps?.adapter, features: r.caps?.features,
  wgsl: r.wgslCheck, reachedMs: r.reachedMs, state: r.state, blank: r.blank, stops: r.stops, soundErrors: r.soundErrors, dsoundLines: r.dsoundLines, fatal: r.fatal,
})), null, 2));
cleanup();
