// Pictures of the page's notices (web/stop.js, #rotate) in every language and screen shape, with no engine: out/notices/<what>_<lang>_<w>.png
// Usage: node tools/notice_shots.mjs [what,...] [lang,...] [width,...]     prints overflow and page errors
import { createRequire } from 'node:module'; import { readFileSync, existsSync, mkdirSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright-core');
const list = (i, d) => process.argv[i] && process.argv[i] !== '-' ? process.argv[i].split(',') : d;
const WHAT = list(2, ['gpu', 'memory', 'engine', 'game', 'refuse', 'guide', 'app', 'rotate', 'killed']), LANGS = list(3, ['en', 'es', 'pt', 'de', 'ru', 'pl']), W = list(4, ['667', '844', '390', '1280', '1920']);
const H = { 667: 375, 844: 390, 390: 844, 1280: 800, 1920: 1080 }, OUT = 'out/notices/'; mkdirSync(OUT, { recursive: true });
const STOP = { gpu: ['STOP webgpu: device lost: unknown'], memory: ['STOP wasm abort: OOM'], engine: ['STOP wasm abort: RuntimeError: unreachable'], game: ['MessageBoxA "Error": Cannot open level part1_level1.ldb', 'STOP ExitProcess(0) (at 0040bf37 tid 1)'] };
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ', UA = { guide: IOS + 'Version/26.1 Mobile/15E148 Safari/604.1', app: IOS + 'Mobile/15E148 Instagram 400.0', refuse: 'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36' };
const TYPE = { js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json' };
const b = await chromium.launch({ headless: true, executablePath: process.env.HOME + '/.local/bin/chrome-bot', args: ['--mute-audio', '--disable-gpu'] });
async function shot(what, lang) {
  const ws = what === 'rotate' ? ['390'] : W, size = w => ({ width: +w, height: H[w] }), c = await b.newContext({ viewport: size(ws[0]), userAgent: UA[what], hasTouch: true, deviceScaleFactor: ws[0] < 900 ? 2 : 1 }), p = await c.newPage(), errs = [];
  p.on('pageerror', e => errs.push(e.message));
  await p.addInitScript(w => { if (w === 'refuse') { sessionStorage.setItem('mpCoi', '1'); delete WebAssembly.Suspending; }
    if (w === 'guide' || w === 'app') delete Element.prototype.requestFullscreen;
    if (w === 'killed') sessionStorage.setItem('mp.ratchet.v1', JSON.stringify({ cur: 'compact', armed: true, at: Date.now(), strikes: 1, floor: '' })); }, what);
  await p.route('**/*', r => { const n = new URL(r.request().url()).pathname.slice(1) || 'index.html', f = 'web/' + n;
    const headers = what === 'refuse' ? {} : { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
    if (n === 'out/maxpayne.js') return r.fulfill({ body: 'var MaxPayne = () => new Promise(() => {});', contentType: TYPE.js, headers });
    if (n.endsWith('.wasm')) return;
    return existsSync(f) ? r.fulfill({ body: readFileSync(f), contentType: TYPE[n.split('.').pop()] || 'application/octet-stream', headers }) : r.fulfill({ status: 404, body: '', headers }); });
  await p.goto(`https://mp.test/?nolauncher&device=${what === 'rotate' ? 'phone' : 'tablet'}&lang=${lang}`); await p.waitForTimeout(700);
  if (STOP[what]) await p.evaluate(l => { setPhase(PHASE.PLAYING); window.MP_PROFILE = 'compact'; l.forEach(s => line(s)); }, STOP[what]);
  if (what === 'guide' || what === 'app') await p.evaluate(() => { startTouch({ mode: () => 1 }, document.getElementById('screen')); MPStop.open(document.getElementById('fsguide')); });
  await p.waitForTimeout(900); await p.evaluate(() => document.fonts.ready);
  for (const w of ws) { await p.setViewportSize(size(w)); if (what === 'killed') await p.evaluate(() => pageNote(T('killed'), 1e5)); await p.waitForTimeout(120);
  const over = await p.evaluate(() => { const e = [...document.querySelectorAll('.nt')].find(x => x.getClientRects().length); return e && [e.scrollHeight - e.clientHeight, e.scrollWidth - e.clientWidth]; });
  await p.screenshot({ path: `${OUT}${what}_${lang}_${w}.png` });
  if (errs.length || over?.some(x => x > 0)) console.log(what, lang, w, 'overflow', over, errs); }
  await c.close();
}
const jobs = WHAT.flatMap(x => LANGS.map(l => [x, l]));
await Promise.all(Array.from({ length: 3 }, async () => { for (let j; (j = jobs.shift());) await shot(...j).catch(e => console.log(...j, e.message.slice(0, 200))); }));
await b.close();
