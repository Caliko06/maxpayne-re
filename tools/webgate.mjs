// One headless Chromium run of the page (Playwright): prints the page log until a STOP line or the timeout, then
// saves a screenshot. Usage: node tools/webgate.mjs [url] [seconds] [shot.png]
// Always headless and muted. Mac uses chrome-bot and Metal. Pod uses Vulkan. RN_GPU_ARGS / RN_CHROME override.
// The profile in build/chrome-gate-<port> persists so Chrome's code cache keeps the compiled wasm (113 MB) between runs.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const envTouch = !!process.env.RN_TOUCH && process.env.RN_TOUCH !== '0';   // RN_TOUCH=0 is off, not a truthy string
export function launchGate(url, { touch = envTouch, ignoreHTTPSErrors = false, profileTag = '' } = {}) {
  const mac = process.platform === 'darwin';
  const args = (process.env.RN_GPU_ARGS || (mac ? '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu'
    : '--use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan --use-vulkan=native --ignore-gpu-blocklist --enable-unsafe-webgpu')).split(' ');
  const lean = ['--mute-audio', '--no-first-run', '--disable-extensions', '--disable-sync', '--disable-default-apps',
    '--disable-component-update', '--disable-background-networking', '--disable-features=Translate,MediaRouter,OptimizationHints'];
  const profile = `build/chrome-gate-${new URL(url).port || 80}${profileTag}`;
  const botChrome = join(homedir(), '.local/bin/chrome-bot');
  let executablePath = process.env.RN_CHROME || undefined;
  if (!executablePath && mac && existsSync(botChrome)) executablePath = botChrome;
  if (!executablePath) {
    let pwPath = '';
    try { pwPath = chromium.executablePath(); } catch {}
    if ((!pwPath || !existsSync(pwPath)) && existsSync(botChrome)) executablePath = botChrome;
  }
  return chromium.launchPersistentContext(profile, { headless: true, ignoreHTTPSErrors,
    args: [...args, ...lean, ...(ignoreHTTPSErrors ? ['--ignore-certificate-errors'] : [])],
    executablePath, viewport: process.env.RN_VIEW ? Object.fromEntries(['width', 'height'].map((k, i) => [k, +process.env.RN_VIEW.split('x')[i]]))   // RN_VIEW=390x844: a portrait phone
      : touch ? { width: 844, height: 390 } : { width: 1280, height: 900 },
    hasTouch: touch, isMobile: touch,
    // RN_HEADERS='{"CF-Access-Client-Id":..}': pass a Cloudflare Access gate (none on maxpayne.cc since 2026-11-19).
    extraHTTPHeaders: process.env.RN_HEADERS ? JSON.parse(process.env.RN_HEADERS) : undefined });
}

