// Live maxpayne.cc in phone mode with this checkout's web/gpu.js swapped in: animation frames vs game frames, shots, errors.
import { readFileSync } from 'node:fs';
import { launchGate } from '../webgate.mjs';
const browser = await launchGate('https://maxpayne.cc/', { touch: true });
const page = browser.pages()[0] || await browser.newPage();
const body = readFileSync('web/gpu.js', 'utf8');
let swapped = 0;
await page.route(/maxpayne\.cc\/gpu\.js/, r => { swapped++; r.fulfill({ status: 200, contentType: 'text/javascript', body, headers: { 'Cross-Origin-Resource-Policy': 'same-origin' } }); });
page.on('console', m => { const s = m.text(); if (/webgpu|STOP|gpu\.js|error/i.test(s)) console.log(s.slice(0, 200)); });
await page.goto('https://maxpayne.cc/');
await new Promise(r => setTimeout(r, 45000));
const r = await page.evaluate(() => new Promise(done => {
  let rafs = 0; const s0 = globalThis.RN_PACE?.shown || 0, t0 = performance.now();
  const f = t => { rafs++; if (t - t0 < 5000) requestAnimationFrame(f); else done({ rafs, shown: (globalThis.RN_PACE?.shown || 0) - s0 }); };
  requestAnimationFrame(f);
}));
for (let i = 0; i < 8; i++) await page.screenshot({ path: `build/blink-${i}.png` });
console.log('BLINK ' + JSON.stringify({ swapped, ...r }));
await browser.close();
