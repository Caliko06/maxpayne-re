// The game on the CPU renderer, headless with the GPU off, as the browsers that offer neither WebGPU nor WebGL 2 see it.
// Usage: node tools/soft_run.mjs "<page url>" <shot.png> [seconds of play] [gpu]     ("gpu": leave the GPU on, for the comparison shot)
// Prints whether WebGPU / WebGL 2 exist, the renderer's own numbers, and the presented fps of steady play (walking and turning).
import { chromium } from 'playwright';
import { homedir, cpus, loadavg } from 'node:os';
import { join } from 'node:path';
const [url, shot, secs = '15', gpu] = process.argv.slice(2), port = new URL(url).port;
const off = ['--disable-gpu', '--disable-software-rasterizer', '--disable-webgl', '--disable-webgl2', '--disable-features=WebGPU,Translate,MediaRouter,OptimizationHints'];
const on = ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'];
const b = await chromium.launchPersistentContext(`build/chrome-soft-${port}`, { headless: true, executablePath: join(homedir(), '.local/bin/chrome-bot'), viewport: { width: 1280, height: 720 },
  args: [...(gpu ? on : off), '--mute-audio', '--no-first-run', '--disable-extensions', '--disable-sync', '--disable-background-networking'] });
let stop = false;
try {
  const page = b.pages()[0] || await b.newPage();
  page.on('console', m => { const s = m.text(); if (/STOP|soft|adapter|rror|\[boot\] (profile|memory)/.test(s)) console.log(s.slice(0, 260)); if (/^STOP/.test(s)) stop = true; });
  page.on('pageerror', e => { console.log('pageerror ' + e.message); stop = true; });
  await page.goto(url);
  console.log('page:', await page.evaluate(async () => { const c = document.createElement('canvas'); return JSON.stringify({ webgpu: navigator.gpu ? !!(await navigator.gpu.requestAdapter().catch(() => null)) : false, webgl2: !!c.getContext('webgl2'), isolated: crossOriginIsolated, cores: navigator.hardwareConcurrency }); }));
  const level = new URL(url).searchParams.has('level'), t0 = Date.now();
  while (!stop && Date.now() - t0 < 60000 && !await page.evaluate(level => {
    if (!level) return (window.RN_PACE?.shown || 0) > 60;
    const M = window.RN_M, b = M && M._rn_gamestate_addr && M._rn_gamestate_addr() >>> 2; if (!b) return false;
    const u = M.HEAPU32, f = u[b + 4]; return u[b + 3] === 3 && (f & 3) === 3 && ((f >> 8) & 15) === 1 && !!(u[b + 351] & 1);
  }, level)) await page.waitForTimeout(200);
  console.log(`steady after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await page.mouse.click(640, 360); await page.waitForTimeout(3000); await page.screenshot({ path: shot });
  const n0 = await page.evaluate(() => [performance.now(), RN_PACE.shown]), keys = level ? ['KeyW', 'KeyD', 'KeyS', 'KeyA'] : [], end = Date.now() + 1000 * secs;
  for (let k = 0; Date.now() < end && !stop; k++) { const key = keys[k % 4]; if (key) await page.keyboard.down(key); if (level) await page.mouse.move(640 + 200 * Math.sin(k), 360); await page.waitForTimeout(900); if (key) await page.keyboard.up(key); }
  const n1 = await page.evaluate(() => [performance.now(), RN_PACE.shown]);
  await page.screenshot({ path: shot.replace('.png', '.end.png') });
  console.log(`RESULT ${new URL(url).search} ${((n1[1] - n0[1]) * 1000 / (n1[0] - n0[0])).toFixed(1)} fps presented over ${secs} s; ${cpus()[0].model}, load ${loadavg()[0].toFixed(1)}`);
} finally { await b.close(); }
process.exitCode = stop ? 1 : 0;
