// Which voices a level plays and what the subtitle shows, in one headless run: node tools/subs/play_test.mjs <url> <seconds> <shot.png> [keys]
// keys: "20:Space,30:KeyW" taps a key at that second. The page must come from a test port (tools/serve.py, empty save dir).
// Prints every voice start/stop, every subtitle text with its second, and at the end voices that have no text. Exit 1: no voice was
// named, a voice other than an effect had no subtitle on the screen, or a gate line. Screenshots: <shot>-N.png at the first four texts.
import { launchGate, gateStop } from '../webgate.mjs';
const [url, secs, shot, keyList = ''] = process.argv.slice(2);
const browser = await launchGate(url, { profileTag: new URL(url).searchParams.get('engine') || '' });
const page = browser.pages()[0] || await browser.newPage();
let stop = '';
const t0 = Date.now(), sec = () => ((Date.now() - t0) / 1000).toFixed(1);
page.on('console', m => { const s = m.text(); if (gateStop.test(s)) { stop = s; console.log(s); } });
page.on('pageerror', e => { stop = e.message; console.log('pageerror: ' + e.message); });
const cues = [], texts = [];
await page.exposeFunction('subCue', (n, p, f) => { cues.push([n, p, Date.now()]); console.log(`${sec()} ${p ? 'play' : 'stop'} ${n}${f ? ' fresh' : ''}`); });
await page.exposeFunction('subText', async t => {
  texts.push(t); console.log(`${sec()} text ${JSON.stringify(t)}`);
  if (t && texts.filter(Boolean).length <= 4) await page.screenshot({ path: shot.replace(/\.png$/, `-${texts.filter(Boolean).length}.png`) }).catch(() => {});
});
await page.addInitScript(() => {
  let last = '';
  setInterval(() => {
    const m = window.RN_M, f = m?.rnSub;
    if (f && !f.seen) { m.rnSub = (n, p, k) => { window.subCue(n, p, k); f(n, p, k); }; m.rnSub.seen = true; }
    const t = document.getElementById('subs')?.textContent || '';
    if (t !== last) { last = t; window.subText(t); }
  }, 50);
});
await page.goto(url);
await page.mouse.click(640, 450);
const keys = keyList.split(',').filter(Boolean).map(k => k.split(':'));
while (!stop && Date.now() - t0 < secs * 1000) {
  while (keys.length && Date.now() - t0 >= keys[0][0] * 1000) { const [, k] = keys.shift(); await page.keyboard.press(k, { delay: 80 }); console.log(`${sec()} key ${k}`); }
  await new Promise(r => setTimeout(r, 100));
}
const lang = await page.evaluate(() => window.MPSubs?.lang), table = await page.evaluate(l => fetch(`subs/${l}.json`).then(r => r.json()), lang);
await page.screenshot({ path: shot });
await browser.close();
const heard = n => cues.some((c, i) => c[0] === n && c[1] && (cues.slice(i + 1).find(d => d[0] === n && !d[1])?.[2] ?? Date.now()) - c[2] > 1500);   // a skipped comic's voice stops at once
const names = [...new Set(cues.map(c => c[0]))], key = n => n.toLowerCase().split('\\').pop().replace(/\.wav$/, '');
const without = names.filter(n => !table[key(n)]), silent = names.filter(n => table[key(n)] && heard(n) && !texts.some(t => table[key(n)].some(s => t.includes(s[2]))));
console.log(`${lang}: ${names.length} voices, ${texts.filter(Boolean).length} texts; no text in the file: ${without.join(', ') || 'none'}; never on the screen: ${silent.join(', ') || 'none'}`);
process.exitCode = stop || !names.length || silent.length ? 1 : 0;
