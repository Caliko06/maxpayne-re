// Production-like HTTP/2 TLS server for firstframe_cdp.mjs (fixes missing 'scripts'/'stale' CC in r2sim.mjs).
// Usage: node tools/firstframe_srv.mjs <dist> <port> [cert-prefix]
import http2 from 'node:http2';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, closeSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
import { join, resolve, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const [dist, port, certArg] = [resolve(process.argv[2]), +process.argv[3], process.argv[4]];
if (!port || port === 5181) throw new Error('a test port, never 5181');
const tools = dirname(fileURLToPath(import.meta.url));
const cls = new Map(Object.entries(JSON.parse(execFileSync(process.env.PYTHON || 'python3', ['-c', `
import sys, json; sys.path.insert(0, sys.argv[1]); import upload_r2 as u; from pathlib import Path
print(json.dumps({r: w for w, rows in u.plan(Path(sys.argv[2]))[0].items() for r, _ in rows}))`, tools, dist], { maxBuffer: 1 << 28 }))));
const DAY = 'public, max-age=86400', YEAR = 'public, max-age=31536000, immutable', NO = 'no-cache';
const CC = { game: DAY, assets: DAY, img: DAY, page: NO, engine: YEAR, scripts: YEAR, stale: NO, gamez: YEAR, packs: YEAR };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.tsv': 'text/tab-separated-values', '.wasm': 'application/wasm', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain', '.webp': 'image/webp' };
const TEXT = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg', '.txt', '.tsv']);
const br = new Map();
let log = [];
const cert = resolve(certArg || join(dist, '../r2sim-cert'));
if (!existsSync(cert + '.pem')) {
  mkdirSync(dirname(cert), { recursive: true });
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', cert + '.key', '-out', cert + '.pem', '-days', '365', '-subj', '/CN=maxpayne.test'], { stdio: 'ignore' });
}

http2.createSecureServer({ key: readFileSync(cert + '.key'), cert: readFileSync(cert + '.pem'), settings: { initialWindowSize: 6 << 20 } }, async (q, s) => {
  const url = decodeURIComponent(q.url.split('?')[0]);
  if (url === '/__log') {
    if (q.method === 'POST') { log = []; s.writeHead(204); return s.end(); }
    s.writeHead(200, { 'content-type': 'application/json' });
    return s.end(JSON.stringify(log));
  }
  const rel = url === '/' ? 'index.html' : url.slice(1);
  const isSeed = rel.startsWith('seed/') && existsSync(join(dist, rel));
  const c = isSeed ? 'seed' : cls.get(rel);
  const row = { t: Date.now(), path: '/' + rel, range: q.headers.range || '', status: 0, bytes: 0, cls: c || '' };
  log.push(row);
  const h = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
  if (q.method === 'POST') { let b = ''; for await (const x of q) b += x; row.status = 204; row.body = b.slice(0, 4000); s.writeHead(204, h); return s.end(); }
  if (!c) { row.status = 404; s.writeHead(404, { ...h, 'content-length': 0 }); return s.end(); }
  let file = join(dist, rel);
  const ext = extname(rel).toLowerCase();
  h['cache-control'] = CC[c] || DAY;
  h['content-type'] = c === 'gamez' || c === 'packs' || c === 'img' ? 'application/octet-stream' : MIME[ext] || 'application/octet-stream';
  if (c === 'engine' || (c === 'seed' && existsSync(file + '.br'))) { file += '.br'; h['content-encoding'] = 'br'; }
  else if (c === 'packs' || c === 'img') h['content-encoding'] = 'br';
  else if (c === 'gamez') h['content-encoding'] = 'gzip';
  const st = statSync(file);
  h.etag = `"${st.mtimeMs.toString(16)}-${st.size.toString(16)}"`;
  h['accept-ranges'] = 'bytes'; h.vary = 'Accept-Encoding';
  if (q.headers['if-none-match'] === h.etag) { row.status = 304; row.end = Date.now(); s.writeHead(304, h); return s.end(); }
  let a = 0, n = st.size, body = null; row.status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(q.headers.range || '');
  if (m && c !== 'engine') { a = m[1] ? +m[1] : st.size - +m[2]; const b = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1; n = b - a + 1; row.status = 206; h['content-range'] = `bytes ${a}-${b}/${st.size}`; }
  else if (TEXT.has(ext) && !h['content-encoding']) { const k = h.etag + rel; body = br.get(k) || brotliCompressSync(readFileSync(file), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }); br.set(k, body); n = body.length; h['content-encoding'] = 'br'; }
  h['content-length'] = n; s.writeHead(row.status, h);
  if (q.method === 'HEAD') return s.end();
  const fd = body ? 0 : openSync(file, 'r'), CH = 1 << 20;
  let gone = false; s.on('close', () => { gone = true; });
  for (let o = 0; o < n && !gone;) {
    const k = Math.min(CH, n - o), buf = body ? body.subarray(o, o + k) : Buffer.allocUnsafe(k);
    if (!body) readSync(fd, buf, 0, k, a + o);
    if (!s.write(buf) && !gone) await new Promise(r => { s.once('drain', r); s.once('close', r); });
    o += k; row.bytes += k;
  }
  if (!body) closeSync(fd);
  row.end = Date.now(); s.end();
}).listen(port, '127.0.0.1', () => console.log(`ffsrv ${dist} https://127.0.0.1:${port}`));
