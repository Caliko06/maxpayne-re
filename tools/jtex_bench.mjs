// node tools/jtex_bench.mjs <port> <file.bin of tools/jtex_dump.c> [seconds]: every picture of a level through web/jtex.js in headless Chrome, against today's
// way (writeTexture of BGRA8 + mips of ready pixels), and the PSNR of what a shader samples from the BC7 texture against the browser's own decode.
import http from 'node:http'; import { readFileSync } from 'node:fs'; import { launchGate } from './webgate.mjs';
const [port, bin] = process.argv.slice(2), data = readFileSync(bin), js = readFileSync(new URL('../web/jtex.js', import.meta.url));
const srv = http.createServer((q, r) => { if (q.url === '/bin') return r.end(data); if (q.url === '/jtex.js') { r.setHeader('content-type', 'text/javascript'); return r.end(js); } r.setHeader('content-type', 'text/html'); r.end('<script src=/jtex.js></script>'); }).listen(+port, '127.0.0.1');
const ctx = await launchGate(`http://127.0.0.1:${port}/`, { profileTag: '-jtex' }), page = ctx.pages()[0]; page.on('console', m => console.log(m.text()));
await page.goto(`http://127.0.0.1:${port}/`);
const r = await page.evaluate(async () => {
  const b = await (await fetch('/bin')).arrayBuffer(), u = new Uint32Array(b), pics = [];
  for (let i = 0, at = 1; i < u[0]; i++) { const n = u[at], w = u[at + 1], a = at + 2, c = a + ((n + 3) >> 2); pics.push({ jpg: new Uint8Array(b, 4 * a, n), words: u.subarray(c, c + w), W: u[c], H: u[c + 1] }); at = c + w; }
  const ad = await navigator.gpu.requestAdapter(); if (!ad.features.has('texture-compression-bc')) return { bc: false };
  const device = await ad.requestDevice({ requiredFeatures: ['texture-compression-bc'] }); let errs = [];
  device.addEventListener('uncapturederror', e => { if (errs.length < 5) errs.push(e.error.message); });
  const lev = p => 32 - Math.clz32(Math.max(p.W, p.H)), ok = pics.filter(p => !(p.W & 3) && !(p.H & 3)), J = createJtex(device);
  J.put([ok[0].words], lev(ok[0])).destroy(); await device.queue.onSubmittedWorkDone();
  const runs = [], raws = []; let texs = [];
  for (let k = 0; k < 3; k++) { texs.forEach(t => t.destroy()); const t0 = performance.now(); texs = ok.map(p => J.put([p.words], lev(p))); const cpu = performance.now() - t0; await device.queue.onSubmittedWorkDone(); runs.push([Math.round(cpu), Math.round(performance.now() - t0)]); }
  // today's upload alone, decoded pixels already in memory: same sizes, all levels
  const big = new Uint8Array(4 * Math.max(...ok.map(p => p.W * p.H))).fill(99);
  for (let k = 0; k < 2; k++) { const t0 = performance.now(), l = [];
    for (const p of ok) { const t = device.createTexture({ size: [p.W, p.H], mipLevelCount: lev(p), format: 'bgra8unorm', usage: 6 }); l.push(t);
      for (let m = 0; m < lev(p); m++) { const w = Math.max(1, p.W >> m), h = Math.max(1, p.H >> m); device.queue.writeTexture({ texture: t, mipLevel: m }, big, { bytesPerRow: 4 * w, rowsPerImage: h }, [w, h]); } }
    await device.queue.onSubmittedWorkDone(); raws.push(Math.round(performance.now() - t0)); l.forEach(t => t.destroy()); }
  // quality
  const mod = device.createShaderModule({ code: `@group(0) @binding(0) var a: texture_2d<f32>; @group(0) @binding(1) var<storage, read_write> o: array<u32>;
    @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) { let s = textureDimensions(a); if (all(g.xy < s)) { o[g.y * s.x + g.x] = pack4x8unorm(textureLoad(a, g.xy, 0)); } }` });
  const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
  async function pixels(t) { const n = 4 * t.width * t.height, s = device.createBuffer({ size: n, usage: 132 }), m = device.createBuffer({ size: n, usage: 9 }), e = device.createCommandEncoder(), c = e.beginComputePass();
    c.setPipeline(pipe); c.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.createView({ baseMipLevel: 0, mipLevelCount: 1 }) }, { binding: 1, resource: { buffer: s } }] }));
    c.dispatchWorkgroups(Math.ceil(t.width / 8), Math.ceil(t.height / 8)); c.end(); e.copyBufferToBuffer(s, 0, m, 0, n); device.queue.submit([e.finish()]); await m.mapAsync(1); const r = new Uint8Array(m.getMappedRange().slice(0)); s.destroy(); m.destroy(); return r; }
  const q = [], t1 = performance.now();
  for (let i = 0; i < ok.length && performance.now() - t1 < 25000; i += 4) { const p = ok[i], bm = await createImageBitmap(new Blob([p.jpg], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' });
    const cv = new OffscreenCanvas(p.W, p.H).getContext('2d', { willReadFrequently: true }); cv.drawImage(bm, 0, 0); const ref = cv.getImageData(0, 0, p.W, p.H).data, got = await pixels(texs[i]);
    let se = 0, mx = 0, a = 0, far = 0; for (let k = 0; k < got.length; k += 4) { let w = 0; for (let c = 0; c < 3; c++) { const d = Math.abs(got[k + c] - ref[k + c]); se += d * d; if (d > w) w = d; } if (w > mx) mx = w; if (w > 8) far++; if (got[k + 3] !== 255) a++; }
    q.push({ i, size: `${p.W}x${p.H}`, psnr: +(10 * Math.log10(65025 / Math.max(se / (got.length / 4 * 3), 1e-9))).toFixed(1), max: mx, far: +(400 * far / got.length).toFixed(3), badAlpha: a }); }
  q.sort((a, b) => a.psnr - b.psnr);
  const px = ok.reduce((s, p) => s + p.W * p.H, 0);
  return { errs, adapter: ad.info.vendor + ' ' + ad.info.architecture, pictures: ok.length, left: pics.length - ok.length, Mpx: +(px / 1e6).toFixed(1), 'jtex [cpu, all] ms': runs, 'raw upload ms': raws, 'BC7 MB': Math.round(px * 4 / 3 / 1048576), 'BGRA8 MB': Math.round(px * 16 / 3 / 1048576),
    checked: q.length, worst: q.slice(0, 4), median: q[q.length >> 1], best: q.at(-1) };
});
console.log(JSON.stringify(r, null, 1)); await ctx.close(); srv.close(); process.exit(r.errs?.length ? 1 : 0);
