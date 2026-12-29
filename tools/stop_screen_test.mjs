// The page's notices as behaviour (web/stop.js): the cause named for each stop, focus, keyboard, buttons, reduced motion. No engine.
// Pictures: tools/notice_shots.mjs. Usage: node tools/stop_screen_test.mjs
import { createRequire } from 'node:module'; import { readFileSync, existsSync } from 'node:fs'; import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright-core');
const b = await chromium.launch({ headless: true, executablePath: process.env.HOME + '/.local/bin/chrome-bot', args: ['--mute-audio', '--disable-gpu'] });
const H = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
const MIME = { js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json' };
const c = await b.newContext({ viewport: { width: 667, height: 375 }, reducedMotion: 'reduce' });
let iso = true;
await c.route('**/*', r => {
  const n = new URL(r.request().url()).pathname.slice(1) || 'index.html', f = 'web/' + n;
  if (n === 'out/maxpayne.js') return r.fulfill({ body: 'var MaxPayne=()=>new Promise(()=>{});', contentType: MIME.js, headers: H });
  if (!existsSync(f)) return r.fulfill({ status: 404, body: '', headers: H });
  return r.fulfill({ body: readFileSync(f), contentType: MIME[n.split('.').pop()] || 'application/octet-stream', headers: iso ? H : {} });
});
async function open(q = '', init) {
  const p = await c.newPage(); p.errs = []; p.on('pageerror', e => p.errs.push(e.message));
  if (init) await p.addInitScript(init);
  await p.goto('https://mp.test/?lang=es' + q); await p.waitForFunction(() => window.MP_PAGE); return p;
}
const stop = async (p, ...lines) => { await p.evaluate(l => l.forEach(x => line(x)), lines); await p.waitForSelector('#mpstop'); };
const focused = p => p.evaluate(() => document.activeElement.dataset.act);
const CASES = [['memory', 'STOP wasm abort: OOM'], ['memory', 'STOP gpu: out of memory (4096 bytes)'], ['gpu', 'STOP webgpu: device lost: unknown Device was destroyed'], ['net', 'STOP wasm load: Failed to fetch'],
  ['storage', 'STOP boot: QuotaExceededError: The quota has been exceeded.'], ['engine', 'STOP wasm abort: RuntimeError: unreachable'], ['engine', 'STOP call to unlifted code (at 00401234 tid 1) context {'],
  ['unknown', 'STOP something nobody wrote down'], ['game', 'STOP ExitProcess(0) (at 0040bf37 tid 1) context {', 'MessageBoxA "Error": Cannot open <level>']];
const tests = CASES.map(([kind, text, box]) => async () => {
  const p = await open(); await p.evaluate(() => setPhase(PHASE.PLAYING)); await stop(p, ...box ? [box] : [], text);
  const r = await p.evaluate(() => { const e = document.getElementById('mpstop'); return { kind: e.dataset.kind, why: e.querySelector('.nt-l').innerText, want: MP_PAGE[e.dataset.kind], text: e.innerText, status: document.getElementById('status').className, first: e.querySelector('[data-act]').dataset.act }; });
  assert.equal(r.kind, kind); assert(r.why.startsWith(r.want), r.why); assert(!/undefined/.test(r.text)); assert.equal(r.status, 'stop'); assert.equal(await focused(p), r.first);
  if (box) assert(r.why.includes('Cannot open <level>'), r.why);
  return p;
});
tests.push(async () => {                                   // Tab goes round inside; F2 shows the log and a tap on its header leaves it
  const p = await open(); await stop(p, CASES[0][1]); const n = await p.locator('#mpstop [data-act]').count(), first = await focused(p);
  await p.keyboard.press('Shift+Tab'); assert.equal(await focused(p), 'log');
  for (let i = 0; i < n; i++) await p.keyboard.press('Tab'); assert.equal(await focused(p), 'log');
  await p.keyboard.press('Enter'); assert(await p.locator('#mpstop').isHidden()); assert(await p.locator('#log').isVisible());
  await p.click('#panel header'); assert(await p.locator('#mpstop').isVisible()); assert(first);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('#mpstop [data-act]')).transitionProperty), 'none'); return p;
}, async () => {                                           // the copy says so
  const p = await open('', "Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.copied=t}}})"); await stop(p, CASES[0][1]);
  await p.click('#mpstop [data-act=report]'); assert.match(await p.evaluate(() => copied), /^Max Payne: memory\nSTOP wasm abort: OOM/); assert.equal(await p.innerText('#mpstop [data-act=report]'), await p.evaluate(() => MP_PAGE.copied)); return p;
}, async () => {                                           // the lighter version
  const p = await open(); await stop(p, CASES[0][1]); await p.click('#mpstop [data-act=lighter]'); await p.waitForURL(/profile=\w+/); return p;
}, async () => {                                           // a reload that recovers shows nothing
  const p = await open(); await p.evaluate(() => { line('STOP wasm load: requires a callable'); setPhase(PHASE.RELOADING); }); await p.waitForTimeout(1000); assert.equal(await p.locator('#mpstop').count(), 0); return p;
}, ...[1, 0].map(strikes => async () => {                  // the note about closed tries: only after stepping down
  const p = await open('', `sessionStorage.setItem('mp.ratchet.v1', JSON.stringify({cur:'compact',armed:true,at:Date.now(),strikes:${strikes},floor:''}))`); await p.waitForTimeout(500);
  assert.equal(await p.evaluate(() => [...document.querySelectorAll('.mp-notice')].some(x => x.textContent === MP_PAGE.killed)), !!strikes); return p;
}));
let bad = 0;
const run = async t => { let p; try { p = await t(); assert.deepEqual(p.errs, []); } catch (e) { bad++; console.log('FAIL', e.stack.split('\n').slice(0, 9).join('\n')); } await p?.close(); };
for (let i = 0; i < tests.length; i += 4) await Promise.all(tests.slice(i, i + 4).map(run));
iso = false; await run(async () => {                       // a browser that cannot run it
  const p = await open('', "sessionStorage.setItem('mpCoi','1'); delete WebAssembly.Suspending"); await p.waitForSelector('#mpstop');
  assert.equal(await p.innerText('#mpstop h1').then(s => s.toLowerCase()), await p.evaluate(() => MP_PAGE.no.toLowerCase())); assert(await p.evaluate(() => /not cross-origin isolated/.test(allLog.join('\n')))); return p;
});
console.log(bad ? `FAIL ${bad} of ${tests.length + 1}` : `PASS ${tests.length + 1}`); await b.close(); process.exitCode = bad ? 1 : 0;
