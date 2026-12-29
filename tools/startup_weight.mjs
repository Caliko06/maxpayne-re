#!/usr/bin/env node
// What a visitor downloads, by a real page on a package served as production does (tools/upload_r2.py plan + docs/hosting.md headers).
// --serve [--no-iso]: serve <dist> on --port and measure nothing.
// Usage: node tools/startup_weight.mjs <dist> [--only phone,lite,desktop] [--level part1_level1] [--port 5320] [--out out/weight]
// Three visitors, each with an empty profile and its own server: phone = Android Chrome (pthread engine), lite = an Android in-app
// browser (no COOP/COEP, JSPI engine), desktop = the launcher. Counts the bytes on the wire (br/gzip as served) up to the first menu
// (desktop: the launcher over its live level), then enters --level and reports what that adds. Exit 1 on an error or a missed step.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
import { createRequire } from 'node:module';
import { extname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop } from './webgate.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');
const a = process.argv, arg = (k, d) => { const i = a.indexOf('--' + k); return i > 0 ? a[i + 1] : d; };
const DIST = resolve(a[2]), LEVEL = arg('level', 'part1_level1'), PORT = +arg('port', 5320), OUT = arg('out', 'out/weight');
mkdirSync(OUT, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.tsv': 'text/plain', '.txt': 'text/plain', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const EDGE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg', '.txt', '.tsv']);   // what Cloudflare compresses by itself (br 4)
const cache = new Map();
function object(rel) {
  if (cache.has(rel)) return cache.get(rel);
  const f = join(DIST, rel), ext = extname(rel);
  let r = null;
  if (f.startsWith(DIST) && existsSync(f) && statSync(f).isFile()) {
    if (rel.startsWith('game/')) r = { file: f, size: statSync(f).size, type: 'application/octet-stream' };
    else {
      let body = readFileSync(f), enc = '';
      const type = TYPES[ext] || 'application/octet-stream', raw = body.length;
      if (/^out\/.*\.wasm$/.test(rel)) { body = readFileSync(f + '.br'); enc = 'br'; }
      else if (/^(packs|img)\/.*\.br$/.test(rel)) enc = 'br';
      else if (rel.startsWith('game-z/')) enc = 'gzip';
      else if (EDGE.has(ext)) { body = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }); enc = 'br'; }
      r = { body, enc, type, raw, etag: '"' + createHash('md5').update(body).digest('hex') + '"' };
    }
  }
  cache.set(rel, r);
  return r;
}
const cc = rel => /^(b\/|out\/[0-9a-f]{10}\/|game-z\/|packs\/.*\.br$)/.test(rel) ? 'public, max-age=31536000, immutable' : rel.startsWith('game/') ? 'public, max-age=86400' : 'no-cache';
function serve(port, isolated, log) {
  return new Promise(ok => { const s = createServer((q, p) => {
    const rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/$/, '/index.html').slice(1), t = Date.now(), o = q.method === 'POST' ? null : object(rel);
    const h = { 'Cross-Origin-Resource-Policy': 'same-origin', ...(isolated ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } : {}) };
    if (!o) { log.push({ t, rel, status: 404, n: 0, raw: 0 }); p.writeHead(404, { ...h, 'Content-Length': 0 }); return p.end(); }
    Object.assign(h, { 'Content-Type': o.type, 'Cache-Control': cc(rel), 'Accept-Ranges': 'bytes', ...(o.enc ? { 'Content-Encoding': o.enc } : {}), ...(o.etag ? { ETag: o.etag } : {}) });
    if (o.etag && q.headers['if-none-match'] === o.etag) { p.writeHead(304, h); return p.end(); }
    let body = o.body ?? readFileSync(o.file), status = 200;
    const m = !o.enc && /^bytes=(\d+)-(\d*)$/.exec(q.headers.range || '');
    if (m) { const size = body.length, e = Math.min(m[2] ? +m[2] : size - 1, size - 1); body = body.subarray(+m[1], e + 1); status = 206; h['Content-Range'] = `bytes ${m[1]}-${e}/${size}`; }
    h['Content-Length'] = body.length;
    if (q.method !== 'HEAD') log.push({ t, rel, status, n: body.length, raw: o.raw ?? body.length });
    p.writeHead(status, h); p.end(q.method === 'HEAD' ? undefined : body);
  }).listen(port, '127.0.0.1', () => ok(s)); });
}
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36';
const VISITORS = { phone: { mobile: 1, iso: 1, q: '?nolauncher' }, lite: { mobile: 1, iso: 0, q: '?nolauncher' }, desktop: { mobile: 0, iso: 1, q: '?launcher=1' } };
const kind = r => /\.wasm$/.test(r) ? 'wasm' : /\.js$/.test(r) ? 'js' : /\.css$|\.html$/.test(r) ? 'html+css' : /^fonts/.test(r) ? 'fonts' : /^packs/.test(r) ? 'packs' : /^img\//.test(r) ? 'game exe+dll'
  : /^(game-z\/|game\/|boot-)/.test(r) ? 'game pieces' : /^(gamefile|launcher|icon|favicon)/.test(r) && !/json$/.test(r) ? 'pictures+sounds' : 'lists';
