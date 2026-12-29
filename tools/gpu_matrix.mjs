// Track A: Chrome SwiftShader vs Metal WebGPU parity test (compute shaders + full game still pictures).
// Usage: node tools/gpu_matrix.mjs [--port 6240] [--dist build/public-cdn] [--out out/gpu-matrix] [--compute-only] [--game-only]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { blankPicture, gateStop } from './webgate.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const argv = process.argv.slice(2);
const opt = { port: 6240, dist: 'build/public-cdn', out: 'out/gpu-matrix', view: '640x360', secs: 110, level: 'part0_level1', computeOnly: false, gameOnly: false };
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--compute-only') opt.computeOnly = true;
  else if (argv[i] === '--game-only') opt.gameOnly = true;
  else if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
}
mkdirSync(opt.out, { recursive: true });

const botChrome = join(homedir(), '.local/bin/chrome-bot');
const executablePath = process.env.RN_CHROME || (existsSync(botChrome) ? botChrome : chromium.executablePath());
const lean = ['--mute-audio', '--no-first-run', '--disable-extensions', '--disable-sync', '--disable-default-apps',
  '--disable-component-update', '--disable-background-networking', '--disable-features=Translate,MediaRouter,OptimizationHints'];

const ADAPTERS = {
  metal: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'],
  swiftshader: ['--use-angle=metal', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
};

const [vw, vh] = opt.view.split('x').map(Number);

const srv = spawn('python3', ['tools/static_server.py', String(opt.port), opt.dist], { stdio: 'ignore' });
const cleanup = () => { try { srv.kill(); } catch {} };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });
for (let n = 0; n < 60 && !await fetch(`http://127.0.0.1:${opt.port}/`).then(r => r.ok, () => 0); n++) await sleep(100);

async function launch(driver, tag) {
  const prof = join(opt.out, `prof-${driver}-${tag}`);
  rmSync(prof, { recursive: true, force: true });
  return chromium.launchPersistentContext(prof, {
    headless: true,
    executablePath,
    args: [...ADAPTERS[driver], ...lean],
    viewport: { width: vw, height: vh },
  });
}

// Extract DECODE/MIP/ALPHA/BC7 shaders from web/jtex.js so we can test them even if adapter lacks texture-compression-bc.
const jtexSrc = readFileSync(new URL('../web/jtex.js', import.meta.url), 'utf8');
const midSrc = readFileSync(new URL('../web/midframe.js', import.meta.url), 'utf8');

