// Live maxpayne.cc with this checkout's audio.js: the worklet comes up through the output gain and the game keeps running.
import { readFileSync } from 'node:fs';
import { launchGate } from '../webgate.mjs';
const browser = await launchGate('https://maxpayne.cc/');
const page = browser.pages()[0] || await browser.newPage();
await page.route(/maxpayne\.cc\/audio\.js(\?|$)/, r => r.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync('web/audio.js', 'utf8'),
  headers: { 'Cross-Origin-Resource-Policy': 'same-origin' } }));
const errors = []; page.on('pageerror', e => errors.push(String(e).slice(0, 160)));
await page.goto('https://maxpayne.cc/');
await new Promise(r => setTimeout(r, 30000));
await page.mouse.click(400, 300); await new Promise(r => setTimeout(r, 4000));
const r = await page.evaluate(() => ({ status: document.getElementById('status')?.textContent,
  audio: (document.getElementById('log')?.textContent || '').split('\n').filter(l => /audio/i.test(l)).slice(-3) }));
console.log('AUDIO ' + JSON.stringify({ ...r, errors }));
await browser.close();
