// Live maxpayne.cc with this checkout's guide.html and index.html: shots of the guide (desktop, phone) and of the boot
// screen with its guide link. Prints the guide's word count and whether the link is visible.
import { readFileSync } from 'node:fs';
import { launchGate } from '../webgate.mjs';
const out = process.env.RN_SHOTS || 'build';
const browser = await launchGate('https://maxpayne.cc/');
const fulfil = (page, file, type) => page.route(new RegExp('maxpayne\\.cc/' + file.replace('.', '\\.') + '(\\?|$)'), r => r.fulfill({ status: 200,
  contentType: type, body: readFileSync('web/' + file, 'utf8'), headers: { 'Cross-Origin-Resource-Policy': 'same-origin' } }));
const wait = s => new Promise(r => setTimeout(r, s * 1000));
const page = browser.pages()[0] || await browser.newPage();
await fulfil(page, 'guide.html', 'text/html');
const index = readFileSync('web/index.html', 'utf8').replace('<head>', '<head>\n<script>window.RN_PUBLIC=1</script>').replace('href="manifest.json"', 'href="app.webmanifest"');
await page.route(/maxpayne\.cc\/(\?.*)?$/, r => r.fulfill({ status: 200, contentType: 'text/html', body: index,
  headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' } }));
for (const [w, h, name] of [[1280, 900, 'desktop'], [390, 844, 'phone']]) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto('https://maxpayne.cc/guide.html'); await wait(2);
  await page.screenshot({ path: `${out}/guide-${name}.png` });
  await page.screenshot({ path: `${out}/guide-${name}-full.png`, fullPage: true });
}
const words = await page.evaluate(() => document.body.innerText.split(/\s+/).filter(Boolean).length);
await page.setViewportSize({ width: 1280, height: 800 });
await page.goto('https://maxpayne.cc/'); await wait(1.5);
const link = await page.evaluate(() => { const a = document.querySelector('#boot a[href="/guide.html"]'); if (!a) return null; const r = a.getBoundingClientRect();
  return { text: a.textContent, visible: r.width > 0 && r.height > 0 && getComputedStyle(a).visibility !== 'hidden', y: Math.round(r.y) }; });
await page.screenshot({ path: `${out}/boot-guide.png` });
await wait(40);
const stop = await page.evaluate(() => document.getElementById('status')?.textContent);
await page.screenshot({ path: `${out}/boot-after.png` });
console.log('SEO ' + JSON.stringify({ words, link, stop, title: await page.title() }));
await browser.close();