// A line that fails every gate (webgate, tools/test_compact_e2e.mjs, tools/sweep.mjs): a STOP, a wasm abort or trap, a page JS
// error or rejection, a save that did not write (web/index.html rnSaveFailed), a render pipeline the GPU refused (its draws are
// skipped), a pthread past the preloaded pool (web/index.html rnPool witness). None appeared in the 25-level sweep of 2026-12-06.
export const gateStop = /^(?!ignored )(?:STOP|.*Aborted\(|.*RuntimeError|JS (?:error|rejection): |save |threads: pool exceeded|gpu\.js: pipeline refused)/;   // 'ignored ...': another page's error (web/index.html foreign())

// Why the middle of the page is no game picture ('' = it is one): one flat colour, or nearly all white. No log line says so: on
// 2026-12-15 a wrong pow() made every frame white and sweeps passed. The middle only: touch buttons sit at the edges.
// Three samples, because a fade or a muzzle flash is flat for a moment.
export async function blankPicture(page) {
  let why = '';
  for (let k = 0; k < 3; k++) {
    if (k) await new Promise(r => setTimeout(r, 400));
    const png = (await page.screenshot({ timeout: 2500 })).toString('base64');
    why = await page.evaluate(async png => {
      const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
      const im = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const x = new OffscreenCanvas(96, 54).getContext('2d');
      x.drawImage(im, im.width / 4, im.height / 4, im.width / 2, im.height / 2, 0, 0, 96, 54);
      const d = x.getImageData(0, 0, 96, 54).data, l = [];
      for (let i = 0; i < d.length; i += 4) l.push((d[i] + d[i + 1] + d[i + 2]) / 3);
      const m = l.toSorted((a, b) => a - b)[l.length >> 1], flat = l.filter(v => Math.abs(v - m) <= 4).length / l.length;
      return m >= 235 || flat > 0.99 ? `blank picture: ${Math.round(flat * 100)}% of the middle at brightness ${Math.round(m)}` : '';
    }, png);
    if (!why) break;
  }
  return why;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

async function main() {
  const url = process.argv[2] || 'http://127.0.0.1:5181/';
  const secs = Number(process.argv[3] || 120);
  const shot = process.argv[4] || 'build/webgate.png';
  // A 5th argument scripts input: "15:Enter,40:ArrowDown" taps that KeyboardEvent.code at that second; "14:click@365x354"
  // clicks the page at x,y (CSS px). A key press clicks the canvas first (focus, pointer lock); "~KeyS" does not.
  // RN_TOUCH=1: a touch screen (coarse pointer, landscape phone viewport), "14:tap@365x354" taps, "14:hold@100x300+160x300" holds a
  // finger at the first point, slides it to the second and keeps it there 1.5 s (web/touch.js).
  const keys = (process.argv[5] || '').split(',').filter(Boolean).map(k => { const [s, code] = k.split(':'); return [Number(s) * 1000, code]; });
  const touch = envTouch;
  const browser = await launchGate(url, { touch });
  const page = browser.pages()[0] || await browser.newPage();
  let stop = false;
  const t0 = Date.now();
  page.on('console', m => { const s = m.text(); console.log(s); if (gateStop.test(s)) stop = true; });
  page.on('pageerror', e => { console.log('pageerror: ' + e.message); stop = true; });
  await page.goto(url);
  // Optional bounded scenario for launcher choices and read-only guest-memory evidence.
  if (process.env.RN_GATE_SCRIPT) {
    let timer;
    try {
      const scenario = (await import(new URL('../' + process.env.RN_GATE_SCRIPT, import.meta.url))).default;
      await Promise.race([scenario(page), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('webgate scenario timeout')), Math.max(1, secs * 1000 - (Date.now() - t0))); })]);
    } catch (e) { await browser.close(); throw e; }
    finally { clearTimeout(timer); }
  }

  if (!touch) await page.mouse.click(640, 450);       // the canvas takes focus, so keys reach the game
  const cdp = touch ? await browser.newCDPSession(page) : null;
  const shotEvery = Number(process.env.RN_SHOTS || 0) * 1000; let lastShot = Date.now();
  while (!stop && Date.now() - t0 < secs * 1000) {
    while (keys.length && Date.now() - t0 >= keys[0][0]) { const [, code] = keys.shift();
      const m = /^click@(\d+)x(\d+)$/.exec(code);
      if (m) { await page.mouse.click(+m[1], +m[2]); console.log(`click ${m[1]},${m[2]}`); continue; }
      const t = /^tap@(\d+)x(\d+)$/.exec(code);
      if (t) { await page.touchscreen.tap(+t[1], +t[2]); console.log(`tap ${t[1]},${t[2]}`); continue; }
      const g = /^hold@(\d+)x(\d+)\+(\d+)x(\d+)$/.exec(code);
      if (g) {
        const at = (x, y) => [{ x, y, id: 1 }];
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(+g[1], +g[2]) });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(+g[3], +g[4]) });
        await new Promise(r => setTimeout(r, 1500));
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        console.log(`hold ${code}`); continue;
      }
      // "~KeyS" taps the key without the focusing click (a click would also press the game's mouse button 0 in a menu).
      const bare = code.startsWith('~'); if (!bare) await page.mouse.click(640, 450);
      await page.keyboard.press(bare ? code.slice(1) : code, { delay: 80 }); console.log(`key ${code}`); }
    // RN_SHOTS=<s>: also a screenshot every s seconds (<shot>-<t>.png), to see what the page shows on the way.
    if (shotEvery && Date.now() - lastShot >= shotEvery) { lastShot = Date.now(); await page.screenshot({ path: shot.replace(/\.png$/, `-${Math.round((lastShot - t0) / 1000)}.png`) }); }
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 1500));       // the log lines after the STOP
  // The page's own verdict, what the player sees: its line() and gateStop are different regexes (6bbf071 passed this gate).
  if (await page.evaluate(() => document.getElementById('status')?.className === 'stop')) { stop = true; console.log('webgate: the page shows stopped'); }
  await page.screenshot({ path: shot });
  console.log(`webgate: ${stop ? 'stopped' : 'timeout'} after ${((Date.now() - t0) / 1000).toFixed(1)} s, screenshot ${shot}`);
  await browser.close();
  process.exitCode = stop ? 1 : 0;         // 'timeout' is the pass: the run lasted its seconds with no gate line
}
