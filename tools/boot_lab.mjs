#!/usr/bin/env node
// Time from the URL to the game's menu on a slow line, for several ideas in one run. No game files here: the live site is the
// origin (GET only, each file once, kept in --cache), its beacons and co-op calls are swallowed. The line is one HTTP/2 connection with
// a round trip and a rate that all responses share in turns, so an idea that changes the order of the downloads shows its real gain.
// Usage: node tools/boot_lab.mjs [--ideas live,NAME,..] [--mbps 20] [--rtt 80] [--runs 2] [--query ''] [--device desktop|phone] [--dist build/pkg-X] [--port 5950]
// An idea is a list of files replaced by this checkout's web/<file> (WEB) or edits of the page (EDIT), below. Prints one row per idea:
// ff = the first picture (telemetry ff_ms), menu = the game's menu mode reached, MB = downloaded when the menu came, all in seconds.
import http2 from 'node:http2';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const a = process.argv, arg = (k, d) => { const i = a.indexOf('--' + k); return i > 0 ? a[i + 1] : d; };
const SITE = 'https://maxpayne.cc', MBPS = +arg('mbps', 20), RTT = +arg('rtt', 80), RUNS = +arg('runs', 2), PORT = +arg('port', 5950), DIST = arg('dist', '');
const CACHE = arg('cache', 'build/boot-lab'), PHONE = arg('device', 'desktop') === 'phone', QUERY = arg('query', '');
mkdirSync(CACHE, { recursive: true });
// The site's page is minified: the same edits as web/index.html's, on its text.
const FIRST = ['P.then(()=>MPCrash.mark("img"),()=>{});', 'P.then(()=>MPCrash.mark("img"),()=>{});window.MPFirst=Promise.allSettled([w,P]);'];
const HELD = ['const e=await fetch(t.u,t.range?{headers:{Range:t.range}}:void 0);', 'const _h=await window.MPFiles?.held.get(t.u),_f=t.off||0,e=_h?new Response(t.exact?_h:_h.slice(_f,_f+t.cap),{status:t.exact?200:206}):await fetch(t.u,t.range?{headers:{Range:t.range}}:void 0);'];
const LATER = ['oe.rnSplitControl?.preload().catch(()=>{}),dropBoot()', 'Promise.all(MPFiles.held.values()).then(()=>oe.rnSplitControl?.preload()).catch(()=>{}),dropBoot()'];
const IDEAS = {
  live: {},                                                        // the site as it is
  behind: { WEB: ['opfs.js'], EDIT: [FIRST, HELD, LATER] },                // this checkout: the engine starts before the boot pack and the bundles
};
for (const d of arg('packages', '').split(',').filter(Boolean)) IDEAS[d] = { DIR: d };   // whole packages (tools/build_public.py --cdn), served as the site does
function local(dir, p, range) {
  const f = join(dir, decodeURIComponent(p === '/' ? '/index.html' : p)), z = p.startsWith('/game-z/') ? ['', 'gzip'] : /^\/(packs|img)\/.*\.br$/.test(p) ? ['', 'br'] : [['.br', 'br'], ['.gz', 'gzip']].find(([x]) => !range && !/^\/packs\//.test(p) && existsSync(f + x));
  if (!z && !existsSync(f)) return { status: 404, body: Buffer.from('') };
  let body = readFileSync(z ? f + z[0] : f), cr; const m = /bytes=(\d+)-(\d*)/.exec(range || '');
  if (m) { const all = body.length, end = Math.min(all - 1, m[2] ? +m[2] : all - 1); body = body.subarray(+m[1], end + 1); cr = `bytes ${m[1]}-${end}/${all}`; }
  return { status: m ? 206 : 200, type: TYPES[p === '/' ? 'html' : p.split('.').pop()], enc: z?.[1], cr, cc: /^\/(b|out|packs)\//.test(p) ? 'public, max-age=31536000, immutable' : 'no-cache', body };
}
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', woff2: 'font/woff2', tsv: 'text/plain' };
const key = (u, r) => join(CACHE, createHash('sha1').update(u + '|' + (r || '')).digest('hex'));
async function origin(path, range) {
  const k = key(path, range);
  if (!existsSync(k + '.json')) {
    const h = join(CACHE, 'h' + process.pid + Math.random()), out = k + '.body';
    execFileSync('curl', ['-s', '-o', out, '-D', h, '-H', 'Accept-Encoding: br', ...(range ? ['-H', 'Range: ' + range] : []), SITE + path]);
    const t = readFileSync(h, 'utf8').replace(/\r/g, ''), g = n => new RegExp('^' + n + ': (.*)$', 'im').exec(t)?.[1]; rmSync(h);
    writeFileSync(k + '.json', JSON.stringify({ status: +/^HTTP\S* (\d+)/m.exec(t)[1], type: g('content-type'), enc: g('content-encoding'), cc: g('cache-control'), cr: g('content-range') }));
  }
  return { ...JSON.parse(readFileSync(k + '.json')), body: readFileSync(k + '.body') };
}
for (const n in IDEAS) IDEAS[n].name = n;
if (process.env.LAB_LOG) setInterval(() => console.error('  line', Math.round(performance.now() - t0), 'sent', (sent / 1e6).toFixed(1), 'open', active.map(x => `${x.p.split('/').pop()} ${x.at}/${x.body.length} buf ${x.st.writableLength}`).join(', ')), 1000);
const active = [];                       // responses in flight, served 16 KB each in turns
let tokens = 0, last = performance.now(), sent = 0;
setInterval(() => {
  const now = performance.now(); tokens = Math.min(tokens + (now - last) * MBPS * 125, MBPS * 125 * 100); last = now;
  while (active.length && (MBPS === 0 || tokens > 0)) {
    const s = active.shift(); if (s.st.destroyed) continue;
    const c = s.body.subarray(s.at, s.at + 16384); s.at += c.length; tokens -= c.length; sent += c.length;
    if (s.at >= s.body.length) s.st.end(c); else { s.st.write(c); active.push(s); }
  }
}, 2);
let idea = IDEAS.live, log = [], t0 = 0;
setTimeout(() => { console.log('boot_lab: gave up after 5 minutes'); process.exit(1); }, 300000);
const crt = join(CACHE, 'k.pem'); if (!existsSync(crt)) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=localhost', '-keyout', crt, '-out', crt + '.c'], { stdio: 'ignore' });
// Trusted by its key, not by ignoring errors: Chrome caches nothing from a page with a certificate error.
const SPKI = createHash('sha256').update(new X509Certificate(readFileSync(crt + '.c')).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const srv = http2.createSecureServer({ key: readFileSync(crt), cert: readFileSync(crt + '.c') });
srv.on('sessionError', () => {});
srv.on('stream', (st, h) => { answer(st, h).catch(() => { /* the page closed while its answer was on the way */ }); });
async function answer(st, h) {
  st.on('error', () => {});
  const path = h[':path'], p = path.split('?')[0], iso = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
  const start = performance.now(); await new Promise(r => setTimeout(r, RTT));
  if (h[':method'] === 'POST' || /^\/(crash|coop|room|lobb|relay|ws)/.test(p)) { st.respond({ ':status': 204, ...iso }); return st.end(); }
  let o; try {
    const f = p.split('/').pop(), dist = DIST && join(DIST, p + '.br');
    if (idea.DIR) o = local(idea.DIR, p, h.range);
    else if (idea.SED?.[f]) { let b = readFileSync('web/' + f, 'utf8'); for (const [x, y] of idea.SED[f]) { if (!b.includes(x)) throw new Error('SED not found: ' + x); b = b.replace(x, () => y); } o = { status: 200, type: 'text/javascript', body: Buffer.from(b), cc: 'no-cache' }; }
    else if (idea.WEB?.includes(f)) o = { status: 200, type: TYPES[f.split('.').pop()], body: readFileSync('web/' + f), cc: 'no-cache' };
    else if (dist && existsSync(dist) && /\.wasm$/.test(p)) o = { status: 200, type: 'application/wasm', enc: 'br', cc: 'public, max-age=31536000, immutable', body: readFileSync(dist) };
    else o = await origin(p, h.range);
    if (p === '/' && idea.EDIT) { let s = (o.enc === 'br' ? (await import('node:zlib')).brotliDecompressSync(o.body) : o.body).toString(); for (const [x, y] of idea.EDIT) { if (!s.includes(x)) throw new Error('EDIT not found: ' + x); s = s.replace(x, () => y); } o = { ...o, enc: '', body: Buffer.from(s) }; }
  } catch (e) { console.error(p, e.message); o = { status: 500, body: Buffer.from('') }; }
  if (st.destroyed || st.closed) return;
  st.respond({ ':status': o.status, ...iso, 'content-type': o.type || 'application/octet-stream', 'content-length': o.body.length, 'cache-control': o.cc || 'no-cache', ...(o.enc ? { 'content-encoding': o.enc } : {}), ...(o.cr ? { 'content-range': o.cr } : {}) });
  st.on('close', () => log.push([p + (h.range ? ' ' + h.range : ''), Math.round(start - t0), Math.round(performance.now() - t0), o.body.length]));
  o.body.length ? active.push({ st, p, body: o.body, at: 0 }) : st.end();
}
srv.listen(PORT, '127.0.0.1');
// A page that hangs its own main thread answers nothing, not even a timeout: the browser is killed from outside after 60 s.
async function visit() {
  const tmp = mkdtempSync('/tmp/mp-lab-'); log = []; sent = 0;
  const b = await chromium.launchPersistentContext(tmp, { executablePath: `${process.env.HOME}/.local/bin/chrome-bot`, headless: true, args: ['--mute-audio', '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist', `--ignore-certificate-errors-spki-list=${SPKI}`],
    ...(PHONE ? { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36', viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 720 } }) });
  const dog = setTimeout(() => { console.log(`${idea.name}: the page hung`); try { execFileSync('pkill', ['-9', '-f', tmp]); } catch {} }, 60000);
  try {
    const p = b.pages()[0], stop = [];
    if (process.env.LAB_LOG) p.on('console', m => console.error(Math.round(performance.now() - t0), m.text().slice(0, 150)));
    p.on('console', m => /STOP|JS error/.test(m.text()) && stop.push(m.text().slice(0, 160)));
    await p.addInitScript(() => { const m = window.__m = {}; let v; Object.defineProperty(window, 'MPCrash', { configurable: true, get: () => v, set: x => { v = x; const f = x.mark; x.mark = (k, t) => { m[k] ??= Math.round(t ?? performance.now()); return f(k, t); }; } });
      const i = setInterval(() => { const M = window.RN_M, g = M?._rn_gamestate_addr?.() >>> 2; if (g && m.ff && M.HEAPU32[g + 3] === 1) { m.menu = Math.round(performance.now()); clearInterval(i); } }, 10); });
    if (a.includes('--film')) {                // what the player sees: one picture each 300 ms, named by its time after navigation
      const c = await b.newCDPSession(p); let at = 0;
      c.on('Page.screencastFrame', e => { const t = performance.now() - t0; if (t - at > 300) { at = t; writeFileSync(join(CACHE, `film_${names.indexOf(idea.name)}_${String(Math.round(t)).padStart(6, '0')}.jpg`), Buffer.from(e.data, 'base64')); } c.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {}); });
      await c.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 480 });
    }
    t0 = performance.now(); await p.goto(`https://localhost:${PORT}/${QUERY}`, { waitUntil: 'commit' });
    await p.waitForFunction(() => window.__m.menu, null, { timeout: 40000, polling: 50 }).catch(() => stop.push('no menu'));
    const mb = sent / 1e6, m = await p.evaluate(() => window.__m); if (stop.length) stop.push((await p.evaluate(() => document.querySelector('#bootmsg')?.textContent + ' | ' + [...document.querySelectorAll('#log *')].slice(-3).map(x => x.textContent).join(' | '))).slice(0, 300));
    return { ...m, mb, stop, log };
  } catch (e) { return { mb: sent / 1e6, stop: [e.message.slice(0, 120)], log }; } finally { clearTimeout(dog); await b.close().catch(() => {}); rmSync(tmp, { recursive: true, force: true }); }
}
const med = x => x.sort((p, q) => p - q)[x.length >> 1], names = arg('packages', '') ? arg('packages', '').split(',') : arg('ideas', 'live').split(',');
const rows = Object.fromEntries(names.map(n => [n, []]));
idea = IDEAS[names[0]]; { const w = await visit(); if (w.stop.length) console.log('first visit:', w.stop.join(' ; ')); }       // fills the cache: not counted
for (let r = 0; r < RUNS; r++) for (const n of names) { idea = IDEAS[n]; rows[n].push(await visit()); }
console.log(`${MBPS || 'no limit'} Mbit/s, ${RTT} ms, ${PHONE ? 'phone' : 'desktop'}, median of ${RUNS}`);
for (const n of names) { const v = rows[n], s = k => (med(v.map(x => x[k] ?? NaN)) / 1000).toFixed(2); console.log(n.padEnd(14), `wasm ${s('wasm')} img ${s('img')} ff ${s('ff')} menu ${s('menu')} | ${med(v.map(x => x.mb)).toFixed(1)} MB`, v.flatMap(x => x.stop).slice(0, 2).join(' ; ')); }
if (a.includes('--log')) for (const x of rows[names.at(-1)].at(-1).log.sort((p, q) => p[1] - q[1])) if (x[3] > 20000) console.log('  ', ...x);
process.exit(0);
