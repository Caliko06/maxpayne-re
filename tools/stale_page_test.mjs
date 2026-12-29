// An old page, kept by a cache or a restored tab, meets the server of today: it must fetch itself again and reach the new page.
// Usage: node tools/stale_page_test.mjs <package of an old build, with its index.html and scripts> [engine dir: maxpayne.{js,wasm} as control]
// Headless Chromium and WebKit, muted, own server. Two caches: the old engine js still held, or asked for again.
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import { createRequire } from 'node:module';
const { chromium, webkit } = createRequire(process.env.PW || import.meta.url)('playwright');
const [old, control] = process.argv.slice(2), here = path.dirname(new URL(import.meta.url).pathname);
const stub = Object.fromEntries(['STALE_JS', 'STALE_WASM'].map(k => [k, Buffer.from(execFileSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(here)}); import build_public as b; print(b.${k}.hex())`]) + '', 'hex')]));
const TYPE = { '.js': 'text/javascript', '.html': 'text/html', '.json': 'application/json', '.css': 'text/css', '.wasm': 'application/wasm' };
async function visit(engine, jsCached, answer) {
  const hits = { page: 0, fresh: 0 };
  const srv = http.createServer((q, r) => {
    const p = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    r.setHeader('Cross-Origin-Opener-Policy', 'same-origin'); r.setHeader('Cross-Origin-Embedder-Policy', 'require-corp'); r.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    r.setHeader('Content-Type', TYPE[path.extname(p)] || 'application/octet-stream');
    if (p === '/') {   // the first answer is the old page; the server itself only has the new one
      r.setHeader('Content-Type', 'text/html'); r.setHeader('Cache-Control', 'no-cache');
      return r.end(hits.page++ ? (hits.fresh++, '<title>NEW</title>') : fs.readFileSync(path.join(old, 'index.html')));
    }
    if (p === '/out/maxpayne.wasm') return r.end(answer.wasm);
    if (p === '/out/maxpayne.js') return r.end(jsCached ? fs.readFileSync(path.join(old, 'out/maxpayne.js')) : answer.js);
    if (p.startsWith('/img/')) return r.end(Buffer.alloc(64));   // the game's images: loaded before the engine, never run here
    const f = path.join(old, p);
    if (!f.startsWith(old) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.statusCode = 404; return r.end(); }
    r.end(fs.readFileSync(f));
  }).listen(0, '127.0.0.1');
  await new Promise(ok => srv.once('listening', ok));
  const b = await engine.launch({ headless: true, args: engine === chromium ? ['--mute-audio'] : [] }), page = await b.newPage(), log = [];
  try {
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));   // the page never reloads under a driver
    await page.route(u => u.hostname !== '127.0.0.1', r => r.abort());
    page.on('console', m => log.push(m.text()));
    await page.goto(`http://127.0.0.1:${srv.address().port}/`);
    const t = Date.now(); let ok = false;
    while (!ok && Date.now() - t < 12000) { ok = await page.title().catch(() => '') === 'NEW'; await new Promise(z => setTimeout(z, 100)); }
    return { ok, ms: Date.now() - t, stop: log.find(l => /STOP|JS error/.test(l))?.slice(0, 130) || '' };
  } finally { await b.close(); srv.close(); }
}
let bad = 0;
const real = control && { js: fs.readFileSync(path.join(control, 'maxpayne.js')), wasm: fs.readFileSync(path.join(control, 'maxpayne.wasm')) };
const rows = [chromium, webkit].flatMap(e => [true, false].flatMap(c => [...(real ? [[e, c, 'another build', real]] : []), [e, c, 'stale answer', { js: stub.STALE_JS, wasm: stub.STALE_WASM }]]));
for (const [row, r] of await Promise.all(rows.map(async row => [row, await visit(row[0], row[1], row[3])]))) {
  if (row[2] === 'stale answer' && !r.ok) bad++;
  console.log(`${row[0].name().padEnd(8)} js ${row[1] ? 'cached ' : 'fetched'} server: ${row[2].padEnd(13)} ${r.ok ? `new page in ${r.ms} ms` : 'LOST'}  ${r.stop}`);
}
console.log(bad ? `FAIL ${bad} old pages lost` : 'stale page PASS'); process.exit(bad ? 1 : 0);