async function runComputeTest(driver) {
  const ctx = await launch(driver, 'compute');
  const page = ctx.pages()[0] || await ctx.newPage();
  const errs = [];
  page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  await page.goto(`http://127.0.0.1:${opt.port}/robots.txt`);
  await page.addScriptTag({ content: jtexSrc });
  await page.addScriptTag({ content: midSrc });
  const res = await page.evaluate(async ({ jtexCode }) => {
    const out = { driver: '', info: null, features: [], limits: {}, webgpu: !!navigator.gpu, errors: [] };
    if (!navigator.gpu) return out;
    const ad = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility' });
    if (!ad) { out.errors.push('no adapter'); return out; }
    out.info = { vendor: ad.info?.vendor, architecture: ad.info?.architecture, device: ad.info?.device, description: ad.info?.description, isFallbackAdapter: ad.isFallbackAdapter ?? ad.info?.isFallbackAdapter };
    out.features = [...ad.features].sort();
    const core = ad.features.has('core-features-and-limits');
    const hasBc = ad.features.has('texture-compression-bc');
    for (const k of ['maxComputeWorkgroupSizeX', 'maxComputeWorkgroupSizeY', 'maxComputeWorkgroupSizeZ', 'maxComputeInvocationsPerWorkgroup',
      'maxStorageBuffersPerShaderStage', 'maxStorageBufferBindingSize', 'maxBufferSize', 'maxTextureDimension2D', 'maxBindGroups']) {
      out.limits[k] = ad.limits[k];
    }
    const req = [];
    if (core) req.push('core-features-and-limits');
    if (hasBc) req.push('texture-compression-bc');
    const device = await ad.requestDevice(req.length ? { requiredFeatures: req } : {});
    device.addEventListener('uncapturederror', e => out.errors.push(e.error.message));

    // Helper: parse WGSL strings out of jtex.js source
    const getShader = name => {
      const m = new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`).exec(jtexCode);
      return m ? m[1] : null;
    };

    // Build a deterministic 16x16 RGBA test pattern with:
    // - block (0,0): smooth opaque gradient (tests mode 6 solid=true)
    // - block (1,0): sharp edge opaque (tests mode 6 PCA + least squares)
    // - block (0,1): cutout alpha edge 0/255 with varying color (tests mode 5 split()!)
    // - block (1,1): translucent ramp (tests mode 6 solid=false / mode 5)
    const W = 16, H = 16;
    const rgba = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let r = 0, g = 0, b = 0, a = 255;
      if (x < 4 && y < 4) { r = 40 + x * 50; g = 30 + y * 55; b = 200 - x * 20; a = 255; }
      else if (x < 8 && y < 4) { r = (x & 1) ? 240 : 20; g = (y & 1) ? 220 : 15; b = 100; a = 255; }
      else if (x < 4 && y < 8) { r = 20 + x * 70; g = 230 - y * 30; b = 60 + x * 40; a = ((x + y) & 1) ? 255 : 0; }
      else if (x < 8 && y < 8) { r = 180 - x * 12; g = 40 + y * 20; b = 210 - y * 15; a = 20 + ((x * 3 + y * 5) % 16) * 15; }
      else { r = (x * 17) & 255; g = (y * 19) & 255; b = ((x + y) * 13) & 255; a = (x >= 12 && y >= 12) ? ((x & 1) ? 0 : 255) : 255; }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
    }

    // Build a deterministic 16x16 jcoef buffer (host/jcoef.h format):
    // 2x2 blocks (bw=2, bh=2), header 8 words, 3x64 quant tables (words 8..199),
    // 2 words per block (words 200..207) + sentinel (words 208..209), AC halfwords at u.ac=210.
    function makeJcoef(seed) {
      const bw = 2, bh = 2, nb = bw * bh, acOff = 200 + 2 * (nb + 1);
      const acHalfs = [];
      const blk = [];
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
        const start = acHalfs.length;
        const dcY = ((bx * 30 + by * 40 + seed * 17) % 120) - 60;
        const dcCb = ((bx * 15 - by * 20 + seed * 7) % 60) - 30;
        const dcCr = ((-bx * 12 + by * 25 + seed * 11) % 60) - 30;
        // add a few AC coeffs (n=1, 8, 9) for Y(k=0), Cb(k=1), Cr(k=2)
        for (const [k, n, v] of [[0, 1, 25 - bx * 10], [0, 8, -18 + by * 15], [0, 9, 12], [1, 1, -8], [2, 8, 10]]) {
          acHalfs.push(((k & 3) << 14) | ((n & 63) << 8) | (v & 0xff));
        }
        const m12 = v => v & 0xfff;
        const w0 = (start & 0xfffffff) | ((m12(dcY) & 0xf) << 28);
        const w1 = ((m12(dcY) >>> 4) & 0xff) | (m12(dcCb) << 8) | (m12(dcCr) << 20);
        blk.push(w0 >>> 0, w1 >>> 0);
      }
      blk.push(acHalfs.length & 0xfffffff, 0); // sentinel
      const acWords = new Uint32Array(Math.ceil(acHalfs.length / 2) + 1);
      for (let i = 0; i < acHalfs.length; i++) acWords[i >> 1] |= (acHalfs[i] & 0xffff) << ((i & 1) * 16);
      const buf = new Uint32Array(acOff + acWords.length);
      buf[0] = 16; buf[1] = 16; buf[2] = bw; buf[3] = bh; buf[4] = acOff;
      buf.fill(2, 8, 200); // quant = 2 everywhere
      buf.set(blk, 200);
      buf.set(acWords, acOff);
      return buf;
    }

    const BU = GPUBufferUsage, TU = GPUTextureUsage, S = GPUShaderStage.COMPUTE;
    // 1) Test jtex compute shaders directly (DECODE + ALPHA + MIP + BC7) — works with or without texture-compression-bc!
    const t0 = performance.now();
    const mkPipe = (code, first, last, more = []) => {
      const module = device.createShaderModule({ code });
      const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: S, ...first }, { binding: 1, visibility: S, buffer: { type: 'uniform' } }, { binding: 2, visibility: S, ...last }, ...more] });
      return { bgl, p: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }), compute: { module, entryPoint: 'main' } }) };
    };
    const wr = { storageTexture: { format: 'rgba8unorm', access: 'write-only' } }, rd = { texture: { sampleType: 'unfilterable-float' } };
    const pDec = mkPipe(getShader('DECODE'), { buffer: { type: 'read-only-storage' } }, wr);
    const pMip = mkPipe(getShader('MIP'), rd, wr);
    const pMix = mkPipe(getShader('ALPHA'), rd, wr, [{ binding: 3, visibility: S, ...rd }]);
    const pBc7 = mkPipe(getShader('BC7'), rd, { buffer: { type: 'storage' } }, [{ binding: 3, visibility: S, buffer: { type: 'storage' } }]);

    const jcCol = makeJcoef(1), jcAlp = makeJcoef(2);
    const bCol = device.createBuffer({ size: Math.max(jcCol.byteLength, 256), usage: BU.STORAGE | BU.COPY_DST });
    const bAlp = device.createBuffer({ size: Math.max(jcAlp.byteLength, 256), usage: BU.STORAGE | BU.COPY_DST });
    device.queue.writeBuffer(bCol, 0, jcCol); device.queue.writeBuffer(bAlp, 0, jcAlp);

    const texA = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING | TU.COPY_SRC });
    const texB = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING | TU.COPY_SRC });
    const texMerged = device.createTexture({ size: [W, H], mipLevelCount: 3, format: 'rgba8unorm', usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING | TU.COPY_SRC });
    const texPat = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: TU.TEXTURE_BINDING | TU.COPY_DST });
    device.queue.writeTexture({ texture: texPat }, rgba, { bytesPerRow: W * 4 }, [W, H]);

    const uni = device.createBuffer({ size: 256 * 6, usage: BU.UNIFORM, mappedAtCreation: true });
    const U = new Uint32Array(uni.getMappedRange());
    U.set([W, H, 2, jcCol[4]], 0);              // 0: decode col
    U.set([W, H, 2, jcAlp[4]], 64);             // 1: decode alp
    U.set([W, H, 0, 0], 128);                   // 2: alpha merge + mip0 size
    U.set([W / 2, H / 2, 0, 0], 192);           // 3: mip1 size
    U.set([W, H, 0, 64], 256);                  // 4: bc7 on merged (stride = 256 bytes = 64 u32)
    U.set([W, H, 256, 64], 320);                // 5: bc7 on pattern (off = 256 u32 = 1024 bytes)
    uni.unmap();

    const outBuf = device.createBuffer({ size: 2048, usage: BU.STORAGE | BU.COPY_SRC | BU.COPY_DST });
    const sumBuf = device.createBuffer({ size: 16, usage: BU.STORAGE | BU.COPY_SRC | BU.COPY_DST });
    const readBuf = device.createBuffer({ size: 2048 + 16 + 256 * H, usage: BU.MAP_READ | BU.COPY_DST });

    const enc = device.createCommandEncoder();
    enc.clearBuffer(outBuf); enc.clearBuffer(sumBuf);
    const pass = enc.beginComputePass();
    const go = (k, a, at, b, x, y, more = []) => {
      pass.setPipeline(k.p);
      pass.setBindGroup(0, device.createBindGroup({ layout: k.bgl, entries: [{ binding: 0, resource: a }, { binding: 1, resource: { buffer: uni, offset: 256 * at, size: 16 } }, { binding: 2, resource: b }, ...more] }));
      pass.dispatchWorkgroups(x, y);
    };
    go(pDec, { buffer: bCol }, 0, texA.createView(), 2, 2);
    go(pDec, { buffer: bAlp }, 1, texB.createView(), 2, 2);
    go(pMix, texA.createView(), 2, texMerged.createView({ baseMipLevel: 0, mipLevelCount: 1 }), 2, 2, [{ binding: 3, resource: texB.createView() }]);
    go(pMip, texMerged.createView({ baseMipLevel: 0, mipLevelCount: 1 }), 2, texMerged.createView({ baseMipLevel: 1, mipLevelCount: 1 }), 1, 1);
    go(pMip, texMerged.createView({ baseMipLevel: 1, mipLevelCount: 1 }), 3, texMerged.createView({ baseMipLevel: 2, mipLevelCount: 1 }), 1, 1);
    go(pBc7, texMerged.createView({ baseMipLevel: 0, mipLevelCount: 1 }), 4, { buffer: outBuf }, 1, 1, [{ binding: 3, resource: { buffer: sumBuf } }]);
    go(pBc7, texPat.createView(), 5, { buffer: outBuf }, 1, 1, [{ binding: 3, resource: { buffer: sumBuf } }]);
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 2048);
    enc.copyBufferToBuffer(sumBuf, 0, readBuf, 2048, 16);
    enc.copyTextureToBuffer({ texture: texMerged, mipLevel: 0 }, { buffer: readBuf, offset: 2064, bytesPerRow: 256 }, [W, H]);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
    const jtexMs = +(performance.now() - t0).toFixed(2);

    // Extract compact BC7 blocks (4 rows, 4 blocks/row = 16 blocks * 16 bytes = 256 bytes each; row stride 256 bytes)
    const compactBlocks = base => {
      const b = new Uint8Array(256);
      for (let r = 0; r < 4; r++) b.set(raw.subarray(base + r * 256, base + r * 256 + 64), r * 64);
      return Array.from(b);
    };
    const mergedBlocks = compactBlocks(0);
    const patBlocks = compactBlocks(1024);
    const mergedPx = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W * 4; x++) mergedPx.push(raw[2064 + y * 256 + x]);
    const patDecoded = Array.from(globalThis.bc7Pixels(new Uint8Array(patBlocks), W, H));
    const mergedDecoded = Array.from(globalThis.bc7Pixels(new Uint8Array(mergedBlocks), W, H));
    const sumWord = new Uint32Array(raw.buffer, 2048, 4)[0];

    // If texture-compression-bc is supported, also test createJtex(device).put() directly
    let jtexNativeOk = null;
    if (hasBc) {
      const J = createJtex(device);
      let gotBlocks = null;
      const onB = (buf, lv, n) => { gotBlocks = buf.mapAsync(GPUMapMode.READ).then(() => { const d = new Uint8Array(buf.getMappedRange().slice(0, n)); buf.unmap(); buf.destroy(); return Array.from(d); }); };
      onB.from = 0;
      const t = J.put([jcCol, jcAlp], 3, onB);
      const gb = await gotBlocks;
      t.destroy(); J.trim();
      jtexNativeOk = gb.length > 0;
    }

    // 2) Test MidFrame.WGSL (uni + vtx)
    const tm0 = performance.now();
    const midMod = device.createShaderModule({ code: MidFrame.WGSL });
    const pUni = device.createComputePipeline({ layout: 'auto', compute: { module: midMod, entryPoint: 'uni' } });
    const pVtx = device.createComputePipeline({ layout: 'auto', compute: { module: midMod, entryPoint: 'vtx' } });

    const camF = new Float32Array(MidFrame.CAM);
    // Rotation by ~15 deg around Y + translation
    const ang = 0.25, ca = Math.cos(ang), sa = Math.sin(ang);
    camF.set([ca, 0, -sa, 1.5,  0, 1, 0, -0.5,  sa, 0, ca, 2.0,  1.2, 1.6, 640, 360,  0.5, 0, 0, 0]);
    const bCam = device.createBuffer({ size: camF.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
    device.queue.writeBuffer(bCam, 0, camF);

    // 3 records: world (moves=0), moving (moves=1), HUD crosshair (moves=2)
    const NREC = 3, USTEP_U32 = 96 * 4;
    const ua = new Float32Array(NREC * USTEP_U32), ub = new Float32Array(NREC * USTEP_U32);
    for (let r = 0; r < NREC; r++) for (let i = 0; i < USTEP_U32; i++) { ua[r * USTEP_U32 + i] = (r + 1) * 0.1 + i * 0.01; ub[r * USTEP_U32 + i] = (r + 1) * 0.2 + i * 0.015; }
    // Texture matrix wrap test at r=76 (float index 76*4 = 304)
    ua[304] = 0.9; ub[304] = 0.1; // |d|=0.8 > 0.5 -> should stay ub[304]
    ua[305] = 0.2; ub[305] = 0.4; // |d|=0.2 <= 0.5 -> should interpolate to 0.3

    const recF = new Float32Array(NREC * MidFrame.REC), recU = new Uint32Array(recF.buffer);
    for (let r = 0; r < NREC; r++) {
      const q = r * MidFrame.REC;
      recU[q] = r * 96; recU[q + 1] = r * 96; recU[q + 2] = r; recU[q + 3] = 0; // moves: 0, 1, 2
      // b[0..2] (x,y,z columns for 4 rows)
      recF.set([1, 0, 0, 3,  0, 1, 0, 4,  0, 0, 1, 10], q + 4);
      // a[0..2]
      recF.set([1, 0, 0, 2,  0, 1, 0, 3,  0, 0, 1, 8], q + 16);
      recF[q + 28] = 1.001; recF[q + 29] = -0.25;
      recU[q + 30] = r;
    }

    const mkStorage = (arr, extra = 0) => { const b = device.createBuffer({ size: Math.max(arr.byteLength, 256), usage: BU.STORAGE | BU.COPY_DST | extra }); device.queue.writeBuffer(b, 0, arr); return b; };
    const bUa = mkStorage(ua), bUb = mkStorage(ub), bUo = device.createBuffer({ size: ua.byteLength, usage: BU.STORAGE | BU.COPY_SRC });
    const bRec = mkStorage(recF);

    // 2 vertex jobs: job 0 quad=0 (4 verts, stride=5), job 1 quad=4 (8 verts: quad 0 moves 0.2, quad 1 jumps 3.0 -> stays B)
    const va = new Float32Array(12 * 5), vb = new Float32Array(12 * 5);
    for (let v = 0; v < 12; v++) {
      const jump = v >= 8 ? 3.0 : 0.2;
      va[v * 5] = v; va[v * 5 + 1] = v * 0.5; va[v * 5 + 2] = 1.0; va[v * 5 + 3] = 0.25; va[v * 5 + 4] = 0.75;
      vb[v * 5] = v + jump; vb[v * 5 + 1] = v * 0.5 + 0.1; vb[v * 5 + 2] = 1.0; vb[v * 5 + 3] = 0.5; vb[v * 5 + 4] = 0.9;
    }
    const jobs = new Uint32Array(2 * MidFrame.JOB);
    jobs.set([0, 0, 5, 4, 0, 0, 0, 0], 0);
    jobs.set([20, 20, 5, 8, 4, 0, 0, 0], 8);
    const bVa = mkStorage(va), bVb = mkStorage(vb), bVo = device.createBuffer({ size: va.byteLength, usage: BU.STORAGE | BU.COPY_SRC });
    const bJob = mkStorage(jobs);

    const bMidRead = device.createBuffer({ size: ua.byteLength + va.byteLength, usage: BU.MAP_READ | BU.COPY_DST });
    const e2 = device.createCommandEncoder();
    const p2 = e2.beginComputePass();
    p2.setPipeline(pUni);
    p2.setBindGroup(0, device.createBindGroup({ layout: pUni.getBindGroupLayout(0), entries: [bCam, bUa, bUb, bUo, bRec].map((buffer, binding) => ({ binding, resource: { buffer } })) }));
    p2.dispatchWorkgroups(NREC);
    p2.setPipeline(pVtx);
    p2.setBindGroup(0, device.createBindGroup({ layout: pVtx.getBindGroupLayout(0), entries: [bCam, bVa, bVb, bVo, bJob].map((buffer, binding) => ({ binding, resource: { buffer } })) }));
    p2.dispatchWorkgroups(2);
    p2.end();
    e2.copyBufferToBuffer(bUo, 0, bMidRead, 0, ua.byteLength);
    e2.copyBufferToBuffer(bVo, 0, bMidRead, ua.byteLength, va.byteLength);
    device.queue.submit([e2.finish()]);
    await bMidRead.mapAsync(GPUMapMode.READ);
    const midBuf = bMidRead.getMappedRange().slice(0);
    bMidRead.unmap();
    const midMs = +(performance.now() - tm0).toFixed(2);

    const uniOut = Array.from(new Float32Array(midBuf, 0, ua.length));
    const vtxOut = Array.from(new Float32Array(midBuf, ua.byteLength, va.length));

    await device.queue.onSubmittedWorkDone();
    device.destroy();
    return { ...out, core, hasBc, jtexMs, midMs, jtexNativeOk, sumWord, mergedPx, mergedBlocks, patBlocks, mergedDecoded, patDecoded, uniOut, vtxOut };
  }, { jtexCode: jtexSrc });
  await ctx.close();
  res.pageErrors = errs;
  return res;
}

async function runGameMode(driver, query, tag) {
  const ctx = await launch(driver, `game-${tag}`);
  const page = ctx.pages()[0] || await ctx.newPage();
  const logs = [], stops = [];
  let adapterLine = '', pipesLine = '', firstFrameMs = null;
  const t0 = Date.now();
  page.on('console', m => {
    const s = m.text();
    logs.push(s);
    if (/gpu\.js: adapter/.test(s)) { adapterLine = s; console.log(`  [${driver}/${tag}] ${s}`); }
    if (/pipelines of the game compiled ahead|jtex: |RN_JUMP: done|d3d8 Present (1|100|200|300):/.test(s)) { if (/pipelines/.test(s)) pipesLine = s; console.log(`  [${driver}/${tag}] ${s}`); }
    if (gateStop.test(s) || /^webgpu: /.test(s)) { stops.push(s); console.log(`  [${driver}/${tag}] STOP/ERR: ${s}`); }
  });
  page.on('pageerror', e => stops.push('pageerror: ' + e.message));

  const url = `http://127.0.0.1:${opt.port}/?level=${opt.level}&${query}`;
  await page.goto(url);
  let state = { reached: false, mode: -1, control: 0, shown: 0, boot: 1, lite: null }, clicked = false, steadyAt = 0;
  while (Date.now() - t0 < opt.secs * 1000) {
    if (stops.some(s => gateStop.test(s) || /^pageerror:/.test(s))) break;
    state = await page.evaluate(lvl => {
      const M = window.RN_M;
      const boot = document.getElementById('boot')?.style.display === 'none' ? 0 : 1;
      const stopUi = document.getElementById('status')?.className === 'stop';
      const shown = window.RN_PACE?.shown || 0;
      if (!M?._rn_gamestate_addr) return { reached: false, boot, stopUi, shown, lite: !!window.MP_LITE, mode: -1, control: 0, lv: '' };
      const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32;
      if (!b) return { reached: false, boot, stopUi, shown, lite: !!window.MP_LITE, mode: -1, control: 0, lv: '' };
      const mode = u[b + 3], fl = u[b + 4], ctrl = u[b + 351] & 1;
      let lv = ''; for (let k = 0; k < 32 && M.HEAPU8[(b + 32) * 4 + k]; k++) lv += String.fromCharCode(M.HEAPU8[(b + 32) * 4 + k]);
      const steady = mode === 3 && (fl & 3) === 3 && ((fl >> 8) & 15) === 1 && lv === lvl;
      return { reached: steady && !boot && ctrl === 1 && shown >= 10, steady, boot, stopUi, shown, lite: !!window.MP_LITE, mode, fl: fl & 0xfff, control: ctrl, lv };
    }, opt.level).catch(() => state);
    if (state.steady && !state.boot && !steadyAt) steadyAt = Date.now();
    if (state.reached) { firstFrameMs = Date.now() - t0; break; }
    if (state.stopUi) break;
    if (!state.boot && !clicked) { clicked = true; try { await page.mouse.click(vw / 2, vh / 2); } catch {} }
    if (state.steady && !state.boot && !state.control) { try { await page.keyboard.press('Space'); await page.keyboard.press('Escape'); } catch {} }
    if (steadyAt && Date.now() - steadyAt > 12000) { firstFrameMs = Date.now() - t0; break; }
    await sleep(300);
  }
  await sleep(1000);
  writeFileSync(join(opt.out, `${driver}-${tag}.log`), logs.join('\n'));
  const shotPath = join(opt.out, `${driver}-${tag}.png`);
  try { await page.screenshot({ path: shotPath, timeout: 15000 }); } catch (e) { stops.push('screenshot: ' + e.message); }
  const blank = existsSync(shotPath) ? await blankPicture(page).catch(e => 'err: ' + e.message) : 'no shot';
  await ctx.close();
  return { driver, tag, query, adapterLine, pipesLine, firstFrameMs, state, blank, stops: stops.slice(0, 10), shotPath };
}

async function diffPngs(pathA, pathB) {
  const ctx = await launch('metal', 'diff');
  const page = ctx.pages()[0] || await ctx.newPage();
  const a64 = readFileSync(pathA).toString('base64');
  const b64 = readFileSync(pathB).toString('base64');
  const d = await page.evaluate(async ([a, b]) => {
    const load = async s => {
      const bm = await createImageBitmap(new Blob([Uint8Array.from(atob(s), c => c.charCodeAt(0))], { type: 'image/png' }));
      const cv = new OffscreenCanvas(bm.width, bm.height).getContext('2d');
      cv.drawImage(bm, 0, 0);
      return cv.getImageData(0, 0, bm.width, bm.height);
    };
    const ia = await load(a), ib = await load(b);
    const n = Math.min(ia.data.length, ib.data.length) / 4;
    let over24 = 0, over8 = 0, maxD = 0, sumD = 0;
    for (let i = 0; i < n * 4; i += 4) {
      const m = Math.max(Math.abs(ia.data[i] - ib.data[i]), Math.abs(ia.data[i + 1] - ib.data[i + 1]), Math.abs(ia.data[i + 2] - ib.data[i + 2]));
      if (m > 24) over24++;
      if (m > 8) over8++;
      if (m > maxD) maxD = m;
      sumD += m;
    }
    return { w: ia.width, h: ia.height, pctOver24: +(100 * over24 / n).toFixed(3), pctOver8: +(100 * over8 / n).toFixed(3), maxDiff: maxD, meanDiff: +(sumD / n).toFixed(2) };
  }, [a64, b64]);
  await ctx.close();
  return d;
}

function cmpArr(a, b, tol = 0) {
  let maxD = 0, diffs = 0, n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxD) maxD = d;
    if (d > tol) diffs++;
  }
  return { n, diffs, maxD: +maxD.toFixed(6) };
}

const report = { compute: {}, game: {}, diffs: {} };

if (!opt.gameOnly) {
  console.log('=== Compute parity: Metal vs SwiftShader ===');
  const m = await runComputeTest('metal');
  const s = await runComputeTest('swiftshader');
  report.compute = {
    metal: { info: m.info, core: m.core, hasBc: m.hasBc, jtexMs: m.jtexMs, midMs: m.midMs, jtexNativeOk: m.jtexNativeOk, sumWord: m.sumWord, limits: m.limits, errors: [...m.errors, ...m.pageErrors] },
    swiftshader: { info: s.info, core: s.core, hasBc: s.hasBc, jtexMs: s.jtexMs, midMs: s.midMs, jtexNativeOk: s.jtexNativeOk, sumWord: s.sumWord, limits: s.limits, errors: [...s.errors, ...s.pageErrors] },
    parity: {
      decodeAlphaPx: cmpArr(m.mergedPx, s.mergedPx, 0),
      mergedBc7BlocksExact: cmpArr(m.mergedBlocks, s.mergedBlocks, 0),
      mergedBc7DecodedPx: cmpArr(m.mergedDecoded, s.mergedDecoded, 1),
      patternBc7BlocksExact: cmpArr(m.patBlocks, s.patBlocks, 0),
      patternBc7DecodedPx: cmpArr(m.patDecoded, s.patDecoded, 1),
      midUniF32: cmpArr(m.uniOut, s.uniOut, 1e-4),
      midVtxF32: cmpArr(m.vtxOut, s.vtxOut, 1e-4),
    },
  };
  console.log(JSON.stringify(report.compute, null, 2));
}

if (!opt.computeOnly) {
  console.log('=== Full game still pictures: Metal vs SwiftShader ===');
  const extra = opt.extra ? '&' + opt.extra : '';
  const modes = [
    ['jtex1_mid1', 'jtex=1&mid=1' + extra],
    ['jtex0_mid1', 'jtex=0&mid=1' + extra],
    ['jtex1_mid0', 'jtex=1&mid=0' + extra],
    ['jtex0_mid0', 'jtex=0&mid=0' + extra],
  ];
  for (const [tag, q] of modes) {
    const rm = await runGameMode('metal', q, tag);
    const rs = await runGameMode('swiftshader', q, tag);
    const diff = existsSync(rm.shotPath) && existsSync(rs.shotPath) ? await diffPngs(rm.shotPath, rs.shotPath) : { error: 'missing shot' };
    report.game[tag] = { metal: rm, swiftshader: rs, diff };
    console.log(`MODE ${tag}: metal=${rm.firstFrameMs}ms(${rm.blank || 'ok'}) swift=${rs.firstFrameMs}ms(${rs.blank || 'ok'}) diff=${JSON.stringify(diff)} swiftStops=${rs.stops.length}`);
  }
}

writeFileSync(join(opt.out, 'report.json'), JSON.stringify(report, null, 2));
cleanup();
