// The oracle for tools/soft_replay.mjs: the same recorded packets through web/gpu.js on real WebGPU, headless, and the raw BGRA of
// the presented target through its own GPU_READ. Usage: node tools/soft_ref.mjs <out dir> <a.pkt> [b.pkt ...]   -> <out dir>/a.ref.bgra
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { launchGate } from './webgate.mjs';
const [out, ...files] = process.argv.slice(2);
let got; const srv = createServer((q, r) => {
  if (q.method === 'POST') { const b = []; q.on('data', d => b.push(d)).on('end', () => { got = Buffer.concat(b); r.end(); }); return; }
  if (q.url.startsWith('/pkt')) return r.end(readFileSync(files[+q.url.slice(4)]));
  if (q.url === '/gpu.js') { r.setHeader('content-type', 'text/javascript'); return r.end(readFileSync(new URL('../web/gpu.js', import.meta.url))); }
  r.setHeader('content-type', 'text/html'); r.end('<canvas id=screen></canvas><script src=/gpu.js></script>');
}).listen(0, '127.0.0.1', async () => {
  const url = `http://127.0.0.1:${srv.address().port}/?classic=1&gpuworker=0`, browser = await launchGate(url, { profileTag: '-ref' });
  try {
    for (let i = 0; i < files.length; i++) {
      const page = await browser.newPage(); page.on('console', m => console.log(m.text().slice(0, 200))); page.on('pageerror', e => console.log(e.message));
      await page.goto(url); got = null;
      const size = await page.evaluate(async i => {
        const file = new Uint8Array(await (await fetch('/pkt' + i)).arrayBuffer()), base = 4096, room = 32 << 20, heap = new ArrayBuffer(base + file.length + 4096 + room), u8 = new Uint8Array(heap), h = new Uint32Array(heap);
        u8.set(file, base); h[0] = 0; const box = 256, B = box >> 2; h[B] = 4;
        const M = { HEAPU8: u8, HEAPU32: h, HEAP32: new Int32Array(heap), _rn_gpu_mailbox: () => box }, list = [];
        for (let p = base >> 2; h[p] === 0x4d504b54;) { const [, full, n, v, x, u, b, shows] = h.subarray(p, p + 8), pr = full && shows, c = 4 * (p + 8), vv = c + 4 * n, xx = vv + v, uu = xx + x, bb = uu + u; list.push([[c, n, vv, v, xx, x, uu, u, bb, b], pr, full]); p = (bb + b) >> 2; }
        let compiling = 0; const make = GPUDevice.prototype.createRenderPipelineAsync;
        GPUDevice.prototype.createRenderPipelineAsync = function (x) { compiling++; const q = make.call(this, x); q.finally(() => compiling--).catch(() => {}); return q; };
        await startGpu(M, document.getElementById('screen'), s => console.log(s));
        const send = async d => { h.set(d, B + 64 + (h[B + 1] % 3) * 10); Atomics.add(M.HEAP32, B + 1, 1); while (h[B + 32] !== h[B + 1]) await new Promise(r => setTimeout(r, 1)); };
        const last = list.findLastIndex(x => x[1]);
        let rt; for (const [d] of list) for (let k = d[0] >> 2, e = k + d[1]; k < e; k += 1 + (h[k] >>> 8)) if ((h[k] & 255) === 3) rt = [h[k + 1], h[k + 2], h[k + 3]];
        // Pipelines compile in the background and their draws are skipped until then: send the drawn packets again once they are ready.
        for (let k = 0; k <= last; k++) await send(list[k][0]);
        do await new Promise(r => setTimeout(r, 300)); while (compiling);
        const before = list.slice(0, last).findLastIndex(x => x[1]), firstDraw = list.findIndex((x, i) => i > before && x[2]); for (let k = firstDraw; k <= last; k++) await send(list[k][0]);
        const dst = base + file.length + 4096 & ~4095, c = base + file.length + 63 & ~63; h.set([11 | 6 << 8, rt[0], 0, rt[1], rt[2], dst, 0], c >> 2);
        await send([c, 7, 0, 0, 0, 0, 0, 0, 0, 0]); while (!h[B + 34]) await new Promise(r => setTimeout(r, 5));
        await fetch('/', { method: 'POST', body: u8.slice(dst, dst + 4 * rt[1] * rt[2]) }); return rt;
      }, i);
      const o = join(out, basename(files[i]).replace('.pkt', '.ref.bgra')); writeFileSync(o, got); console.log(o, size.join(' ')); await page.close();
    }
  } finally { await browser.close(); srv.close(); rmSync(`build/chrome-gate-${new URL(url).port}-ref`, { recursive: true, force: true }); }   // a random port: its profile is never reused
});