const sum = (rows, by) => { const o = {}; for (const r of rows) { const k = by(r); o[k] = (o[k] || 0) + r.n; } return Object.fromEntries(Object.entries(o).sort((x, y) => y[1] - x[1])); };
async function visit(name, port) {
  const v = VISITORS[name], log = [], bad = [], lines = [], srv = await serve(port, v.iso, log), tmp = mkdtempSync('/tmp/mp-weight-');
  const b = await chromium.launchPersistentContext(tmp, { executablePath: `${process.env.HOME}/.local/bin/chrome-bot`, headless: true, args: ['--host-resolver-rules=MAP mp.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=http://mp.localhost:${port}`, '--mute-audio', '--use-angle=metal', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', '--autoplay-policy=no-user-gesture-required'],
    ...(v.mobile ? { userAgent: UA, viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } }) });
  const p = b.pages()[0], t0 = Date.now();
  p.on('console', m => { const s = m.text(); lines.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${s}`); if (gateStop.test(s)) bad.push(s.slice(0, 300)); });
  p.on('pageerror', e => { bad.push('PAGEERROR ' + e.message); });
  const mode = () => p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, shown: (e => !e || !e.getClientRects().length || getComputedStyle(e).opacity === '0')(document.getElementById('boot')) ? 1 : 0, live: document.querySelector('[data-live=on]') ? 1 : 0, lite: !!window.MP_LITE, fsm: window.appFsm?.phase }; }).catch(() => ({}));
  const until = async (f, ms) => { let s; for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { s = await mode(); if (f(s)) return s; } bad.push('TIMEOUT ' + JSON.stringify(s)); return s; };
  let menu, menuMs, levelRows = [];
  try {
    await p.goto(`http://mp.localhost:${port}/${v.q}`, { waitUntil: 'commit' });
    const s = await until(s => name === 'desktop' ? s.live : s.mode === 1, 60000); menuMs = Date.now() - t0;
    if (name !== 'desktop' && s.lite !== (name === 'lite')) bad.push('wrong engine');
    await sleep(3000); await p.screenshot({ path: `${OUT}/${name}_menu.png` });
    menu = log.length;
    { await p.goto(`http://mp.localhost:${port}/?nolauncher&level=${LEVEL}`, { waitUntil: 'commit' }); await until(s => s.mode === 3 && s.shown, 90000); await sleep(3000); await p.screenshot({ path: `${OUT}/${name}_level.png` }); }
    levelRows = log.slice(menu);
  } finally { await b.close().catch(() => {}); srv.closeAllConnections(); srv.close(); rmSync(tmp, { recursive: true, force: true }); }
  const rows = log.slice(0, menu); writeFileSync(`${OUT}/${name}.log`, lines.join('\n'));
  writeFileSync(`${OUT}/${name}.tsv`, log.map((r, i) => `${i < menu ? 'menu' : 'level'}\t${r.t - t0}\t${r.status}\t${r.n}\t${r.raw}\t${r.rel}`).join('\n'));
  return { name, menuMs, requests: rows.length, total: rows.reduce((s, r) => s + r.n, 0), kinds: sum(rows, r => kind(r.rel)), js: sum(rows.filter(r => /\.js$/.test(r.rel)), r => r.rel.split('/').pop()),
    jsRaw: rows.filter(r => /\.js$/.test(r.rel)).reduce((s, r) => s + r.raw, 0), top: Object.entries(sum(rows, r => r.rel)).slice(0, 14), missing: [...new Set(log.filter(r => r.status === 404).map(r => r.rel))], level: levelRows.reduce((s, r) => s + r.n, 0), bad };
}
if (a.includes('--serve')) { await serve(PORT, !a.includes('--no-iso'), []); await new Promise(() => {}); }   // only the server, for other tests
const names = arg('only', 'phone,lite,desktop').split(','), res = await Promise.all(names.map((n, i) => visit(n, PORT + i)));
const kb = n => (n / 1024).toFixed(1).padStart(9);
for (const r of res) {
  console.log(`\n== ${r.name}: menu ${kb(r.total)} KB in ${r.requests} requests, ${(r.menuMs / 1000).toFixed(1)} s | level +${kb(r.level).trim()} KB | errors ${r.bad.length} ${r.bad.slice(0, 3).join(' | ')}`);
  for (const [k, n] of Object.entries(r.kinds)) console.log(kb(n), k);
  console.log('js raw', kb(r.jsRaw).trim(), '|', Object.entries(r.js).map(([k, n]) => `${k} ${(n / 1024).toFixed(1)}`).join(', '));
  console.log('top', r.top.map(([k, n]) => `${k} ${(n / 1024).toFixed(0)}`).join(', ')); console.log('404', r.missing.join(' '));
}
writeFileSync(`${OUT}/result.json`, JSON.stringify(res, null, 1));
process.exit(res.some(r => r.bad.length) ? 1 : 0);
