// One recorded frame (tools/soft_capture.mjs) through many renderer settings, as an iPhone screen shows it: 852x393 at 3x.
//   node tools/lab/aa_sheet.mjs <a.pkt> <out dir> name=<scale>[&query] ...        e.g. live='1' msaa='1&aa=4&hidpi=1'
// scale: the recorded target times that factor (targets, viewports and clears of the packet are rewritten; 1 = as recorded).
// &dx=0.25: the picture moved by that part of a screen pixel (tools/lab/aa_crawl.mjs: what an edge does while the camera turns).
// Per variant: <name>.png (2556x1179, with the browser's own enlargement of the canvas) and GPU ms per frame (timer query, p50 of N=60).
import { createServer } from 'node:http'; import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'; import { chromium } from 'playwright';
const [pkt, out, ...vars] = process.argv.slice(2), N = +(process.env.N || 60); mkdirSync(out, { recursive: true });
const V = vars.map(v => { const [, name, k, q] = /^([\w.-]+)=([\d.]+)(.*)$/.exec(v); return { name, k: +k, q }; });
const srv = createServer((q, r) => { const u = q.url.split('?')[0];
  if (u === '/pkt') return r.end(readFileSync(pkt));
  if (/^\/[\w]+\.js$/.test(u)) { r.setHeader('content-type', 'text/javascript'); return r.end(readFileSync(new URL('../../web' + u, import.meta.url))); }
  r.setHeader('content-type', 'text/html'); r.end('<meta name=viewport content="width=device-width,initial-scale=1"><style>body{margin:0;background:#000}#screen{position:fixed;inset:0;width:100%;height:100%;object-fit:contain}</style><canvas id=screen></canvas><script src=/gpu.js></script>');
}).listen(0, '127.0.0.1');
await new Promise(r => srv.on('listening', r));
const b = await chromium.launch({ headless: true, executablePath: process.env.RN_CHROME || undefined, args: '--use-angle=metal --ignore-gpu-blocklist --mute-audio --enable-webgl-draft-extensions'.split(' ') });
const c = await b.newContext({ viewport: { width: 852, height: 393 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' });
const rows = [];
for (const v of V) {
  const p = await c.newPage(), bad = []; p.on('console', m => { const t = m.text(); if (/error|INVALID|incomplete|fail|refused/i.test(t)) bad.push(t.slice(0, 200)); }); p.on('pageerror', e => bad.push(e.message));
  await p.goto(`http://127.0.0.1:${srv.address().port}/?gpuworker=0&mid=0&gl=webgl2${v.q}`);
  const got = await p.evaluate(async ({ k, N, dx }) => {
    window.MP_DEVICE = 'phone'; window.MP_VIDEO = { up: 'rcas', sharp: .35, aniso: 8, fps: 60, gamma: 1, hidpi: true };
    const file = new Uint8Array(await (await fetch('/pkt')).arrayBuffer()), base = 4096, heap = new ArrayBuffer(base + file.length + 4096), u8 = new Uint8Array(heap), h = new Uint32Array(heap), f = new Float32Array(heap);
    u8.set(file, base); const box = 256, B = box >> 2; h[B] = 5; const list = [], big = new Map(), S = x => Math.round(x * k); let W = 0, H = 0;
    for (let p = base >> 2; h[p] === 0x4d504b54;) { const [, full, n, vl, x, u, bl, shows] = h.subarray(p, p + 8), c = 4 * (p + 8), vv = c + 4 * n, xx = vv + vl, uu = xx + x, bb = uu + u;
      const seen = new Set();
      for (let i = p + 8, e = i + n; i < e; i += 1 + (h[i] >>> 8)) { const a = i + 1, op = h[i] & 255;
        if (op === 1) { h[a + 1] = S(h[a + 1]); h[a + 2] = S(h[a + 2]); }
        else if (op === 2) for (let j = 6; j < 10; j++) h[a + j] = S(h[a + j]);
        else if (op === 3) { W = h[a + 1] = S(h[a + 1]); H = h[a + 2] = S(h[a + 2]); }
        else if (op === 4) { for (let j = 12; j < 16; j++) h[a + j] = S(h[a + j]); const o = (uu + h[a + 5]) / 4 + 1008; if (!seen.has(o)) { seen.add(o); f[o] = f[o] / k + 2 * dx / 2556; f[o + 1] = f[o + 1] / k + 2 * dx / 1179 / 3; } } }
      list.push([[c, n, vv, vl, xx, x, uu, u, bb, bl], full && shows, full]); p = (bb + bl) >> 2; }
    const cv = document.getElementById('screen'); cv.gameW = W; cv.gameH = H;
    let compiling = 0;
    const M = { HEAPU8: u8, HEAPU32: h, HEAP32: new Int32Array(heap), _rn_gpu_mailbox: () => box };
    const hook = () => { if (!window.GPUDevice || GPUDevice.prototype.hooked) return; const make = GPUDevice.prototype.createRenderPipelineAsync; GPUDevice.prototype.hooked = 1; GPUDevice.prototype.createRenderPipelineAsync = function (x) { compiling++; const q = make.call(this, x); q.finally(() => compiling--).catch(() => {}); return q; }; };
    await import('/webgpu_gl.js'); hook();
    await startGpu(M, cv, s => /fail|error|refused|bad/i.test(s) && console.log('error ' + s));
    const wait = ms => new Promise(r => setTimeout(r, ms)), raf = () => new Promise(requestAnimationFrame);
    const send = async d => { h.set(d, B + 64 + (h[B + 1] % 3) * 10); Atomics.add(M.HEAP32, B + 1, 1); const t = performance.now(); while (h[B + 32] !== h[B + 1]) { await wait(0); if (performance.now() - t > 20000) throw new Error('stuck'); } };
    for (const x of list) await send(x[0]);
    const t0 = performance.now(); do await wait(200); while (compiling && performance.now() - t0 < 20000);
    const last = list.findLast(x => x[1])[0], gl = cv.getContext('webgl2'), ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'), qs = [], ms = [];
    for (let i = 0; i < N; i++) { const q = ext && gl.createQuery(); if (q) gl.beginQuery(ext.TIME_ELAPSED_EXT, q); await send(last); await raf(); await raf(); if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); qs.push(q); } }
    await wait(300); for (const q of qs) if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) ms.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
    ms.sort((a, b) => a - b); return { target: `${W}x${H}`, canvas: `${cv.width}x${cv.height}`, n: ms.length, p50: ms[ms.length >> 1]?.toFixed(3), p90: ms[ms.length * .9 | 0]?.toFixed(3), err: gl.getError() };
  }, { k: v.k, N, dx: +(/dx=([\d.]+)/.exec(v.q)?.[1] || 0) }).catch(e => ({ fail: String(e).slice(0, 300) }));
  await p.screenshot({ path: `${out}/${v.name}.png` }); await p.close();
  rows.push({ name: v.name, ...got, bad: bad.slice(0, 2) }); console.log(JSON.stringify(rows.at(-1)));
}
writeFileSync(`${out}/sheet.json`, JSON.stringify(rows, null, 1)); await b.close(); srv.close();
