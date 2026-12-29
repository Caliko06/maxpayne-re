// Runs the packets that host/gpu.c publishes (host/gpu.h; the numbers below mirror it) with WebGPU,
// either on a dedicated OffscreenCanvas worker (web/gpu_worker.js) or on the page's thread (WebGL2 / fallback).
// ABI 4: 128-byte cache-line GpuBox with lazy futex notify, 3 packet slots, double-buffered dynamic arenas,
// GPU-resident static VBs/IBs, native uint16 indices, baseVertex draws, LRU ShaderModule cache,
// 6 ms parallel pipeline compile budget, fused single-pass mobile LUT+RCAS/blit, and phase-locked pacing.
'use strict';
const GPU_ABI = 5, GPU_SLOTS = 3, GPU_STAGES = 4, GPU_USTEP = 4096;
const GPU_TARGET = 1, GPU_CLEAR = 2, GPU_PRESENT = 3, GPU_DRAW = 4, GPU_SHADER = 5, GPU_DECL = 6, GPU_TEXTURE = 7,
  GPU_TEXDATA = 8, GPU_FREE = 9, GPU_GAMMA = 10, GPU_READ = 11, GPU_BUF = 12, GPU_BUFDATA = 13, GPU_FREE_BUF = 14, GPU_JTEX = 16;
const D_TOPO = 0, D_NVERT = 1, D_NIDX = 2, D_VOFF = 3, D_IOFF = 4, D_UOFF = 5, D_STRIDE = 6, D_VS = 7, D_PS = 8, D_DECL = 9,
  D_RT = 10, D_DS = 11, D_VP = 12, D_ZEN = 18, D_ZWRITE = 19, D_ZFUNC = 20, D_CULL = 21, D_BLEND = 22, D_SRCB = 23,
  D_DSTB = 24, D_BOP = 25, D_CWRITE = 26, D_TEX = 27, D_TEXN = 7,
  D_VB_ID = 55, D_IB_ID = 56, D_IB_FMT = 57, D_BASEVTX = 58;
const T_ID = 0, T_AU = 1, T_AV = 2, T_MAG = 3, T_MIN = 4, T_MIP = 5, T_ANISO = 6;
// GpuBox (128-byte cache lines), in u32 words:
// Line 0 (0..31): abi, seq, presents, w_wait
// Line 1 (32..63): done, shown, reads, r_wait
// Line 2+ (64..): slot[GPU_SLOTS] (GpuPacket: 10 words each)
const B_ABI = 0, B_SEQ = 1, B_PRESENTS = 2, B_W_WAIT = 3;
const B_DONE = 32, B_SHOWN = 33, B_READS = 34, B_R_WAIT = 35;
const B_SLOT = 64, B_SLOTN = 10;
const GPU_SPIN = 512;

const CMP = [null, 'never', 'less', 'equal', 'less-equal', 'greater', 'not-equal', 'greater-equal', 'always'];
const BLEND = [null, 'zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha', 'dst-alpha',
  'one-minus-dst-alpha', 'dst', 'one-minus-dst', 'src-alpha-saturated'];
const BLENDOP = [null, 'add', 'subtract', 'reverse-subtract', 'min', 'max'];
// D3DTADDRESS: WRAP, MIRROR, CLAMP; BORDER and MIRRORONCE have no WebGPU mode (the driver sets 1 and 3).
const ADDRESS = [null, 'repeat', 'mirror-repeat', 'clamp-to-edge', 'clamp-to-edge', 'clamp-to-edge'];
// D3DDECLTYPE -> vertex format (the types a WGSL vec4f can take). D3DCOLOR is BGRA in memory.
const VFMT = ['float32', 'float32x2', 'float32x3', 'float32x4', 'unorm8x4-bgra', null, null, null, 'unorm8x4',
  'snorm16x2', 'snorm16x4', 'unorm16x2', 'unorm16x4', null, null, 'float16x2', 'float16x4'];
const DEPTH = 'depth24plus';                            // D24S8: stencil tests stop in host/d3d8.c
const FRAME_MS = 1000 / 60;
const MOD_CAP = 16 << 20;                                // LRU cap on ShaderModule WGSL bytes (prevents V8/Dawn GC stalls)
const PIPE_BUDGET_MS = 6;                                // parallel async compile budget per packet before drawing

function ringNotify(h, box, word) {
  if (Atomics.load(h, box + B_W_WAIT) !== 0) Atomics.notify(h, box + word, 1);
}
function ringSpin(h, box, seq) {
  for (let k = 0; k < GPU_SPIN; k++) if (Atomics.load(h, box + B_SEQ) !== seq) return true;
  return false;
}
function ringWait(h, box, seq, ms) {
  Atomics.store(h, box + B_R_WAIT, 1);
  const w = Atomics.wait(h, box + B_SEQ, seq, ms);
  Atomics.store(h, box + B_R_WAIT, 0);
  return w;
}
async function ringWaitAsync(h, box, seq) {
  Atomics.store(h, box + B_R_WAIT, 1);
  const r = Atomics.waitAsync(h, box + B_SEQ, seq);
  if (r.async) await r.value;
  Atomics.store(h, box + B_R_WAIT, 0);
  return r.async;
}

// featureLevel 'compatibility' (Chrome 146) also offers OpenGL ES 3.1 phones. Browsers that do not know it ignore the option.
// ?gl=webgl2 asks for the WebGL 2 backend on a browser that has WebGPU too (the dist's fallback check): the shim replaces
// navigator.gpu as soon as it is loaded, so the native path stays untaken.
async function gpuAdapter(canvas = typeof document !== 'undefined' ? document.getElementById('screen') : null, searchStr = null, workerGl = false, nativeOnly = false, toGl = false) {
  gpuAdapter.gen9Fallback = false;
  const params = new URLSearchParams(searchStr != null ? searchStr : (typeof location !== 'undefined' ? location.search : ''));
  let forceGl = false;
  if (typeof sessionStorage !== 'undefined') {
    try { forceGl = sessionStorage.getItem('mp.forceWebGL2') === '1'; } catch { /* storage off */ }
  }
  // iPhone and iPad draw with WebGL 2 (?gl=webgpu goes back). Live visits 2026-12-23..25 that saw a picture and played a minute: WebGPU
  // 110 of 687, WebGL 2 30 of 64, on older phones; 95% of frames under 48 ms against 37. The cause on the phone itself is not known.
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (ios && params.get('gl') !== 'webgpu' && !nativeOnly) toGl = true;
  if (navigator.gpu && !navigator.gpu_js && !(forceGl && params.get('gl') !== 'webgpu') && !toGl && params.get('gl') !== 'webgl2') {
    const native = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility' }).catch(() => null);
    // Intel gen-9 GPUs hit 145/159 DEVICE_HUNG crashes under WebGPU; fall back to WebGL 2 unless ?gl=webgpu.
    const gen9 = !nativeOnly && params.get('gl') !== 'webgpu' && native?.info?.architecture?.toLowerCase() === 'gen-9';
    if (gen9) {
      gpuAdapter.gen9Fallback = true;
    } else if (native || nativeOnly) {
      return native;   // nativeOnly: a retry after a loss; the canvas already belongs to WebGPU
    }
  }
  if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope && !workerGl) return null;
  if (!navigator.gpu_js) await import('./webgpu_gl.js');
  navigator.gpu_js.canvas = canvas;
  return navigator.gpu_js.requestAdapter({ featureLevel: 'compatibility' });
}

// BGRA8 <-> RGBA8 texels: swap bytes 0 and 2 of n words of `src` into `dst` (they may be the same array).
function swapRB(src, dst, n) {
  for (let k = 0; k < n; k++) { const v = src[k]; dst[k] = v & 0xff00ff00 | v >>> 16 & 0xff | (v & 0xff) << 16; }
}

// Copies kept for a rebuild, at most: part1_level1 needs 33 MB with the phone's textures and 1.9 GB with the HD pack
// (measured 2026-12-12). Over it the largest mip levels go first (keep.side halves): a rebuilt device then draws those textures from the
// next level down until the game sends them again. Below KEEP_SIDE_MIN nothing more can go, and a loss reloads the page (web/resume.js).
const MAX_DESKTOP = 128 << 20, MAX_TABLET = 64 << 20, MAX_PHONE = 40 << 20, KEEP_SIDE_MIN = 64;
// ?gpuretry=1 (docs/debug.md): waits before each rebuild attempt. After a driver reset the adapter or device request can fail until
// the driver and the GPU process are back; the first tries are close together, since most of the time they are back at once. Three rebuilds inside REBUILD_WINDOW end the retries, as without the switch.
const RETRY_MS = [0, 50, 150, 300, 500, 1000, 1500, 3000, 6000], REBUILD_WINDOW = 600000;
const jpegPics = k => Promise.all(k.mips.slice(0, 2).filter(Boolean).map(m => createImageBitmap(new Blob([m.data], { type: 'image/jpeg' }), { colorSpaceConversion: 'none', imageOrientation: 'none', premultiplyAlpha: 'none' })));
// Guest texels (BGRA8) of a JPEG and maybe its alpha file, and the next smaller level. Also run by the worker of web/gpu_worker.js lateMain.
async function jpegTexels(pics, w, h) {
  const n = w * h, [p, a] = pics.map(b => { const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }); c.drawImage(b, 0, 0); b.close(); return new Uint32Array(c.getImageData(0, 0, w, h).data.buffer); });
  swapRB(p, p, n);
  if (a) for (let i = 0; i < n; i++) { const v = a[i]; p[i] = p[i] & 0xffffff | Math.round((v & 255) * 0.3 + (v >>> 8 & 255) * 0.59 + (v >>> 16 & 255) * 0.11) << 24; }
  return p;
}
function halve(s, w, h) {
  const W = Math.max(1, w >> 1), H = Math.max(1, h >> 1), o = new Uint32Array(W * H), dx = w > 1 ? 1 : 0, dy = h > 1 ? w : 0, m = 0xff00ff;
  for (let y = 0, i = 0; y < H; y++) for (let x = 0, k = (y << (h > 1)) * w; x < W; x++, k += 1 + dx) {
    const a = s[k], b = s[k + dx], c = s[k + dy], d = s[k + dx + dy];
    o[i++] = (a & m) + (b & m) + (c & m) + (d & m) + 0x20002 >>> 2 & m | ((a >>> 8 & m) + (b >>> 8 & m) + (c >>> 8 & m) + (d >>> 8 & m) + 0x20002 >>> 2 & m) << 8;
  }
  return o;
}
// keep: what the game uploaded once and never sends again, held across a device rebuild (host/d3d8.c frees a managed
// texture's levels after the upload, so the guest's memory is no backup).
async function startGpu(M, canvas, report, onFirst, onPacket, keep, env) {
  const inWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
  env = env || {};
  let wakePump = null;
  const kick = () => { const wake = wakePump; wakePump = null; wake?.(); };
  keep = keep || { tex: new Map(), bufs: new Map(), shaders: new Map(), decls: new Map(), gamma: null, rebuilds: 0, bytes: 0, side: Infinity, dead: [], reads: new Set(), pkt: -1 };
  if (!keep.bufs) keep.bufs = new Map();
  if (!keep.pipes) keep.pipes = new Map();
  const dirty = keep.dirty ||= { tex: new Set(), bufs: new Set(), code: true };      // changed since web/store.js last asked
  const mk = n => keep.tl?.push(n + ' ' + (performance.now() + (env.timeOriginDelta || 0)).toFixed(0));   // web/born.js: where the wake's time goes
  const params = new URLSearchParams(env.search != null ? env.search : (typeof location !== 'undefined' ? location.search : ''));
  const video = env.video !== undefined ? env.video : (typeof window !== 'undefined' ? window.MP_VIDEO : null);
  const deviceKind = env.deviceKind || (typeof window !== 'undefined' ? window.MP_DEVICE : 'desktop') || 'desktop';
  const nonDesktop = deviceKind !== 'desktop';
  const keepMax = deviceKind === 'phone' ? MAX_PHONE : deviceKind === 'tablet' ? MAX_TABLET : MAX_DESKTOP;
  const outVideo = video || null;
  let frameMs = nonDesktop ? (video?.fps === 60 ? 1000 / 60 : 1000 / 30) : video ? (video.fps === 0 ? 0 : 1000 / (video.fps === 30 ? 30 : video.fps === 120 ? 120 : 60)) : FRAME_MS;
  const capture = params.get('capture') === '1';
  const polish = !nonDesktop && !params.has('classic');
  let captureDraws = 0;

  const resumeOn = params.get('resume') !== '0' && !!(env.onLost || globalThis.MPResume);
  const retryOn = params.get('gpuretry') !== '0' && (params.get('resume') !== '0' || params.get('gpuretry') === '1');   // on by default, lite included
  let running = null;                         // pump(), once the device draws
  const drainOn = () => resumeOn && !!running && (!!env.onLost || M.HEAPU8.buffer instanceof (globalThis.SharedArrayBuffer || Array));
  let ready = !keep.rebuilding;               // false: a loss before this attempt ends is the retry loop's, not the handler's below
  mk('gpu start');
  const adapter = await gpuAdapter(canvas, env.search, env.workerGl || !!keep.toGl, !!keep.rebuilding && !keep.toGl, !!keep.toGl);
  if (!adapter) throw new Error('WebGPU: no adapter');
  // ?onepass=1: GPU_PRESENT queues the render target's own texture and gives the target a spare one (no full-screen copy);
  // the old picture is copied back only if the next frame reads it (unstale). A 1:1 blit also skips its intermediate.
  // After the adapter: in the lite worker the WebGL 2 shim (gpu_js) only exists once gpuAdapter() has loaded it.
  // Android/mobile Dawn GLES/Vulkan: midMode doubles GPU VRAM/compute/draw pressure (5.4x GPU loss, -12% retention),
  // so disable midMode by default on non-Apple nonDesktop (Android Dawn) and WebGL 2, while keeping Apple Metal WebGPU at 60 fps.
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  const isAppleGpu = !navigator.gpu_js && (/apple/i.test(adapter.info?.vendor || '') || (!/Android/i.test(ua) && /Macintosh|Mac OS/i.test(ua)));
  let midMode = (params.get('mid') || (navigator.gpu_js || (nonDesktop && !isAppleGpu) ? '0' : '1')) !== '0' && !(deviceKind === 'desktop' ? video?.fps === 30 : video?.only30) && typeof SharedArrayBuffer !== 'undefined' && M.HEAP32.buffer instanceof SharedArrayBuffer;
  let MID_MS = 1000 / (+params.get('midhz') || 30);      // the time of a game step
  let midOn = params.get('mid') !== 'auto';    // auto: off until web/index.html deskWatch asks for it
  if ((midMode || params.has('midlog')) && !globalThis.MidFrame) await import('./midframe.js');
  if (globalThis.MidFrame && 16 * MidFrame.BLOCK !== GPU_USTEP) { midMode = false; report('gpu.js: mid off (midframe.js has another uniform block)'); }
  const glMobile = !!navigator.gpu_js && nonDesktop;
  const onePass = (params.get('onepass') === '1' || (!!navigator.gpu_js && params.get('onepass') !== '0')) && !midMode;
  // The game's target gets 4 samples a pixel and the shown texture is their average (resolve at the end of a pass): no stairs on cars and
  // walls. On for iPhone and iPad in WebGL 2, except Ultra Lite (?aa=1 off, ?aa=2|4 anywhere). Not measured on a real iPhone (2026-12-27).
  const iosGl = glMobile && (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1));
  const AA = params.has('aa') ? ([2, 4].includes(+params.get('aa')) ? +params.get('aa') : 1) : iosGl && video?.up !== 'bilinear' ? 4 : 1;
  const hudSplitOn = params.get('hudsplit') === '1';   // opt-in: async replay drops/flashes 2D menu/splash frames on repeat/ring wrap
  const gpuBench = params.get('gpubench') === '1';
  const bench = gpuBench ? { f: 0, passes: 0, clears: 0, inPassClears: 0, discMs: 0, discDs: 0, hudDraws: 0, draws: 0, runMs: 0 } : null;
  let totalWgslBytes = 0;
  const hasCoreFeat = adapter.features.has('core-features-and-limits');
  const core = (hasCoreFeat || !navigator.gpu_js && !adapter.isCompatibilityMode && (adapter.limits?.maxStorageBuffersPerShaderStage ?? 0) >= 8) && !params.has('compat');
  if (gpuAdapter.gen9Fallback && navigator.gpu_js) report('gpu.js: Intel gen-9 WebGPU skipped (DEVICE_HUNG), using WebGL 2');
  report(`gpu.js: adapter ${adapter.info?.vendor || '?'} ${adapter.info?.architecture || ''} ${adapter.info?.description || ''} ${core ? 'core' : 'compat'}${inWorker ? ' [worker]' : ''}`);
  // Unless ?jtex=0: textures live on the GPU, in keep and on disk as BC7 blocks (web/jtex.js). Without BC (WebGL 2 after a loss) kept blocks go up as pixels.
  let bcOn = params.get('jtex') !== '0' && core && !navigator.gpu_js && adapter.features.has('texture-compression-bc');
  if ((bcOn || [...keep.tex.values()].some(k => k.bc || k.jpg)) && !globalThis.createJtex) await import('./jtex.js');
  const reqFeat = [...(hasCoreFeat && core ? ['core-features-and-limits'] : []), ...(bcOn ? ['texture-compression-bc'] : [])];
  const device = await adapter.requestDevice(reqFeat.length ? { requiredFeatures: reqFeat } : {});
  if (midMode && !navigator.gpu_js && (device.limits.maxComputeWorkgroupSizeX < 96 || device.limits.maxComputeInvocationsPerWorkgroup < 96 || device.limits.maxStorageBuffersPerShaderStage < 4)) {
    midMode = false; report('gpu.js: mid off (device limits below 96/4)');
  }
  if (bcOn && (device.limits.maxComputeWorkgroupSizeX < 8 || device.limits.maxComputeWorkgroupSizeY < 8 || device.limits.maxStorageBuffersPerShaderStage < 2 || device.limits.maxStorageTexturesPerShaderStage < 1)) {
    bcOn = false; report('gpu.js: BC7 off (device limits)');
  }
  // Self-test on the player's own GPU, off the first picture's path: encode one known 8x4 BC7 texture and run one known in-between matrix,
  // read back, compare; turn the path off by itself if wrong. ?selftest=0 skips, ?selftest=fail|bc|mid injects a failure for testing.
  const selfMode = params.get('selftest') || '';
  if (!navigator.gpu_js && selfMode !== '0' && (bcOn || midMode)) setTimeout(async () => {
    const t0 = performance.now(), failBc = why => { bcOn = false; report(`gpu.js: self-test turned BC7 off (${why})`); };
    const failMid = why => { midMode = false; if (mid?.band) new Float32Array(M.HEAPU32.buffer, 4 * mid.band, 2).fill(0); midClear(); mid = null; report(`gpu.js: self-test turned mid off (${why})`); };
    let bcMs = -1, midMs = -1;
    const testBc = async () => {
      if (!bcOn || lost) return;
      const tb = performance.now();
      try {
        if (selfMode === 'fail' || selfMode === 'bc') throw new Error('forced');
        device.pushErrorScope('validation');
        const rgba = new Uint8Array(8 * 4 * 4);
        for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) {
          const o = (y * 8 + x) * 4, i = y * 4 + (x & 3);
          if (x < 4) { rgba[o] = 32 + i * 14; rgba[o + 1] = 240 - i * 12; rgba[o + 2] = 48 + i * 10; rgba[o + 3] = 255; }
          else { rgba[o] = 40 + (x & 3) * 50; rgba[o + 1] = 220 - (x & 3) * 40; rgba[o + 2] = 80 + (x & 3) * 30; rgba[o + 3] = ((x + y) & 1) ? 255 : 0; }
        }
        const src = device.createTexture({ size: [8, 4], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        device.queue.writeTexture({ texture: src }, rgba, { bytesPerRow: 32 }, [8, 4]);
        const J = createJtex(device);
        let blkP; const onB = buf => { blkP = buf.mapAsync(GPUMapMode.READ).then(() => { const d = new Uint8Array(buf.getMappedRange().slice(0, 32)); buf.unmap(); buf.destroy(); return d; }); };
        onB.from = 0;
        const bcTex = J.pack(src, onB);
        const [blk, err] = await Promise.all([blkP, device.popErrorScope()]);
        bcTex.destroy(); src.destroy(); J.trim();
        if (err) throw new Error(err.message);
        const dec = bc7Pixels(blk, 8, 4);
        let maxD = 0, badA = 0;
        for (let i = 0; i < rgba.length; i += 4) {
          const d = Math.max(Math.abs(dec[i] - rgba[i + 2]), Math.abs(dec[i + 1] - rgba[i + 1]), Math.abs(dec[i + 2] - rgba[i]), Math.abs(dec[i + 3] - rgba[i + 3]));
          if (d > maxD) maxD = d;
          if ((rgba[i + 3] === 0 && dec[i + 3] !== 0) || (rgba[i + 3] === 255 && dec[i + 3] !== 255)) badA++;
        }
        if (maxD > 16 || badA) throw new Error(`maxD=${maxD} badA=${badA}`);
        bcMs = +(performance.now() - tb).toFixed(1);
      } catch (e) { if (!lost) failBc(e?.message || String(e)); }
    };
    const testMid = async () => {
      if (!midMode || params.get('midgpu') === '0' || lost) return;
      const tm = performance.now();
      try {
        if (selfMode === 'fail' || selfMode === 'mid') throw new Error('forced');
        device.pushErrorScope('validation');
        const BU = GPUBufferUsage, mod = device.createShaderModule({ code: MidFrame.WGSL });
        const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: mod, entryPoint: 'uni' } });
        const cam = new Float32Array(MidFrame.CAM);
        cam.set([1, 0, 0, 1,  0, 1, 0, 2,  0, 0, 1, 3,  1.5, 2.0, 640, 360,  0.5, 0, 0, 0]);
        const N = 4 * MidFrame.BLOCK, HP = 4 * MidFrame.HP, ua = new Float32Array(2 * N), ub = new Float32Array(2 * N);     // two blocks: the second shows the stride
        ua[304] = 0.9; ub[304] = 0.1; ua[305] = 0.2; ub[305] = 0.4;
        const rec = new Float32Array(MidFrame.REC), recU = new Uint32Array(rec.buffer);
        recU[0] = 0; recU[1] = 0; recU[2] = 1; recU[30] = 1;
        rec.set([1, 0, 0, 3,  0, 1, 0, 4,  0, 0, 1, 6], 4);
        rec.set([1, 0, 0, 1,  0, 1, 0, 2,  0, 0, 1, 4], 16);
        rec[28] = 1.001; rec[29] = -0.25;
        const mk = (d, u) => { const b = device.createBuffer({ size: d.byteLength, usage: u | BU.COPY_DST }); device.queue.writeBuffer(b, 0, d); return b; };
        const bC = mk(cam, BU.UNIFORM), bA = mk(ua, BU.STORAGE), bB = mk(ub, BU.STORAGE), bR = mk(rec, BU.STORAGE);
        const bO = device.createBuffer({ size: 8 * N, usage: BU.STORAGE | BU.COPY_SRC }), bM = device.createBuffer({ size: 4 * N, usage: BU.MAP_READ | BU.COPY_DST });
        const e = device.createCommandEncoder(), p = e.beginComputePass();
        p.setPipeline(pipe);
        p.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [bC, bA, bB, bO, bR].map((buffer, binding) => ({ binding, resource: { buffer } })) }));
        p.dispatchWorkgroups(1, MidFrame.BLOCK / 64); p.end(); e.copyBufferToBuffer(bO, GPU_USTEP, bM, 0, 4 * N);     // the draws read slot 1 here
        device.queue.submit([e.finish()]);
        const [, err] = await Promise.all([bM.mapAsync(GPUMapMode.READ), device.popErrorScope()]);
        const out = new Float32Array(bM.getMappedRange().slice(0)); bM.unmap();
        for (const b of [bC, bA, bB, bR, bO, bM]) b.destroy();
        if (err) throw new Error(err.message);
        const checks = [[3, 4.5], [7, 10.0], [11, 8.0 * 1.001 - 0.25], [15, 8.0], [304, 0.1], [305, 0.3], [HP, 1 / 640], [HP + 1, 1 / 360]];
        for (const [idx, want] of checks) if (!(Math.abs(out[idx] - want) < 1e-3)) throw new Error(`o[${idx}]=${out[idx]} want ${want}`);
        midMs = +(performance.now() - tm).toFixed(1);
      } catch (e) { if (!lost) failMid(e?.message || String(e)); }
    };
    await Promise.all([testBc(), testMid()]);
    if (!lost && (bcMs >= 0 || midMs >= 0)) report(`gpu.js: self-test ok (bc ${bcMs} ms, mid ${midMs} ms, total ${(performance.now() - t0).toFixed(1)} ms)`);
  }, 0);
  mk('device');
  // X8R8G8B8 color. Chrome 159's OpenGL ES backend stores bgra8unorm as GL_BGRA8_EXT, and Qualcomm Adreno drivers refuse it in
  // glTexStorage2D: the device is lost at the first texture (13 field sessions; Dawn e478d9d0a2 moves Qualcomm to GL_RGBA8 later).
  // GL_RGBA8 is core ES and native in WebGL 2: compat WebGPU and WebGL 2 both use rgba8unorm everywhere, swapping R<->B
  // once in 32-bit words via a reusable scratch buffer (zero per-mip JS allocation, zero byte-swizzle in webgpu_gl.js).
  const rgba = !core, texProbe = !core && !navigator.gpu_js, COLOR = rgba ? 'rgba8unorm' : 'bgra8unorm';
  // Below core (native Dawn compat), name the texture a lost device died on: the oldest one whose error scope had not answered yet.
  const texWait = new Map();
  let texN = 0, texLast = '';
  function newTex(desc) {
    if (!texProbe) return device.createTexture(desc);
    const n = ++texN, name = texLast = `${desc.format} ${desc.size[0]}x${desc.size[1]} m${desc.mipLevelCount || 1} u${desc.usage} #${n}`;
    texWait.set(n, name);
    device.pushErrorScope('validation');
    try { return device.createTexture(desc); }
    finally {
      device.popErrorScope().then(e => { if (e && errors++ < 20) report(`webgpu: texture ${name}: ${e.message}`); if (!lost) texWait.delete(n); }, () => {});
    }
  }
  let rec = null, errors = 0, lost = false, superseded = false, readsInFlight = 0;
  let mid = null, midClear = () => {};        // ?mid=1, below
  let bindGen = 0;                            // counts textures and buffers that went away
  device.addEventListener('uncapturederror', e => { if (errors++ < 20) report('webgpu: ' + e.error.message); });

  let isHidden = typeof document !== 'undefined' ? document.hidden : !!env.hidden;
  let visibleResolve = null;
  const waitVisible = (ms = 500) => new Promise(ok => {
    if (!isHidden) { setTimeout(ok, ms); return; }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', ok, { once: true });
    else visibleResolve = ok;
  });

  device.lost.then(async i => {
    lost = true;
    const texAt = texProbe && texN ? ` [tex ${texWait.values().next().value || 'none pending, last ' + texLast}]` : '';
    if (texAt) report(`webgpu: lost${texAt}`);
    kick();
    if (!ready) return;
    if (shared) Atomics.notify(M.HEAP32, box + B_SEQ);   // this pump ends now: asleep beside the new one it would take the game's one wake-up
    clearInterval(paceState.hiddenTimer);
    paceState.hiddenTimer = 0;
    lastSrc = null;
    midClear();
    if (paceState.lastQ) { paceState.lastQ.tex.destroy(); paceState.lastQ = null; }
    if (retryOn && keep.rebuilds && performance.now() - keep.at > REBUILD_WINDOW) keep.rebuilds = 0;
    if (retryOn && !keep.over && keep.rebuilds < 3 && (!navigator.gpu_js || env.freshCanvas)) {
      // A driver that hung once on WebGPU hangs again (145 of 159 DEVICE_HUNG reports: Intel gen-9): the same game goes on in WebGL 2.
      if (!navigator.gpu_js && env.freshCanvas && (/DEVICE_HUNG/.test(i.message) || params.get('gpuhang') === '1')) keep.toGl = true;
      superseded = true; keep.rebuilds++; if (rec) { const r = rec(); keep.first = { tex: new Set(r.tex), bufs: new Set(r.bufs) }; }      // the last pictures' textures first
      for (const _ of paceState.shownQ.splice(0)) shown();
      report(`[boot] gpu.js: device lost (${i.reason}), rebuilding, ${(keep.bytes / 1048576).toFixed(0)} MB kept`);
      const t0 = performance.now();
      // A killed GPU process also cuts a worker canvas from the screen for good (Chrome 159: frames counted, picture black).
      let cv = env.freshCanvas ? await env.freshCanvas() : canvas;
      let tries = 0;
      for (const ms of RETRY_MS) {
        await waitVisible(ms);
        keep.rebuilding = true;
        try {
          await startGpu(M, cv, report, null, onPacket, keep, env);
          keep.rebuilding = false; keep.at = performance.now();
          report(`[boot] gpu.js: device rebuilt, ${((keep.at - t0) / 1000).toFixed(1)} s after the loss`);
          return;
        } catch (e) {
          keep.rebuilding = false; report(`[boot] gpu.js: rebuild attempt failed: ${e?.message || e}`);
          // Chrome refuses WebGPU for over a minute after a second GPU process death, and gives WebGL 2 at once.
          // Switching from a canvas whose context type was already bound (or lost) requires a fresh canvas.
          if (env.freshCanvas) {
            if (!navigator.gpu_js && ++tries >= 3) keep.toGl = true;
            cv = await env.freshCanvas();
          }
        }
      }
      superseded = false;
    }
    if (drainOn()) {                          // web/resume.js decides: save and reload, or the stop below
      const stop = `STOP webgpu: device lost: ${i.reason} ${i.message}`;
      drain();
      const glNow = !!navigator.gpu_js || !!keep.toGl;
      if (env.onLost) env.onLost(stop, glNow); else globalThis.MPResume.lost(stop, glNow);
      return;
    }
    if (!navigator.gpu_js) {
      if (env.onForceWebGL2) env.onForceWebGL2();
      else if (typeof sessionStorage !== 'undefined') try { sessionStorage.setItem('mp.forceWebGL2', '1'); } catch { /* storage off */ }
    }
    report(`STOP webgpu: device lost: ${i.reason}${texAt} ${i.message}`);
  });

  // D3DCOLOR vertices use 'unorm8x4-bgra' (VFMT). Chrome < 131 and iOS 26.0.1 reject it;
  // when unsupported, pipeline() binds 'unorm8x4' and swizzles i.vN -> (i.vN.bgra) in WGSL.
  let bgraOk = !params.has('nobgra'), swzSeen = false;
  if (!navigator.gpu_js && bgraOk) {
    device.pushErrorScope('validation');
    let why = '';
    try {
      const m = device.createShaderModule({ code: '@vertex fn vs(@location(0) c: vec4f) -> @builtin(position) vec4f { return c; } @fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }' });
      device.createRenderPipeline({ layout: 'auto', vertex: { module: m, entryPoint: 'vs', buffers: [{ arrayStride: 4, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm8x4-bgra' }] }] },
        fragment: { module: m, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] } });
    } catch (e) { why = e.message; }
    const err = await device.popErrorScope().catch(() => null);
    if (why || err) { bgraOk = false; report(`gpu.js: webgpu unorm8x4-bgra unsupported (${why || err.message}); using WGSL bgra swizzle`); }
  }

  const ctx = canvas.getContext('webgpu');
  const screenFormat = rgba ? COLOR : (navigator.gpu_js || navigator.gpu).getPreferredCanvasFormat();
  ctx.configure({ device, format: screenFormat, alphaMode: 'opaque' });
  const box = M._rn_gpu_mailbox() >>> 2;    // >>>: the heap passes 2^31
  const shared = typeof SharedArrayBuffer !== 'undefined' && M.HEAP32.buffer instanceof SharedArrayBuffer;
  const wake = word => { if (shared) ringNotify(M.HEAP32, box, word); else M.rnWake?.(); };
  const fail = msg => { throw new Error('gpu.js: ' + msg); };
  const abi = () => M.HEAPU32[box + B_ABI] === GPU_ABI || fail(`host/gpu.h is ABI ${M.HEAPU32[box + B_ABI]}, this file ${GPU_ABI}`);
  if (!env.go) abi();                       // env.go: the engine is still starting (web/born.js), its mailbox comes later
  const res = new Map();                    // id -> {tex, view, w, h, depth, clear, used}
  const bufs = new Map();                   // id -> {buf, size, usage, used}
  const shaders = new Map(), decls = keep.decls;

  // ShaderModule LRU (fixes M2-GPU-MOD-GC-01: cap Dawn/V8 external WGSL memory to <= 16 MB).
  const modLru = new Map();
  let modBytes = 0;
  function getShaderMod(sh, bgraMask) {
    const key = bgraMask ? (sh.id * 65536 + bgraMask) : sh.id;
    let m = bgraMask ? sh.swz.get(bgraMask) : sh.module;
    if (m) {
      const e = modLru.get(key);
      if (e) { modLru.delete(key); modLru.set(key, e); }
      return m;
    }
    let code = sh.code;
    if (bgraMask) {
      for (let k = 0; k < 16; k++) if (bgraMask >> k & 1) code = code.replace(new RegExp(`\\bi\\.v${k}\\b`, 'g'), `(i.v${k}.bgra)`);
      if (!swzSeen) { swzSeen = true; report('gpu.js: vertex colors read as unorm8x4 + WGSL .bgra'); }
    }
    m = device.createShaderModule({ code });
    if (bgraMask) sh.swz.set(bgraMask, m); else sh.module = m;
    const bytes = code.length;
    modLru.set(key, { sh, bgraMask, bytes });
    modBytes += bytes;
    while (modBytes > MOD_CAP && modLru.size > 4) {
      const oldestKey = modLru.keys().next().value;
      if (oldestKey === key) break;
      const old = modLru.get(oldestKey);
      modLru.delete(oldestKey);
      modBytes -= old.bytes;
      if (old.bgraMask) old.sh.swz.delete(old.bgraMask);
      else old.sh.module = null;
    }
    return m;
  }

  // Guest texels (BGRA8, tightly packed bytes) as writeTexture takes them. Reusable power-of-2 scratch: zero per-mip GC.
  let swapBuf = new Uint32Array(0), swapU8 = new Uint8Array(0);
  function texels(bytes) {
    if (!rgba) return bytes;
    const n = bytes.length >>> 2;
    if (swapBuf.length < n) {
      let cap = swapBuf.length || 16384;
      while (cap < n) cap *= 2;
      swapBuf = new Uint32Array(cap);
      swapU8 = new Uint8Array(swapBuf.buffer);
    }
    let src = swapBuf;
    if (bytes.byteOffset & 3) swapU8.set(bytes); else src = new Uint32Array(bytes.buffer, bytes.byteOffset, n);
    swapRB(src, swapBuf, n);
    return swapU8.subarray(0, 4 * n);
  }
  function makeTex(id, w, h, levels, bc = false) {
    const tex = newTex({ size: [w, h], mipLevelCount: levels, format: bc ? 'bc7-rgba-unorm' : COLOR,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
    res.set(id, { tex, view: tex.createView(), w, h, skip: 0, bc });
  }
  // Level l of texture t. bc: data is BC7 blocks, else guest texels.
  // Chunk >2 MiB uploads into <=2 MiB row slices so Dawn's 4 MiB DynamicUploader ring never overflows on Intel gen-9.
  const up4 = n => n + 3 & ~3, TEX_CHUNK_BYTES = 2 << 20;
  function writeTexChunked(tex, l, payload, bpr, w, th, isBc) {
    const rows = isBc ? (th >>> 2) : th;
    if (bpr * rows <= TEX_CHUNK_BYTES || rows <= 1) {
      device.queue.writeTexture({ texture: tex, mipLevel: l }, payload, { bytesPerRow: bpr, rowsPerImage: rows }, [w, th]);
      return;
    }
    const stepRows = Math.max(1, Math.floor(TEX_CHUNK_BYTES / bpr));
    for (let r = 0; r < rows; r += stepRows) {
      const nRows = Math.min(stepRows, rows - r);
      const byteOff = r * bpr, byteLen = nRows * bpr;
      const slice = payload.subarray(byteOff, Math.min(payload.byteLength, byteOff + byteLen));
      device.queue.writeTexture(
        { texture: tex, mipLevel: l, origin: [0, isBc ? (r << 2) : r, 0] },
        slice,
        { bytesPerRow: bpr, rowsPerImage: nRows },
        [w, isBc ? (nRows << 2) : nRows]
      );
    }
  }
  function putLevel(t, l, w, th, data, bc) {
    if (bc && t.bc) {
      const aw = up4(w), ah = up4(th);
      writeTexChunked(t.tex, l, data, 4 * aw, aw, ah, true);
    } else {
      writeTexChunked(t.tex, l, texels(bc ? bc7Pixels(data, w, th) : data), 4 * w, w, th, false);
    }
  }
  function makeTarget(id, w, h, depth) {
    const tex = newTex({ size: [w, h], format: depth ? DEPTH : COLOR, sampleCount: depth ? AA : 1,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | (depth ? 0 : GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | (onePass ? GPUTextureUsage.COPY_DST : 0)) });
    // A new depth starts far, not at the 0 of a new texture: the game clears only a door's rectangle and goes on with the last picture's rest.
    const ms = AA > 1 && !depth ? newTex({ size: [w, h], format: COLOR, sampleCount: AA, usage: GPUTextureUsage.RENDER_ATTACHMENT }) : null;
    res.set(id, { tex, view: tex.createView(), w, h, depth, ms, msView: ms?.createView(), clear: depth ? 1 : undefined });
  }
  function makeBuf(id, size, isIdx) {
    const sz = Math.max(4, (size + 3) & ~3);
    const usage = (isIdx ? GPUBufferUsage.INDEX : GPUBufferUsage.VERTEX) | GPUBufferUsage.COPY_DST;
    const buf = device.createBuffer({ size: sz, usage });
    bufs.set(id, { buf, size: sz, isIdx, used: 0 });
  }
  // The levels of k still kept start at the first one present; the texture is made from there. t.skip: levels missing above it.
  const firstKept = k => { let l = 0; while (l < k.levels - 1 && !k.mips[l]) l++; return k.mips[l] ? l : 0; };
  // The game sends a level the rebuilt texture has no room for: the whole chain again, with what is there copied in.
  function regrow(id, t, from = 0) {          // from: its largest level now
    flushEnc(); dropBinds(id);
    const k = keep.tex.get(id), old = t.tex, n = k.levels - t.skip;
    makeTex(id, Math.max(1, k.w >> from), Math.max(1, k.h >> from), k.levels - from, t.bc); res.get(id).skip = from;
    const size = (x, l) => t.bc ? up4(Math.max(1, x >> l)) : Math.max(1, x >> l), e = device.createCommandEncoder();
    for (let l = 0; l < n; l++) e.copyTextureToTexture({ texture: old, mipLevel: l }, { texture: res.get(id).tex, mipLevel: l + t.skip - from }, [size(k.w, l + t.skip), size(k.h, l + t.skip)]);
    device.queue.submit([e.finish()]);
    old.destroy();
    return res.get(id);
  }
  // keep.far (web/gpu_worker.js): a file for the levels that are not kept in memory. k.far[level] = [w, h, place, length].
  function toFar(k, l, w, th, data) {
    if (!keep.far) return false;
    k.far ||= []; if (k.far[l]) keep.far.free(k.far[l]);
    const at = keep.far.put(data); k.far[l] = at < 0 ? null : [w, th, at, data.length];
    return at >= 0;
  }
  // A level of k in memory, or in the file when it is larger than side.
  function store(k, l, w, th, data, side) {
    const old = k.mips[l];
    if (!old && l < k.levels - 1 && Math.max(w, th) > side && (!k.bc || smallNext(k, l)) && (toFar(k, l, w, th, data) || !k.bc)) return;
    if (old && old.data.length >= data.length && old.w === w) old.data.set(data);
    else { keep.bytes += data.length - (old?.data.length || 0); k.mips[l] = { data: data.slice(), w, th }; }
  }
  const smallNext = (k, l) => Math.min(k.w, k.h) >> l + 1 >= 4 && !((k.w | k.h) & (8 << l) - 1);      // a BC7 texture may start at level l + 1
  const forget = id => { dirty.tex.add(id); if (keep.tex.get(id)?.hold) keep.tex.get(id).hold = false; for (const f of keep.tex.get(id)?.far || []) if (f) keep.far?.free(f); for (const m of keep.tex.get(id)?.mips || []) if (m) keep.bytes -= m.data.length; keep.tex.delete(id); };
  const forgetBuf = id => { dirty.bufs.add(id); const kb = keep.bufs.get(id); if (kb?.data) keep.bytes -= kb.data.length; keep.bufs.delete(id); };
  const holding = keep.holding ||= new Set();   // entries whose texels wait for their blocks: not counted against the cap
  const held = () => { let n = 0; for (const k of holding) if (!k.hold) holding.delete(k); else for (const m of k.mips) if (m) n += m.data.length; return n; };
  const checkKeepCap = () => {
    const KEEP_MAX = keepMax + held();
    while (keep.bytes > KEEP_MAX && keep.side > KEEP_SIDE_MIN) {
      if (keep.side === Infinity) { keep.side = 4096; report(`[boot] gpu.js: resources over ${keepMax >> 20} MB, the largest texture levels are not kept`); }
      keep.side /= 2;
      for (const [id, k] of keep.tex) for (let l = 0; k.mips && !k.jpg && !k.hold && l < k.mips.length - 1; l++) {
        const m = k.mips[l];
        if (m && k.mips[l + 1] && (!k.bc || smallNext(k, l)) && Math.max(m.w, m.th) > keep.side) { keep.bytes -= m.data.length; k.mips[l] = null; if (toFar(k, l, m.w, m.th, m.data)) dirty.tex.add(id); }
      }
    }
    if (keep.bytes <= KEEP_MAX) return;
    keep.over = true; keep.bytes = 0;
    for (const k of keep.tex.values()) if (k.mips) k.mips.length = 0;
    keep.bufs.clear();
    report(`[boot] gpu.js: resources over ${keepMax >> 20} MB, no in-place device recovery`);
  };

  // ---- the screen ---------------------------------------------------------------------------------
  const paceHdr = env.paceSab ? new Int32Array(env.paceSab, 0, 5) : null;
  const RN_PACE = globalThis.RN_PACE ||= { shown: 0, dropped: 0 };
  const PACE_STAGE = Object.freeze({ IDLE: 'idle', ACTIVE: 'active', HIDDEN: 'hidden' });
  const paceState = {
    stage: PACE_STAGE.IDLE,
    shownQ: [],
    freeQ: [],
    lastQ: null,
    lastRaf: 0,
    rafEma: 16.67,
    nextShow: 0,
    firstFrame: !!onFirst,
    hiddenTimer: 0,
  };
  let extra = 0;                            // a picture drawn again (redraw): not one of the game's own
  const shown = () => {
    if (extra) { extra--; return; }
    Atomics.add(M.HEAP32, box + B_SHOWN, 1);
    wake(B_SHOWN); if (!redone) nudge();
  };
  function paceSetStage(next) { paceState.stage = next; }
  function paceEnqueue(q) { paceState.shownQ.push(q); }
  function paceOnRaf(t) {
    const fit = paceHdr ? Atomics.load(paceHdr, 4) : RN_PACE.fit;     // web/index.html fitWatch: the rate this device has shown it can hold
    if (fit > 0) frameMs = 1000 / fit; else if (fit) { midOn = fit !== -2; if (!params.has('midhz')) MID_MS = 1000 / (fit === -3 ? 60 : 30); }     // deskWatch: -1 pictures between 30 steps, -3 between 60, -2 none
    if (paceState.lastRaf > 0) {
      const dt = t - paceState.lastRaf;
      if (dt > 2 && dt < 100) paceState.rafEma = paceState.rafEma * 0.85 + dt * 0.15;
    }
    paceState.lastRaf = t;
    paceSetStage(PACE_STAGE.ACTIVE);
  }
  // Phase-locked frame pacing: eliminates 60 Hz phase-beat skips while cleanly throttling 120->60 or 60->30.
  function pacePopReady(t) {
    if (!paceState.shownQ.length) return null;
    if (frameMs === 0) return paceState.shownQ.shift();
    // Native display refresh matches target (within 10%): present every rAF tick with zero synthetic drift.
    if (Math.abs(paceState.rafEma - frameMs) < frameMs * 0.12) {
      paceState.nextShow = t + frameMs;
      return paceState.shownQ.shift();
    }
    if (t < paceState.nextShow - frameMs * 0.25) return null;
    if (!paceState.nextShow || t - paceState.nextShow > frameMs * 1.5) paceState.nextShow = t + frameMs;
    else paceState.nextShow += frameMs;
    return paceState.shownQ.shift();
  }
  let shownAt = 0;
  function paceMarkShown() {
    const now = performance.now(), dt = now - shownAt; shownAt = now;   // late: on screen half a period or more after its turn
    if (dt > 1.5 * (frameMs || 1000 / 60) && dt < 1000) { if (paceHdr) Atomics.add(paceHdr, 3, 1); else RN_PACE.late = (RN_PACE.late || 0) + 1; }
    if (paceHdr) Atomics.add(paceHdr, 0, 1);
    else RN_PACE.shown++;
    env.onPresent?.();
    if (paceState.firstFrame) {
      paceState.firstFrame = false;
      if (!navigator.gpu_js && params.get('pipes') === '1') pipesEarly();      // Uber-FFP collapses 510 pipelines -> ~20 (~12 KB WGSL); skip 958 KB pipes.json unless explicitly requested
      if (keep.tl) { mk(`first picture, ${noPipe} draws left out`); env.onWoken?.(keep.tl.splice(0), canvas, () => device.queue.onSubmittedWorkDone()); keep.tl = null; }
      onFirst();
    }
  }
  function paceRecycle(q) { paceState.freeQ.push(q); shown(); }
  function paceDropHidden(now) {
    if (now - paceState.lastRaf <= 250) return;
    paceSetStage(PACE_STAGE.HIDDEN);
    if (!paceState.shownQ.length) return;
    if (paceHdr) Atomics.add(paceHdr, 1, 1);
    else RN_PACE.dropped++;
    paceRecycle(paceState.shownQ.shift());
  }

  const gammaExpr = outVideo && Number.isFinite(outVideo.gamma) && outVideo.gamma !== 1
    ? `o = pow(o, vec3f(${Math.min(1.2, Math.max(0.8, outVideo.gamma)).toFixed(6)}));` : '';
  const screenMod = device.createShaderModule({ code: `
    @group(0) @binding(0) var src: texture_2d<f32>;
    @group(0) @binding(1) var lut: texture_2d<f32>;
    @group(0) @binding(2) var smp: sampler;
    const POLISH = ${polish ? 'true' : 'false'};   // ?classic or phone/tablet: crisp text/HUD, less bandwidth
    fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.299, 0.587, 0.114)); }
    fn fxaa(p: vec2f) -> vec3f {
      let px = 1.0 / vec2f(textureDimensions(src));
      let uv = p * px;
      let m = textureSampleLevel(src, smp, uv, 0.0).rgb;
      let lm = luma(m);
      let nw = luma(textureSampleLevel(src, smp, uv + vec2f(-1.0, -1.0) * px, 0.0).rgb);
      let ne = luma(textureSampleLevel(src, smp, uv + vec2f( 1.0, -1.0) * px, 0.0).rgb);
      let sw = luma(textureSampleLevel(src, smp, uv + vec2f(-1.0,  1.0) * px, 0.0).rgb);
      let se = luma(textureSampleLevel(src, smp, uv + vec2f( 1.0,  1.0) * px, 0.0).rgb);
      let lo = min(lm, min(min(nw, ne), min(sw, se)));
      let hi = max(lm, max(max(nw, ne), max(sw, se)));
      if (hi - lo < max(0.04, hi * 0.15)) { return m; }
      var d = vec2f(-((nw + ne) - (sw + se)), (nw + sw) - (ne + se));
      let rd = max((nw + ne + sw + se) * 0.03125, 0.0078125);
      d = clamp(d / (min(abs(d.x), abs(d.y)) + rd), vec2f(-8.0), vec2f(8.0)) * px;
      let a = 0.5 * (textureSampleLevel(src, smp, uv + d * (1.0 / 3.0 - 0.5), 0.0).rgb + textureSampleLevel(src, smp, uv + d * (2.0 / 3.0 - 0.5), 0.0).rgb);
      let b = a * 0.5 + 0.25 * (textureSampleLevel(src, smp, uv - d * 0.5, 0.0).rgb + textureSampleLevel(src, smp, uv + d * 0.5, 0.0).rgb);
      let lb = luma(b);
      return select(b, a, lb < lo || lb > hi);
    }
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
      let t = select(textureSampleLevel(src, smp, p.xy / vec2f(textureDimensions(src)), 0.0).rgb, fxaa(p.xy), POLISH);
      let c = clamp(vec3i(t * 255.0 + 0.5), vec3i(0), vec3i(255));
      var o = vec3f(textureLoad(lut, vec2i(c.x, 0), 0).r, textureLoad(lut, vec2i(c.y, 0), 0).g, textureLoad(lut, vec2i(c.z, 0), 0).b);
      ${gammaExpr}
      if (POLISH) { o = mix(o, o * o * (3.0 - 2.0 * o), 0.18); o = clamp(mix(vec3f(luma(o)), o, 1.10), vec3f(0.0), vec3f(1.0)); }
      return vec4f(o, 1.0);
    }` });
  const screenPipe = device.createRenderPipeline({ layout: 'auto', vertex: { module: screenMod, entryPoint: 'vs' },
    fragment: { module: screenMod, entryPoint: 'fs', targets: [{ format: screenFormat }] }, primitive: { topology: 'triangle-list' } });
  const lut = newTex({ size: [256, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const lutView = lut.createView();
  const lutData = new Uint8Array(1024);
  for (let i = 0; i < 256; i++) lutData.set([i, i, i, 255], 4 * i);
  device.queue.writeTexture({ texture: lut }, lutData, { bytesPerRow: 1024 }, [256, 1]);
  const screenNear = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

  let canvasW = env.cssW || 0, canvasH = env.cssH || 0, curDpr = env.dpr || (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
  let screenDirty = false, resizeRedraw = false, gameW = canvas.gameW || 0, gameH = canvas.gameH || 0;
  const hasResizeObserver = !inWorker && typeof ResizeObserver === 'function';
  const updateCanvasRect = () => {
    if (inWorker || typeof window === 'undefined') return;
    const r = canvas.getBoundingClientRect(); canvasW = r.width; canvasH = r.height;
    curDpr = window.devicePixelRatio || 1;
  };
  const resizeScreen = () => {
    if (!outVideo || !canvasW || !canvasH) return;
    // Mobile WebGL 2 (e.g. Mali-G52 / Adreno 610): cap swapchain DPR to 1.0 unless ?hidpi=1 so the display compositor
    // handles final panel upscale for free instead of shading 2.5-3.1x more swapchain pixels on the GPU.
    // iPhone: as many pixels as the game drew. At DPR 1 a 1388x640 picture went through 852x393 and lost 62% of its pixels (2026-12-26..27);
    // more than the game drew would be the same picture for more memory, since Safari enlarges with the same linear filter.
    const own = iosGl && gameW ? Math.max(1, gameW / canvasW, gameH / canvasH) : 1;
    const dpr = outVideo.hidpi ? (glMobile && params.get('hidpi') !== '1' ? Math.min(curDpr, own) : curDpr) : 1;
    const limit = device.limits.maxTextureDimension2D;
    const k = gameW ? Math.min(canvasW / gameW, canvasH / gameH) * dpr : dpr;
    const gw = gameW || canvasW, gh = gameH || canvasH;
    const w = Math.max(1, Math.min(limit, Math.round(gw * k))), h = Math.max(1, Math.min(limit, Math.round(gh * k)));
    if (canvas.width !== w) { canvas.width = w; resizeRedraw = true; }
    if (canvas.height !== h) { canvas.height = h; resizeRedraw = true; }
  };

  let image = null, enlarged = null, lastSrc = null, blitPipe, easuPipe, rcasPipe, outputSampler, outputSize;
  const outputSizeData = new Float32Array(4);
  let lastOutW = -1, lastOutH = -1;
  const writeOutputSize = () => {
    const w = canvas.width, h = canvas.height;
    if (w !== lastOutW || h !== lastOutH) {
      lastOutW = w; lastOutH = h;
      outputSizeData[0] = w; outputSizeData[1] = h;
      device.queue.writeBuffer(outputSize, 0, outputSizeData);
    }
  };
  const isWebKit = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
    || (/AppleWebKit\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|OPR\/|OPX\/|SamsungBrowser|Android|Firefox\//.test(ua));
  const needRepeatPresent = !navigator.gpu_js && isWebKit;
  // Fused single-pass output on phones/tablets (?classic or !POLISH without EASU): eliminates intermediate full-screen RT.
  const fusedOut = !!(outVideo && !polish && outVideo.up !== 'fsr');
  if (outVideo) {
    const lutFn = fusedOut ? `
      @group(0) @binding(3) var lut: texture_2d<f32>;
      fn applyLut(t: vec3f) -> vec3f {
        let c = clamp(vec3i(t * 255.0 + 0.5), vec3i(0), vec3i(255));
        var o = vec3f(textureLoad(lut, vec2i(c.x, 0), 0).r, textureLoad(lut, vec2i(c.y, 0), 0).g, textureLoad(lut, vec2i(c.z, 0), 0).b);
        ${gammaExpr}
        return o;
      }` : '';
    const common = `
      @group(0) @binding(0) var input: texture_2d<f32>;
      @group(0) @binding(1) var sam: sampler;
      @group(0) @binding(2) var<uniform> outputSize: vec4f;
      ${lutFn}
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
      }`;
    const makePipe = code => {
      const module = device.createShaderModule({ code: common + code });
      return device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: screenFormat }] }, primitive: { topology: 'triangle-list' } });
    };
    outputSampler = device.createSampler({ magFilter: outVideo.up === 'nearest' ? 'nearest' : 'linear',
      minFilter: outVideo.up === 'nearest' ? 'nearest' : 'linear' });
    outputSize = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    if (outVideo.up === 'fsr') {
      const sh = fsrShaders(Math.min(1, Math.max(0, Number.isFinite(outVideo.sharp) ? outVideo.sharp : 0.5)), false);
      easuPipe = makePipe(sh.easu); rcasPipe = makePipe(sh.rcas);
    } else if (outVideo.up === 'rcas' && !(glMobile && params.get('rcas') !== '1')) {
      const sh = fsrShaders(Math.min(1, Math.max(0, Number.isFinite(outVideo.sharp) ? outVideo.sharp : 0.35)), fusedOut);
      rcasPipe = makePipe(sh.rcas);
    } else blitPipe = makePipe(`@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
      let rgb = textureSampleLevel(input, sam, p.xy / outputSize.xy, 0.0).rgb;
      return vec4f(${fusedOut ? 'applyLut(rgb)' : 'rgb'}, 1.0);
    }`);
    if (!inWorker && typeof window !== 'undefined') {
      updateCanvasRect();
      let viewportTimer = 0;
      const applyViewportChange = () => {
        if (lost) return;
        updateCanvasRect();
        resizeScreen();
        screenDirty = true;
      };
      const onViewportChange = () => {
        applyViewportChange();
        clearTimeout(viewportTimer);
        viewportTimer = setTimeout(applyViewportChange, 120);
      };
      if (hasResizeObserver) {
        new ResizeObserver(entries => {
          const cr = entries[0]?.contentRect;
          if (cr) { canvasW = cr.width; canvasH = cr.height; curDpr = (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1; resizeScreen(); }
        }).observe(canvas);
      } else {
        window.addEventListener('resize', onViewportChange);
      }
      window.addEventListener('orientationchange', onViewportChange);
      window.visualViewport?.addEventListener('resize', onViewportChange);
    }
    resizeScreen();
  }
  const outputTex = (old, w, h) => {
    if (old && old.w === w && old.h === h) return old;
    if (old) { if (lastSrc === old) lastSrc = null; old.tex.destroy(); }
    const tex = newTex({ size: [w, h], format: screenFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    return { w, h, tex, view: tex.createView(), binds: new Map() };
  };
  function outputPass(e, pipe, src, view, withLut, hud) {
    let bind = src.binds.get(pipe);
    if (!bind) {
      const entries = [{ binding: 0, resource: src.view }, { binding: 1, resource: outputSampler },
        { binding: 2, resource: { buffer: outputSize } }];
      if (withLut) entries.push({ binding: 3, resource: lutView });
      src.binds.set(pipe, bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }));
    }
    const p = e.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
    p.setPipeline(pipe); p.setBindGroup(0, bind); p.draw(3);
    if (hud) drawHud(p, hud);
    p.end();
  }
  const queueTex = (w, h) => {
    for (let k = paceState.freeQ.length - 1; k >= 0; k--)
      if (paceState.freeQ[k].w !== w || paceState.freeQ[k].h !== h) paceState.freeQ.splice(k, 1)[0].tex.destroy();
    if (paceState.freeQ.length) return paceState.freeQ.pop();
    return queueRec(newTex({ size: [w, h], format: COLOR, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
      (onePass ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC : 0) }), w, h);
  };
  const queueRec = (tex, w, h, view = tex.createView()) => {
    return { w, h, tex, view, binds: new Map(),
      bind: device.createBindGroup({ layout: screenPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: view }, { binding: 1, resource: lutView }, { binding: 2, resource: screenNear }] }) };
  };

  function screenPass(e, q, view, hud) {
    const p = e.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
    p.setPipeline(screenPipe); p.setBindGroup(0, q.bind); p.draw(3);
    if (hud) drawHud(p, hud);
    p.end();
  }
  // Holds the shown frame for a repeat or resize redraw; the one held before it goes back to the pool.
  function holdLast(q) {
    if (paceState.lastQ) paceState.freeQ.push(paceState.lastQ);
    paceState.lastQ = q;
  }
  const pk = { present: 0, draws: 0, passes: 0, clears: 0, kb: 0, texKb: 0, pipes: 0, shaders: 0, targets: 0, reads: 0, texMs: 0, pipeMs: 0 };
  function showQueued(t) {
    if (lost) return;
    requestAnimationFrame(showQueued);
    paceOnRaf(t);
    drawQueued(t);
  }
  let rafAt = 0;
  function drawQueued(t) {
    rafAt = t;
    if (outVideo && (!hasResizeObserver || screenDirty)) {
      if (screenDirty) updateCanvasRect();
      screenDirty = false;
      resizeScreen();
    }
    if (capture && mid?.why) mid.why.raf++;
    if (mid?.live && !paceState.shownQ.length) { midPicture(t); return; }
    const q = pacePopReady(t);
    if (!q) {
      if (paceHdr) Atomics.add(paceHdr, 2, 1);
      if ((needRepeatPresent || resizeRedraw) && (fusedOut ? paceState.lastQ : lastSrc || paceState.lastQ)) {
        resizeRedraw = false;
        try {
          const e = device.createCommandEncoder();
          writeOutputSize();
          if (!fusedOut && paceState.lastQ) {   // onePass drew this frame straight to the canvas: make its intermediate now
            image = outputTex(image, paceState.lastQ.w, paceState.lastQ.h);
            screenPass(e, paceState.lastQ, image.view);
            lastSrc = image; holdLast(null);
          }
          outputPass(e, rcasPipe || blitPipe, fusedOut ? paceState.lastQ : lastSrc, ctx.getCurrentTexture().createView(), fusedOut, paceState.lastQ?.hud);
          device.queue.submit([e.finish()]);
        } catch (err) {
          lastSrc = null;
          if (!lost) report('webgpu: present repeat failed: ' + (err?.message || err));
        }
      } else {
        resizeRedraw = false;
      }
      return;
    }
    resizeRedraw = false;
    presentQ(q, true);
  }
  // Puts q on the canvas. own: q came from the queue and goes back to it; else it is the render target itself (?mid=1).
  function presentQ(q, own) {
    let recycled = !own;
    try {
      const e = own ? device.createCommandEncoder() : ensureEncoder(), send = () => { if (own) device.queue.submit([e.finish()]); else flushEnc(); };   // ?mid=1: scene and screen in one submit
      const view = ctx.getCurrentTexture().createView();
      const hud = q.hud || null;
      if (fusedOut) {
        // Single fused pass: guest texture -> LUT + gamma + RCAS/blit + native-DPR HUD -> swapchain!
        writeOutputSize();
        outputPass(e, rcasPipe || blitPipe, q, view, true, hud);
        send();
        if (needRepeatPresent && own) {
          holdLast(q);
          shown();
          recycled = true;
        }
      } else if (onePass && blitPipe && canvas.width === q.w && canvas.height === q.h) {
        // 1:1 blit: every sample lands on a texel center, so the intermediate would be copied unchanged.
        screenPass(e, q, view, hud);
        send();
        lastSrc = null;
        if (image) { image.tex.destroy(); image = null; }
        holdLast(q);
        shown();
        recycled = true;
      } else {
        if (paceState.lastQ) holdLast(null);
        if (outVideo) image = outputTex(image, q.w, q.h);
        screenPass(e, q, outVideo ? image.view : view, outVideo ? null : hud);
        let src = null;
        if (outVideo) {
          writeOutputSize();
          src = image;
          if (easuPipe && (canvas.width > q.w || canvas.height > q.h)) {
            enlarged = outputTex(enlarged, canvas.width, canvas.height);
            outputPass(e, easuPipe, image, enlarged.view, false); src = enlarged;
          } else if (enlarged) { if (lastSrc === enlarged) lastSrc = null; enlarged.tex.destroy(); enlarged = null; }
          outputPass(e, rcasPipe || blitPipe, src, view, false, hud);
        }
        send();
        if (outVideo) lastSrc = src;
      }
      if (capture) {
        const sf = { t: performance.now() + (env.timeOriginDelta || 0), ...q.frame };
        if (env.onScreenFrame) env.onScreenFrame(sf);
        else if (typeof window !== 'undefined') window.RN_SCREEN_FRAME = sf;
      }
      paceMarkShown();
      if (plain && q.mark) {
        plain.trace.push([+(performance.now() + (env.timeOriginDelta || 0)).toFixed(2), q.mark[0], 1, +q.mark[1].toFixed(5), tot ? tot[0] : 0, +rafAt.toFixed(2), +q.mark[2].toFixed(4)]);
        if (plain.trace.length >= 60) { report(`mid: ${JSON.stringify({ plain: 1, pt: plain.trace })}`); plain.trace = []; }
      }
    } finally {
      if (!recycled) paceRecycle(q);
    }
  }
  // ?mid=1 (docs/debug.md): the game steps MID_MS apart and every refresh gets a picture between its two newest packets (web/midframe.js).
  // A packet's draws run here, once per picture, from the packet itself: its slot and the one before stay as they are until the game
  // starts the packet after the next, and it starts one only when shown() lets it (gpu_wait, host/gpu.c). That is held back to
  // MID_MARGIN before the packet is needed, so the keys it reads are the newest.
  const MID_MARGIN = +(params.get('midmargin') ?? 5), MID_LOG = params.has('midlog');
  const MID_PACE = params.get('midpace') !== '0', MID_MAX = 200, MID_WIDE = +(params.get('midwide') || 40) * Math.PI / 180;   // a step's motion is spread over the time steps really take, up to this many ms (?midpace=0: always MID_MS)
  mid = midMode ? { m: new MidFrame(), live: false, open: null, owed: 0, timer: 0, due: 0, at: 0, end: 0, cost: 12, pace: 12, asked: 0, s: 1, last: -1, first: true, seq: 0, uni: new Float32Array(0), vtx: new Float32Array(0), vp: new Float64Array(0),
    b: {}, gs: (env.gsAddr || M._rn_gamestate_addr?.() || 0) >>> 2, cam: (env.camAddr || M._rn_coop_cam?.() || 0) >>> 2, ring: (env.ringAddr || M._rn_input_ring?.() || 0) >>> 2, look: new MidLook(), sum: { n: 0, ms: 0, draws: 0, paired: 0, d3: 0, flat: 0 } } : null;
  // The game culls for every camera a picture may have (host/band.c): degrees each way, sideways and up or down.
  if (mid) {
    const b = (env.bandAddr || M._rn_mid_band?.() || 0) >>> 2, d = (params.get('midband') || '20,12').split(',').map(x => +x * Math.PI / 180 || 0);
    if (b) { const q = new Float32Array(M.HEAPU32.buffer, 4 * b, 3); mid.look.band = d; if (d[0] > 0) { q[0] = d[0] + MidFrame.SLACK; q[1] = d[1] + MidFrame.SLACK; mid.look.reach = q[2]; mid.wide = [d[0], d[0], d[0], d[0]]; } mid.band = b; }
  }
  const midCap = params.has('midcap') ? +params.get('midcap') && 1000 / +params.get('midcap') : nonDesktop ? 1000 / 60 : frameMs;
  const tot = env.look || globalThis.MP_LOOK || null;
  // ?midlog=1: the same trace for the game's own pictures (when each picture went up, how far its camera has turned), to compare delays.
  const plain = MID_LOG ? { m: new MidFrame(), psi: 0, trace: [] } : null;
  function plainStep(h, s) {
    plain.m.heap = h; if (keep.pkt !== plain.at) plain.m.reset(); plain.at = keep.pkt + 1 | 0;
    if (plain.m.next(h, cachedF32, { cmd: h[s], ncmd: h[s + 1], vtx: h[s + 2], idx: h[s + 4], uni: h[s + 6] })) {
      const c = ((env.camAddr || M._rn_coop_cam?.() || 0) >>> 2) + 2;
      plain.psi += MidFrame.turned(plain.m.R, [cachedF32[c + 4], cachedF32[c + 5], cachedF32[c + 6]])[0];
    }
    return [keep.pkt, plain.psi, Math.hypot(...plain.m.T)];
  }
  function midCredit() { if (mid.owed > 0) { mid.owed--; shown(); } }
  function midAsk() { mid.timer = 0; if (!mid.live) return; mid.came = 0; if (mid.owed > 1) { mid.asked = performance.now(); midCredit(); } }   // lets the game compute its next step
  function midLeave() {                        // back to pictures of the game's own: no credit stays held
    if (!mid) return;
    clearTimeout(mid.timer); mid.timer = 0;
    while (mid.owed) midCredit();
    mid.live = mid.ahead = false; mid.asked = 0; mid.seq = 0; mid.m.reset(); mid.look.reset();
    const f = mid.open; mid.open = null; f?.();
  }
  midClear = midLeave;
  const midReady = () => !mid?.live || mid.s >= 1 ? null : new Promise(ok => { mid.open = ok; });
  // Whether packet `slot` can be shown this way: one whole frame of play in one packet, whose resources do not change after a draw used them.
  function midFits(h, start, end) {
    if (mid.look.reach) {
      // The hand turns as fast when a step is long: the band grows with the step, up to MID_WIDE (the outer eyes of host/band.c then still overlap the middle
      // one). The game reads it when it draws, up to two packets ahead of this one: the pictures use the narrowest of the last three.
      const w = mid.wide, y = MID_PACE && mid.early ? Math.max(w[3], Math.min(MID_WIDE, w[3] * mid.pace * .03)) : w[3];     // 20 degrees are for a step of 33 ms
      w[0] = w[1]; w[1] = w[2]; w[2] = y; mid.look.band[0] = Math.min(w[0], w[1], w[2]);
      cachedF32[mid.band] = !midOn || MID_LOG && tot?.[2] & 1 ? 0 : y + MidFrame.SLACK;   // the plain half of a test: the plain list too
    }
    const g = mid.gs; if (!g || !midOn || MID_LOG && tot?.[2] & 1 || h[g + 3] !== 3 || (h[g + 4] & 3) !== 3 || (h[g + 4] >> 8 & 15) !== 1) return false;
    let shows = 0, changes = false; const used = mid.used ||= new Set(); used.clear();
    for (let i = start; i < end; i += 1 + (h[i] >>> 8)) { const op = h[i] & 255; if (op === GPU_PRESENT) shows++; else if (op === GPU_READ) return false; else if (op !== GPU_DRAW && op !== GPU_CLEAR) changes = true; else if (shows) return false; }
    if (shows !== 1) return false;
    if (!changes) return true;
    for (let i = start; i < end;) {
      const op = h[i] & 255, a = i + 1; i = a + (h[i] >>> 8);
      if (op === GPU_DRAW) { for (let k = 0; k < GPU_STAGES; k++) used.add(h[a + D_TEX + D_TEXN * k]); used.add(-1 - h[a + D_VB_ID]).add(-1 - h[a + D_IB_ID]).add(h[a + D_RT]); }
      else if ((op === GPU_TEXDATA || op === GPU_TEXTURE || op === GPU_TARGET || op === GPU_FREE || op === GPU_JTEX) && used.has(h[a])) return false;
      else if ((op === GPU_BUFDATA || op === GPU_BUF || op === GPU_FREE_BUF) && used.has(-1 - h[a])) return false;
    }
    return true;
  }
  function midStart(slot, start, end) {
    const h = M.HEAPU32, f = cachedF32, s = box + B_SLOT + slot * B_SLOTN, now = performance.now(), k = mid.m;
    const p = { cmd: h[s], ncmd: h[s + 1], vtx: h[s + 2], nvtx: h[s + 3], idx: h[s + 4], nidx: h[s + 5], uni: h[s + 6], nuni: h[s + 7] };
    if (keep.pkt !== mid.seq) k.reset();       // not the packet right after the last one
    mid.seq = keep.pkt + 1 | 0;
    mid.gpu = !navigator.gpu_js && params.get('midgpu') !== '0';
    const own = mid.gpu ? null : midOwn(p, start, end), H = own ? own.u : h, F = own ? own.f : f;
    k.heap = H;
    const ok = k.next(H, F, p, (h[mid.gs + 351] & 7) === 1);
    mid.look.step(ok ? k : null, h, f, mid, tot);
    mid.p = p; mid.start = start; mid.stop = end; mid.first = true; mid.s = 0; mid.live = true; mid.owed++;
    if (mid.asked) {
      const c = (mid.came || now) - (mid.ahead ? mid.was : mid.asked); mid.pace += (c - mid.pace) * (c > mid.pace ? .3 : .06);   // how long steps really take: the pictures' clock below
    }
    if (mid.asked) {    // kept above most steps, but one slow step does not make the keys old for a second
      // Ahead (below) the game began when its last step was done, and a packet that had to wait for the pictures says there is time to spare.
      const c = mid.ahead ? Math.min((mid.came || now) - mid.was, MID_MS - (now - (mid.came || now))) : (mid.came || now) - mid.asked; mid.step = +c.toFixed(1); mid.cost += (c - mid.cost) * (c > mid.cost ? .3 : .06); mid.asked = 0;
    }
    clearTimeout(mid.timer); mid.timer = 0;
    // A slow phone, whose step is longer than its share: it does not wait for the next refresh to begin, and the game may be a step ahead, as without the fast mode.
    mid.was = mid.came || now; mid.early = mid.cost + MID_MARGIN > MID_MS; mid.ahead = mid.early && nonDesktop;
    if (mid.early) { midAsk(); if (mid.ahead) { mid.asked = now; while (mid.owed) midCredit(); } }
    mid.b.nv = p.nvtx; mid.b.nu = p.nuni;
    if (k.B.n * 4 > mid.vp.length) mid.vp = new Float64Array(8 * k.B.n);
    const st = k.stats, z = mid.sum; z.packets = (z.packets || 0) + 1; z.draws += st.draws; z.d3 += st.draws - st.hud; z.paired += ok ? st.paired : 0; if (!ok) z.flat++;
    // The pictures read a copy of the commands: packets without a Present (a level loads) do not wait for shown(), so two of them in a row and
    // the game writes into this slot while its picture is still up (2026-12-25: a stop at the end of part3_level1).
    if (mid.gpu) {
      midUpload(h, f, p); const n = end - start, c = mid.cmd ||= { u: new Uint32Array(0) };
      if (c.u.length < n) { c.u = new Uint32Array(2 * n); c.f = new Float32Array(c.u.buffer); }
      c.u.set(h.subarray(start, end)); mid.from = start; mid.start = 0; mid.stop = n; return;
    }
    // Indices do not change between the pictures of a packet: one upload.
    mid.start = p.cmd >>> 2; mid.stop = mid.start + p.ncmd;
    const b = mid.b, need = (p.nidx + 3 & ~3) + 4;
    if (!b.i || b.i.size < need) { b.i?.destroy(); b.i = device.createBuffer({ size: Math.max(need * 2, 1 << 16), usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST }); }
    if (p.nidx) device.queue.writeBuffer(b.i, 0, own.b, p.idx, p.nidx + 3 & ~3);
  }
  // The same for pictures made on the CPU, which read all of a packet and of the one before each time: both live in a buffer of our own, half each. Moves p there.
  function midOwn(p, start, end) {
    const w = n => n + 3 >>> 2, cmd = end - start, need = cmd + w(p.nvtx) + w(p.nidx) + w(p.nuni) + 4, h = M.HEAPU32; let o = mid.own;
    if (!o || o.half < need) {                 // the packet before stays behind: one picture without a partner
      const u = new Uint32Array(4 * Math.max(need, 1 << 18)); mid.m.reset(); o = mid.own = { u, f: new Float32Array(u.buffer), b: new Uint8Array(u.buffer), half: u.length / 2, at: 0 };
    }
    let at = (o.at ^= 1) * o.half; const put = (from, n) => { const to = 4 * at; o.u.set(h.subarray(from >>> 2, (from >>> 2) + n), at); at += n; return to; };
    p.cmd = put(4 * start, cmd); p.ncmd = cmd; p.vtx = put(p.vtx, w(p.nvtx)); p.idx = put(p.idx, w(p.nidx)); p.uni = put(p.uni, w(p.nuni));
    return o;
  }
  // One upload and one recording of the packet's draws; a picture then only sends the camera (MidFrame.WGSL).
  function midUpload(h, f, p) {
    const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST, g = mid.g ||= { kept: new Map(), tick: 0, gen: -1, ar: [{}, {}], at: 0, out: {}, cam: device.createBuffer({ size: 4 * MidFrame.CAM, usage: GPUBufferUsage.UNIFORM | D }), data: new Float32Array(MidFrame.CAM) };
    if (!g.uni) {
      const module = device.createShaderModule({ code: MidFrame.WGSL });
      g.uni = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'uni' } });
      g.vtx = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'vtx' } });
    }
    const fit = (o, k, need, usage) => { if (o[k] && o[k].size >= need) return; o[k]?.destroy(); o[k] = device.createBuffer({ size: Math.max(2 * need, 1 << 16) + 255 & ~255, usage }); g.binds = [null, null]; g.kept.clear(); };
    const c = g.ar[g.at ^= 1], z = g.ar[g.at ^ 1], P = mid.m.plan(h, f), u8 = M.HEAPU8, nv = p.nvtx + 3 & ~3, ni = p.nidx + 3 & ~3;
    fit(c, 'v', nv + 16, S | D | GPUBufferUsage.COPY_SRC); fit(c, 'u', p.nuni + GPU_USTEP, S | D); fit(g, 'i', ni + 16, GPUBufferUsage.INDEX | D);
    fit(z, 'v', 16, S | D | GPUBufferUsage.COPY_SRC); fit(z, 'u', GPU_USTEP, S | D);   // the first packet has none before it
    const wo = g.out.u; fit(g.out, 'u', (P.nslot + 1) * GPU_USTEP, GPUBufferUsage.UNIFORM | S | GPUBufferUsage.COPY_SRC); fit(g.out, 'v', nv + 16, GPUBufferUsage.VERTEX | S | D | GPUBufferUsage.COPY_SRC);
    if (g.out.u !== wo) g.out.bind = device.createBindGroup({ layout: drawBgl, entries: [{ binding: 0, resource: { buffer: g.out.u, size: GPU_USTEP } }] });
    fit(g, 'rec', 4 * MidFrame.REC * (P.nrec + 1), S | D); fit(g, 'job', 4 * MidFrame.JOB * (P.njob + 1), S | D);
    if (nv) device.queue.writeBuffer(c.v, 0, u8, p.vtx, nv);
    if (ni) device.queue.writeBuffer(g.i, 0, u8, p.idx, ni);
    if (p.nuni) device.queue.writeBuffer(c.u, 0, u8, p.uni, p.nuni);
    if (P.nrec) device.queue.writeBuffer(g.rec, 0, P.rec, 0, MidFrame.REC * P.nrec);
    if (P.njob) device.queue.writeBuffer(g.job, 0, P.job, 0, MidFrame.JOB * P.njob);
    g.cur = c; g.nv = nv; g.P = P; g.ops = null; g.tick++;
    if (!g.binds[g.at]) {
      const set = (q, ...v) => device.createBindGroup({ layout: q.getBindGroupLayout(0), entries: v.map((buffer, binding) => ({ binding, resource: { buffer } })) });
      g.binds[g.at] = [set(g.uni, g.cam, z.u, c.u, g.out.u, g.rec), set(g.vtx, g.cam, z.v, c.v, g.out.v, g.job)];
    }
  }
  // The packet as a list: clears, the present, and runs of draws that share targets and viewport. A run is cut into bundles where the draws
  // themselves say so (a hash), so a mesh that comes into view changes one bundle; the others were recorded for an earlier packet.
  function midRecord(h) {
    const g = mid.g, P = g.P, ops = [], list = []; let seg = null, j = -1, all = true, x = 0, y = 0; const kept = g.kept;
    if (g.gen !== bindGen) { kept.clear(); g.gen = bindGen; }          // a texture or a buffer went away: bundles may hold it
    // Detect trailing 2D HUD suffix (XYZRHW or e2mfc P_Sprite/P_Text screen-glass draws) before GPU_PRESENT.
    let presentOff = -1, presentRtId = 0, hudStart = -1, hudCount = 0;
    if (hudSplitOn) {
      for (let i = mid.start; i < mid.stop;) {
        const op = h[i] & 255, a = i + 1, next = a + (h[i] >>> 8);
        if (op === GPU_PRESENT) { presentOff = i; presentRtId = h[a]; break; }
        i = next;
      }
      if (presentOff >= 0) {
        const pf = cachedF32, uniBase = mid.p.uni;
        for (let i = mid.start; i < presentOff;) {
          const op = h[i] & 255, a = i + 1, next = a + (h[i] >>> 8);
          if (op === GPU_DRAW && isHudDraw(h, pf, uniBase, a, presentRtId)) {
            if (hudStart < 0) hudStart = i;
            hudCount++;
          } else if (op === GPU_CLEAR && hudCount > 0 && h[a] === presentRtId && (h[a + 2] & 3) === 1) {
            // Trailing color-only clear (e.g., letterbox bar) stays in the suffix.
          } else { hudStart = -1; hudCount = 0; }
          i = next;
        }
      }
    }
    const hudList = [];
    const cut = () => {
      if (!list.length) return;
      const key = (x >>> 0) * 1048576 + (y >>> 12); let e = kept.get(key);
      if (!e) {
        const pass = device.createRenderBundleEncoder({ colorFormats: [COLOR], depthStencilFormat: seg.ds ? DEPTH : undefined, sampleCount: AA }); resetPassBindings(); let n = 0;
        for (let k = 0; k < list.length; k += 4) {
          const a = list[k]; if (list[k + 1] !== passState.curPipe) { pass.setPipeline(list[k + 1]); passState.curPipe = list[k + 1]; }
          if (emit(pass, h, a, list[k + 2], g.out.bind, list[k + 3] * GPU_USTEP, g.out.v, g.i)) n++;
        }
        resetPassBindings(); kept.set(key, e = { run: pass.finish(), n, tick: 0 }); mid.sum.made = (mid.sum.made || 0) + 1;
      }
      e.tick = g.tick; seg.run.push(e.run); seg.n += e.n; list.length = 0; x = y = 0; mid.sum.runs = (mid.sum.runs || 0) + 1;
    };
    ibuf = g.i;
    for (let i = mid.start; i < mid.stop;) {
      const cmdOff = i, op = h[i] & 255, a = i + 1; i = a + (h[i] >>> 8);
      if (hudCount > 0 && cmdOff >= hudStart && cmdOff < presentOff) {
        if (op === GPU_DRAW) {
          j++;
          const q = pipeline(h, a, 2);
          if (!q) { all = false; continue; }
          hudList.push(GPU_DRAW, a, P.slot[j]);
        } else if (op === GPU_CLEAR) {
          hudList.push(GPU_CLEAR, a, 0);
        }
        continue;
      }
      if (op !== GPU_DRAW) { if (op === GPU_CLEAR || op === GPU_PRESENT) { cut(); seg = null; ops.push({ op, a }); } continue; }
      j++;
      const rt = res.get(h[a + D_RT]), ds = h[a + D_DS] ? res.get(h[a + D_DS]) : null, q = pipeline(h, a, ds ? 1 : 0);
      if (!q) { all = false; continue; }
      const v = a + D_VP, own = P.own[j];
      if (!seg || seg.rt !== rt || seg.ds !== ds || seg.own !== own || h[seg.vp + 4] !== h[v + 4] || h[seg.vp + 5] !== h[v + 5] || own && (h[seg.vp] !== h[v] || h[seg.vp + 1] !== h[v + 1] || h[seg.vp + 2] !== h[v + 2] || h[seg.vp + 3] !== h[v + 3])) {
        cut(); ops.push(seg = { op, rt, ds, own, vp: v, n: 0, tex: null, run: [] });
      }
      const ps = shaders.get(h[a + D_PS]), mask = ps ? ps.texMask : 0;
      for (let k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) { const t = res.get(h[a + D_TEX + D_TEXN * k + T_ID]); if (t && 'depth' in t) (seg.tex ||= new Set()).add(t); }
      // Everything the recording depends on: the draw's words but its uniform offset and viewport, and its slot.
      let p = 0x811c9dc5 ^ P.slot[j], z = 0x9e3779b1 ^ P.slot[j]; for (let k = 0; k <= D_BASEVTX; k++) { if (k === D_UOFF || k === D_VP) { if (k === D_VP) k += 5; continue; } const w = h[a + k]; p = Math.imul(p ^ w, 0x01000193); p ^= p >>> 15; z = Math.imul(z ^ w, 0x85ebca6b); z ^= z >>> 13; }
      x = Math.imul(x ^ p, 0x01000193) + 1 | 0; x ^= x >>> 15; y = Math.imul(y ^ z, 0x85ebca6b) + 1 | 0; y ^= y >>> 13; list.push(a, q, mask, P.slot[j]);
      if ((p & 15) === 0 && list.length >= 16) cut();
    }
    cut();
    if (kept.size > 256) for (const [k, e] of kept) if (g.tick - e.tick > 30) kept.delete(k);
    if (hudCount > 0 && bench) g.hudCount = hudCount; else g.hudCount = 0;
    g.hudList = hudList.length ? hudList : null;
    let mainRt = null, mainDs = null, single = true;
    for (const o of ops) {
      if (o.op === GPU_DRAW) {
        if (!mainRt) { mainRt = o.rt; mainDs = o.ds; }
        else if (o.rt !== mainRt || o.ds !== mainDs) { single = false; break; }
      }
    }
    g.singlePass = single && !!mainRt;
    if (all) g.ops = ops;                       // a pipeline is still being built: record again for the next picture
    return ops;
  }
  function midRender(h, f, s, look) {
    const g = mid.g, P = g.P, ops = g.ops || midRecord(h), b = g.binds[g.at], B = mid.m.B;
    mid.m.frame(s, look, g.data); device.queue.writeBuffer(g.cam, 0, g.data);
    if (g.nv && g.copied !== g.tick) { g.copied = g.tick; ensureEncoder().copyBufferToBuffer(g.cur.v, 0, g.out.v, 0, g.nv); }   // vertices that do not move
    if (P.nrec) {
      const c = ensureEncoder().beginComputePass();
      c.setPipeline(g.uni); c.setBindGroup(0, b[0]); c.dispatchWorkgroups(P.nrec, MidFrame.BLOCK / 64);
      if (P.njob) { c.setPipeline(g.vtx); c.setBindGroup(0, b[1]); c.dispatchWorkgroups(P.njob); }
      c.end();
    }
    passSingleDiscard = !!g.singlePass;
    try {
      for (const o of ops) {
        if (o.op === GPU_CLEAR) { clear(h, f, o.a); continue; }
        if (o.op === GPU_PRESENT) { if (bench && g.hudCount) bench.hudDraws += g.hudCount; midShow(h, f, o.a, g.hudList ? { mid: true, h, f, list: g.hudList, ubind: g.out.bind, vbuf: g.out.v, ibuf: g.i, gw: h[o.a + 1] || B.w, gh: h[o.a + 2] || B.h } : null); continue; }
        if (o.tex) for (const t of o.tex) { if (t.clear) settle(t); if (t.stale) unstale(t); }
        if (passState.stage !== PASS_STAGE.IN_PASS || o.rt !== passState.rt || o.ds !== passState.ds) openPass(o.rt, o.ds);
        const pass = passState.pass;
        if (!o.own) pass.setViewport(0, 0, B.w, B.h, f[o.vp + 4], f[o.vp + 5]); else pass.setViewport(h[o.vp], h[o.vp + 1], h[o.vp + 2], h[o.vp + 3], f[o.vp + 4], f[o.vp + 5]);
        pass.executeBundles(o.run); resetPassBindings();
        passState.draws += o.n; pk.draws += o.n; if (capture) captureDraws += o.n;
      }
    } finally { passSingleDiscard = false; passDiscardDepth = false; }
  }
  function midShow(h, f, a, hud) {
    const rt = res.get(h[a]); if (rt.clear) settle(rt); endPass();
    if (!rt.midQ || rt.midQ.tex !== rt.tex) rt.midQ = queueRec(rt.tex, rt.w, rt.h, rt.view);
    rt.midQ.hud = hud || null;
    presentSize(h[a + 1], h[a + 2]);
    rt.midQ.frame = captureFrame(); if (capture) { rt.midQ.frame.why = mid.why; mid.why = { raf: 0, busy: 0, late: 0, cost: +mid.cost.toFixed(1), run: 0 }; }
    presentQ(rt.midQ, false);
  }
  // ?midlog=1: what the shaders wrote against build() on the CPU, for the picture just drawn. Largest difference of a matrix, a viewport's
  // half pixel, another float row, a vertex; and how many blocks and draws were looked at.
  async function midCheck(h, f, s, look) {
    const g = mid.g, P = g.P, k = mid.m, p = mid.p, u8 = M.HEAPU8, W4 = 4 * MidFrame.BLOCK, HP = 4 * MidFrame.HP, nu = 4 * W4 * P.nslot, nv = p.nvtx + 3 & ~3;
    const U = new Float32Array(u8.slice(p.uni, p.uni + p.nuni).buffer), V = new Float32Array(u8.slice(p.vtx, p.vtx + nv).buffer), vp = new Float64Array(4 * k.B.n); k.build(f, s, look, U, V, vp);
    const draws = k.B.a.map((a, j) => ({ slot: P.slot[j], o: h[a + D_UOFF] >>> 2, v: P.vmove[j] ? [h[a + D_VOFF] >>> 2, h[a + D_NVERT] * h[a + D_STRIDE] >>> 2, h[a + D_STRIDE] >>> 2] : null }));
    const back = device.createBuffer({ size: nu + nv + 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), e = device.createCommandEncoder();
    if (nu) e.copyBufferToBuffer(g.out.u, 0, back, 0, nu); if (nv) e.copyBufferToBuffer(g.out.v, 0, back, nu, nv);
    device.queue.submit([e.finish()]); await back.mapAsync(GPUMapMode.READ);
    const G = new Float32Array(back.getMappedRange()), r = { s: +s.toFixed(3), blocks: P.nrec, jobs: P.njob, runs: g.ops?.length, draws: draws.length, streamed: 0, matrix: 0, half: 0, rest: 0, vertex: 0 }, W = nu >> 2;
    for (const d of draws) {
      if (d.slot >= 0) for (let q = 0; q < W4; q++) { if (q === 336 && U[d.o + 72] !== 765) q = 976; const a = G[W4 * d.slot + q], b = U[d.o + q], w = q < 16 ? 'matrix' : q === HP || q === HP + 1 ? 'half' : 'rest', x = Math.abs(a - b) / Math.max(1, Math.abs(b)); if (x > r[w] || x !== x) r[w] = x; }
      if (d.v) { r.streamed++; for (let q = 0; q < d.v[1]; q++) { const x = Math.abs(G[W + d.v[0] + q] - V[d.v[0] + q]); if (x > r.vertex) r.vertex = x; } }
    }
    back.destroy(); report(`midcheck: ${JSON.stringify(r)}`);
  }
  // Says once that the game wrote into the slot of a picture that is still up.
  function midOver(h) { if (mid.over) return; const c = mid.cmd.u; for (let k = 0; k < mid.stop; k += 1 + (c[k] >>> 8)) if (h[mid.from + k] !== c[k]) { mid.over = true; report('gpu.js: the slot of a picture still shown was written again (harmless: it has its own copy)'); return; } }
  function midPicture(t) {
    const why = capture && mid.why;            // ?capture=1: what the refreshes without a new picture waited for (tools/mid/eye.mjs)
    if (mid.busy) { if (why) why.busy++; return; }   // the next packet is changing resources (run)
    const raf = paceState.rafEma;
    if (mid.first) {
      mid.first = false;
      // A machine whose steps take longer than MID_MS: the pictures would play a step's motion in MID_MS and then stand still until the next one came.
      mid.dur = Math.max(MID_MS, raf, MID_PACE && mid.early ? Math.min(MID_MAX, mid.pace + MID_MARGIN) : 0);
      const dur = mid.dur;
      // Pictures go on from where the last packet's ended when this one came in time, else from now.
      // A tenth of the way to the screen's own beat each time: on a screen that fits (60, 120 Hz) the parts settle at equal steps.
      // The last picture went past its packet: this one's go on from as far past, so the first is already near its end and the next step is asked for at once.
      const beat = t - raf - mid.end, over = mid.last > 1 ? (mid.last - 1) * dur : 0; mid.at = over ? t - raf - over : Math.abs(beat) < raf * .75 ? mid.end + beat * .1 : t - raf;
      mid.end = mid.at + dur; mid.last = -1;
      const wait = mid.end + raf - MID_MARGIN - mid.cost - performance.now();   // the next packet's first picture is one refresh past this one's last
      if (!mid.early) if (wait > 1.5) mid.timer = setTimeout(midAsk, wait); else midAsk();
    }
    // The next step came before this one's motion is over: the rest of it plays at the usual speed, the game does not wait longer than it did.
    if (mid.dur > MID_MS && mid.came && mid.s < 1) { const at = (t - raf - mid.at) / mid.dur, d = Math.max(MID_MS, raf); if (at > 0 && at < 1) mid.at = t - raf - at * d; mid.dur = d; mid.end = mid.at + d; }
    const dur = mid.dur, far = (t - mid.at) / dur; let s = far; if (s > 1 - raf / dur * .4) s = 1; if (s < 0) s = 0;
    if (s >= 1 && mid.s >= 1) { mid.sum.held = (mid.sum.held || 0) + 1; if (why) why.late++;   // the next packet is late:
      if ((mid.gpu || MID_PACE) && mid.m.ok) s = Math.min(1.5, Math.max(1, far)); }   // what moves goes on moving, half a step at the most (1 in 700 pictures stood still, 2026-12-25)
    const last = () => { if (s >= 1 && mid.s < 1) { mid.s = 1; const go = mid.open; mid.open = null; go?.(); } };   // the next packet may come
    // The player's frame cap holds here too. A phone: 60 on a screen of 90 or 120 Hz (its 30 is the game's steps).
    const frameMs = midCap;
    if (frameMs && raf < frameMs * .88) {
      if (t < mid.due - raf * .5) { last(); if (paceHdr) Atomics.add(paceHdr, 2, 1); return; }
      mid.due = Math.max(mid.due + frameMs, t + frameMs * .5);
    }
    const look = mid.look.at(tot, t, s);
    if (s === mid.last && look.yaw === mid.yaw && look.pitch === mid.pitch && !needRepeatPresent && !resizeRedraw) { if (paceHdr) Atomics.add(paceHdr, 2, 1); return; }
    const t0 = performance.now();
    mid.last = s; mid.yaw = look.yaw; mid.pitch = look.pitch; resizeRedraw = false;
    syncMemory();
    const own = mid.gpu ? null : mid.own, h = own ? own.u : M.HEAPU32, f = own ? own.f : cachedF32, k = mid.m; k.heap = h;
    if (mid.gpu) { if (capture || MID_LOG) midOver(h); midRender(mid.cmd.u, mid.cmd.f, s, look); } else midBuild(h, f, s, look);
    const z = mid.sum; z.n++; z.ms += performance.now() - t0;
    if (MID_LOG && mid.gpu && tot?.[3] && s < 1) { tot[3] = 0; midCheck(h, f, s, look); }
    if (MID_LOG && !(tot?.[2] & 2)) midLog(t, s, look);
    last();
  }
  // The picture made on the CPU (WebGL 2 has no compute shaders): every block and vertex goes up again.
  function midBuild(h, f, s, look) {
    const p = mid.p, b = mid.b, k = mid.m, nu = p.nuni >> 2, nv = p.nvtx + 3 >> 2;
    if (mid.uni.length < nu) mid.uni = new Float32Array(nu * 2);
    if (mid.vtx.length < nv) mid.vtx = new Float32Array(nv * 2);
    mid.uni.set(f.subarray(p.uni >>> 2, (p.uni >>> 2) + nu)); mid.vtx.set(f.subarray(p.vtx >>> 2, (p.vtx >>> 2) + nv));
    k.build(f, s, look, mid.uni, mid.vtx, mid.vp);
    if (!b.v || b.v.size < 4 * nv) { b.v?.destroy(); b.v = device.createBuffer({ size: Math.max(8 * nv, 1 << 16), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }); }
    if (!b.u || b.u.size < 4 * nu + GPU_USTEP) {
      b.u?.destroy(); b.u = device.createBuffer({ size: Math.max(8 * nu, 1 << 18) + GPU_USTEP, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      b.bind = device.createBindGroup({ layout: drawBgl, entries: [{ binding: 0, resource: { buffer: b.u, size: GPU_USTEP } }] });
    }
    if (nv) device.queue.writeBuffer(b.v, 0, mid.vtx, 0, nv);
    if (nu) device.queue.writeBuffer(b.u, 0, mid.uni, 0, nu);
    vbuf = b.v; ibuf = b.i; ubuf = b.u; ubind = b.bind; midVp = mid.vp; midJ = 0;
    try {
      for (let i = mid.start; i < mid.stop;) {
        const op = h[i] & 255, a = i + 1; i = a + (h[i] >>> 8);
        if (op === GPU_DRAW) { draw(h, f, a); midJ++; }
        else if (op === GPU_CLEAR) clear(h, f, a);
        else if (op === GPU_PRESENT) midShow(h, f, a, null);
      }
    } finally { midVp = null; }
  }
  function midLog(t, s, look) {
    const z = mid.sum; (mid.trace ||= []).push([+(performance.now() + (env.timeOriginDelta || 0)).toFixed(2), mid.seq, +s.toFixed(3), +(mid.look.psi + MidFrame.turned([0, 0, 0, 0, 0, 0, mid.m.O[2], mid.m.O[5], mid.m.O[8]], look.u)[0] * -1).toFixed(5), tot ? tot[0] : 0, +t.toFixed(2), mid.m.ok ? +Math.hypot(...mid.m.T).toFixed(4) : 0, +mid.look.d[0].toFixed(5), mid.look.out[0], +mid.look.w[0].toFixed(2), mid.look.taken?.[0]]);
    if (mid.trace.length < 60) return;
    report(`mid: ${JSON.stringify({ ...z, slots: mid.g?.P?.nslot, ms: +(z.ms / z.n).toFixed(3), cost: +mid.cost.toFixed(1), look: mid.look.state(), pt: mid.trace })}`);
    mid.trace = []; mid.sum = { n: 0, ms: 0, draws: 0, paired: 0, d3: 0, flat: 0 };
  }
  const step = frameMs || 1000 / 60, late = 2.5 * step;   // frame period; rAF later than `late` counts as stalled
  const hiddenNow = () => typeof document !== 'undefined' ? document.hidden : isHidden;   // the page path never calls setHidden
  // Lite (game and GPU on one worker): a worker rAF only runs when the game yields, so a frame that misses one vsync
  // waits for the next and the game waits for it (weak CPU: 23.9 fps with rAF, 50.9 without, out/prof_1217/costat*.log).
  // Present from a timer on the frame clock instead; hidden pages fall through to paceDropHidden below.
  if (env.workerGl) {
    let due = performance.now();
    const tick = () => {
      if (lost) return;
      const now = performance.now();
      if (!hiddenNow()) { paceOnRaf(now); drawQueued(now); }
      due = now - due > step ? now + step : due + step;
      setTimeout(tick, due - performance.now());
    };
    tick();
  } else requestAnimationFrame(showQueued);
  // rAF can run late or stop while the page is visible: a starved main thread (weak CPU: pthread 10.9 fps with rAF only,
  // 25.9 presenting from a timer, out/net_1217/pt_*.log) or a worker rAF (Android WebView 149: none for 33 s,
  // out/webview_1217/report2.md). Visible + no rAF for 2.5 frames: draw from a timer at the frame rate until rAF returns.
  // A healthy rAF never trips it, so frames stay on vsync where vsync keeps up.
  let staleLoop = false, staleWait = false;
  const paceStale = () => {
    const now = performance.now();
    if (lost || hiddenNow() || now - paceState.lastRaf <= late) { staleLoop = false; staleWait = false; return; }
    if (staleWait) return;
    drawQueued(now);
    // Gate stale fallback on GPU completion (native WebGPU) so a Viz-throttled slow GPU never floods Dawn's command ring.
    if (!navigator.gpu_js && device.queue.onSubmittedWorkDone) {
      staleWait = true;
      let done = false;
      const next = () => { if (done) return; done = true; staleWait = false; setTimeout(paceStale, step); };
      device.queue.onSubmittedWorkDone().then(next, next);
      setTimeout(next, Math.max(250, step * 8));
    } else {
      setTimeout(paceStale, step);
    }
  };
  paceState.hiddenTimer = setInterval(() => {
    const now = performance.now();
    if (staleLoop || now - paceState.lastRaf <= late) return;
    if (hiddenNow()) { if (mid?.live) midLeave(); paceDropHidden(now); }
    else { staleLoop = true; paceStale(); }
  }, step);

  // ---- clears ---------------------------------------------------------------------------------------
  const clearMod = device.createShaderModule({ code: `
    struct U { color: vec4f, z: f32 };
    @group(0) @binding(0) var<uniform> u: U;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, u.z, 1.0);
    }
    @fragment fn fs() -> @location(0) vec4f { return u.color; }
    @fragment fn fs_none() {}` });
  const CLEAR_RING = 256;
  const clearRing = device.createBuffer({ size: 256 * CLEAR_RING, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const clearBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
    buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 } }] });
  const clearBind = device.createBindGroup({ layout: clearBgl, entries: [{ binding: 0, resource: { buffer: clearRing, size: 32 } }] });
  const clearLayout = device.createPipelineLayout({ bindGroupLayouts: [clearBgl] });
  const clearPipes = new Map();
  const clearOffArr = [0];
  function clearPipe(hasColor, hasDepth, flags, forHud = false) {
    const key = (hasColor ? 1 : 0) | (hasDepth ? 2 : 0) | (flags & 3) << 2 | (forHud ? 16 : 0);
    let p = clearPipes.get(key);
    if (!p) pk.pipes++, clearPipes.set(key, p = device.createRenderPipeline({ layout: clearLayout,
      vertex: { module: clearMod, entryPoint: 'vs' },
      fragment: { module: clearMod, entryPoint: hasColor ? 'fs' : 'fs_none',
        targets: hasColor ? [{ format: forHud ? screenFormat : COLOR, writeMask: flags & 1 ? GPUColorWrite.ALL : 0 }] : [] },
      primitive: { topology: 'triangle-list' }, multisample: { count: forHud ? 1 : AA },
      depthStencil: hasDepth ? { format: DEPTH, depthWriteEnabled: !!(flags & 2), depthCompare: 'always' } : undefined }));
    return p;
  }
  // Seed an MSAA color target from its resolved 1x texture when a rare partial-clear frame follows a discarded MSAA pass.
  const seedMsMod = AA > 1 ? device.createShaderModule({ code: `
    @group(0) @binding(0) var src: texture_2d<f32>;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
      return textureLoad(src, vec2i(p.xy), 0);
    }` }) : null;
  const seedMsPipes = new Map();
  function seedMsPipe(hasDepth) {
    const key = hasDepth ? 1 : 0;
    let p = seedMsPipes.get(key);
    if (!p) seedMsPipes.set(key, p = device.createRenderPipeline({ layout: 'auto',
      vertex: { module: seedMsMod, entryPoint: 'vs' },
      fragment: { module: seedMsMod, entryPoint: 'fs', targets: [{ format: COLOR }] },
      primitive: { topology: 'triangle-list' }, multisample: { count: AA },
      depthStencil: hasDepth ? { format: DEPTH, depthWriteEnabled: false, depthCompare: 'always' } : undefined }));
    return p;
  }
  const argb = v => ({ r: (v >>> 16 & 255) / 255, g: (v >>> 8 & 255) / 255, b: (v & 255) / 255, a: (v >>> 24) / 255 });

  // ---- draws: one uniform block per draw (dynamic offset), textures + samplers in group 1 ----------------
  const drawBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
    buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: GPU_USTEP } }] });
  const texBgls = new Map(), layouts = new Map();
  function texBgl(mask) {
    let l = texBgls.get(mask);
    if (!l) {
      const entries = [];
      for (let k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
        entries.push({ binding: 2 * k, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } });
        entries.push({ binding: 2 * k + 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } });
      }
      texBgls.set(mask, l = device.createBindGroupLayout({ entries }));
    }
    return l;
  }
  function drawLayout(mask) {
    let l = layouts.get(mask);
    if (!l) layouts.set(mask, l = device.createPipelineLayout({ bindGroupLayouts: [drawBgl, texBgl(mask)] }));
    return l;
  }
  const dummy = newTex({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: dummy }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1]);
  const dummyView = dummy.createView();
  const samplers = new Map();
  function sampler(key, w, t) {
    let s = samplers.get(key);
    if (s) return s;
    const filt = f => f >= 2 ? 'linear' : 'nearest', mip = w[t + T_MIP], min = w[t + T_MIN], mag = w[t + T_MAG];
    const d = { addressModeU: ADDRESS[w[t + T_AU]], addressModeV: ADDRESS[w[t + T_AV]], magFilter: filt(mag), minFilter: filt(min),
      mipmapFilter: mip ? 'linear' : 'nearest' };
    if (!d.addressModeU || !d.addressModeV) fail(`texture address ${w[t + T_AU]}/${w[t + T_AV]}`);
    if (!mip) d.lodMaxClamp = 0;
    if (min >= 2 && mag >= 2 && mip) d.maxAnisotropy = Math.min(outVideo && [1, 2, 4, 8, 16].includes(outVideo.aniso) ? outVideo.aniso : 16, nonDesktop ? 8 : 16);
    samplers.set(key, s = device.createSampler(d));
    return s;
  }
  const bindCache = new Map();
  const texBinds = new Map();
  const skBuf = new Int32Array(GPU_STAGES);
  const emptyTexBg = device.createBindGroup({ layout: texBgl(0), entries: [] });
  function texBind(w, a, mask) {
    if (mask === 0) return emptyTexBg;
    let key;
    if (mask === 1) {
      const t = a + D_TEX;
      const sk = (w[t + T_AU] << 4 | w[t + T_AV]) << 12 | w[t + T_MAG] << 8 | w[t + T_MIN] << 4 | w[t + T_MIP] | w[t + T_ANISO] << 20;
      skBuf[0] = sk;
      // Numeric safe-int key (zero string allocation on single-texture draws).
      key = w[t + T_ID] * 33554432 + (sk >>> 0);
    } else {
      key = '' + mask;
      for (let k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
        const t = a + D_TEX + D_TEXN * k;
        const sk = (w[t + T_AU] << 4 | w[t + T_AV]) << 12 | w[t + T_MAG] << 8 | w[t + T_MIN] << 4 | w[t + T_MIP] | w[t + T_ANISO] << 20;
        skBuf[k] = sk;
        key += ':' + w[t + T_ID] + ',' + sk;
      }
    }
    let entry = bindCache.get(key);
    if (!entry) {
      const entries = [], tids = [];
      for (let k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
        const t = a + D_TEX + D_TEXN * k, tid = w[t + T_ID], r = res.get(tid);
        entries.push({ binding: 2 * k, resource: sampler(skBuf[k], w, t) });
        entries.push({ binding: 2 * k + 1, resource: r ? r.view : dummyView });
        if (tid) {
          tids.push(tid);
          let ks = texBinds.get(tid);
          if (!ks) texBinds.set(tid, ks = new Set());
          ks.add(key);
        }
      }
      bindCache.set(key, entry = { bg: device.createBindGroup({ layout: texBgl(mask), entries }), tids });
    }
    return entry.bg;
  }

  const pipes = new Map(), pipeWait = new Map(), pipeBad = new Set(), MAX_PIPES = 512, MAX_PIPE_BAD = 256;
  const pipeKeyToNum = new Map();
  function cachePipe(key, q) {
    if (pipes.has(key)) pipes.delete(key);
    pipes.set(key, q);
    while (pipes.size > MAX_PIPES) {
      const oldKey = pipes.keys().next().value;
      if (oldKey === key) break;
      pipes.delete(oldKey);
      const oldNum = pipeKeyToNum.get(oldKey);
      if (oldNum !== undefined) { pipeOf.delete(oldNum); pipeKeyToNum.delete(oldKey); }
    }
  }
  let noPipe = 0;                           // draws left out for a pipeline that was not there
  let lpPipe = null, lpVs = -1, lpPs = -1, lpDecl = -1, lpStride = -1, lpTopo = -1, lpStrip = -1, lpDepth = -2,
    lpCull = -1, lpBlend = -1, lpSrcb = -1, lpDstb = -1, lpBop = -1, lpCwrite = -1;
  function blendState(w, a) {
    if (!w[a + D_BLEND]) return undefined;
    const src = w[a + D_SRCB], dst = w[a + D_DSTB], op = w[a + D_BOP];
    let s = BLEND[src], d = BLEND[dst];
    if (src === 12) { s = 'src-alpha'; d = 'one-minus-src-alpha'; }
    if (src === 13) { s = 'one-minus-src-alpha'; d = 'src-alpha'; }
    if (op >= 4) { s = 'one'; d = 'one'; }
    if (!s || !d || !BLENDOP[op]) fail(`blend ${src}/${dst}/${op}`);
    const color = { srcFactor: s, dstFactor: d, operation: BLENDOP[op] };
    return { color, alpha: color };
  }
  function pipeKeyAndState(w, a, mode) {
    const m = typeof mode === 'boolean' ? (mode ? 1 : 0) : mode;
    const vsId = w[a + D_VS], psId = w[a + D_PS], declId = w[a + D_DECL], stride = w[a + D_STRIDE], topoId = w[a + D_TOPO];
    const stripFmt = (topoId === 3 || topoId === 5) ? (w[a + D_IB_FMT] ? 1 : 0) : 0;
    const depthKey = m === 1 ? (w[a + D_ZEN] ? 1 + w[a + D_ZWRITE] * 2 + w[a + D_ZFUNC] * 4 : 64) : (m === 2 ? -2 : -1);
    const cullId = w[a + D_CULL], blendOn = w[a + D_BLEND], srcb = blendOn ? w[a + D_SRCB] : 0, dstb = blendOn ? w[a + D_DSTB] : 0, bop = blendOn ? w[a + D_BOP] : 0, cwrite = w[a + D_CWRITE];
    return vsId + ',' + psId + ',' + declId + ',' + stride + ',' + topoId + ',' + stripFmt + ',' + depthKey + ',' + cullId + ',' +
      (blendOn ? srcb + ',' + dstb + ',' + bop : '') + ',' + cwrite;
  }
  // The same key as one number, for the pipelines that exist: a string per draw and frame costs more than the draw.
  const pipeOf = new Map(), PIPE_W = [D_VS, D_PS, D_DECL, D_STRIDE, D_TOPO, D_CULL, D_CWRITE];
  function pipeNum(w, a, mode) {
    const m = typeof mode === 'boolean' ? (mode ? 1 : 0) : mode;
    let x = 0x811c9dc5, y = 0x9e3779b1; const topo = w[a + D_TOPO], on = w[a + D_BLEND];
    const add = v => { x = Math.imul(x ^ v, 0x01000193); x ^= x >>> 15; y = Math.imul(y ^ v, 0x85ebca6b); y ^= y >>> 13; };
    for (let k = 0; k < 7; k++) add(w[a + PIPE_W[k]]);
    add((topo === 3 || topo === 5) && w[a + D_IB_FMT] ? 1 : 0); add(m === 1 ? (w[a + D_ZEN] ? 1 + w[a + D_ZWRITE] * 2 + w[a + D_ZFUNC] * 4 : 64) : (m === 2 ? 254 : 255));
    add(on ? 1 + w[a + D_SRCB] * 2 + w[a + D_DSTB] * 64 + w[a + D_BOP] * 2048 : 0);
    return (x >>> 0) * 1048576 + (y >>> 12);
  }
  // The pipelines of the whole game, compiled while it loads (web/pipes.json, made by tools/pipelist.py from runs with ?pipelist=1): a mesh of a new
  // kind made its packet wait 6 ms for the browser, and a picture came late. A pipeline is named by what it is made of, not by the ids of this run.
  const hashOf = t => { let x = 0x811c9dc5, y = 0x9e3779b1; for (let i = 0; i < t.length; i++) { const v = t.charCodeAt(i); x = Math.imul(x ^ v, 0x01000193); y = Math.imul(y ^ v, 0x85ebca6b); y ^= y >>> 13; } return (x >>> 0).toString(36) + '_' + (y >>> 0).toString(36); };
  const partText = (x, k) => JSON.stringify(k === 2 ? x : k ? [x.code, x.texMask] : [x.code, x.inputs]), partHash = (x, k) => x.hash ||= hashOf(partText(x, k));
  const PIPE_S = [D_STRIDE, D_TOPO, D_IB_FMT, D_ZEN, D_ZWRITE, D_ZFUNC, D_CULL, D_BLEND, D_SRCB, D_DSTB, D_BOP, D_CWRITE], early = new Map(), listed = params.get('pipelist') === '1' && new Set();
  function pipeName(w, a, mode, three) {
    const m = typeof mode === 'boolean' ? (mode ? 1 : 0) : mode;
    const v = PIPE_S.map(k => w[a + k]); if (v[1] !== 3 && v[1] !== 5) v[2] = 0;
    if (m !== 1) v[3] = v[4] = v[5] = 0; else if (!v[3]) v[4] = v[5] = 0;
    if (!v[7]) v[8] = v[9] = v[10] = 0;
    return [...three.map(partHash), m, ...v].join();
  }
  async function pipesEarly() {
    const t0 = performance.now(), list = await fetch(new URL('pipes.json', location.href)).then(r => r.ok ? r.json() : null).catch(() => null); if (!list || lost) return;
    let id = 0, at = 0; const parts = {};
    for (const [n, p] of Object.entries(list.parts)) parts[n] = Array.isArray(p[0]) ? { id: --id, code: p[0].map(i => list.lines[i]).join('\n'), inputs: p[1], texMask: p[1], hash: n, module: null, swz: new Map() } : Object.assign(p, { hash: n });   // p[1]: a vertex shader's inputs, a pixel shader's textures
    const one = async () => {                  // four at a time: the level's own work goes on beside them
      while (at < list.pipes.length && !lost) {
        const name = list.pipes[at++], v = name.split(','), three = v.slice(0, 3).map(n => parts[n]); if (early.has(name) || three.includes(undefined)) continue;
        const w = []; PIPE_S.forEach((k, i) => { w[k] = +v[4 + i]; });
        const e = { q: null, wait: null }; early.set(name, e);
        try { e.wait = makePipe3(w, 0, v[3] === '1', ...three).then(q => { e.q = q; }, () => { early.delete(name); }); await e.wait; } catch { early.delete(name); }
      }
    };
    await Promise.all([one(), one(), one(), one()]);
    // The browser keeps every parsed shader as long as its module lives: 386 of them held 550 MB (2026-12-25). The pipelines do not need them any more.
    for (const [k, m] of modLru) if (m.sh.id < 0) { modLru.delete(k); modBytes -= m.bytes; m.sh.module = null; m.sh.swz.clear(); }
    report(`gpu.js: ${early.size} of ${list.pipes.length} pipelines of the game compiled ahead in ${(performance.now() - t0).toFixed(0)} ms`);
  }
  function startPipeAsync(w, a, hasDepth, key) {
    if (pipes.has(key) || pipeBad.has(key)) return null;
    const existing = pipeWait.get(key);
    if (existing) return existing;
    const vs = shaders.get(w[a + D_VS]), ps = shaders.get(w[a + D_PS]), decl = decls.get(w[a + D_DECL]);
    if (!vs || !ps || !decl) return null;
    dirty.code = true;
    keep.pipes.set(key, [hasDepth, ...w.slice(a, a + D_TEX), w[a + D_IB_FMT]]);
    const name = early.size || listed ? pipeName(w, a, hasDepth, [vs, ps, decl]) : '', e = early.get(name);
    if (listed && !listed.has(name)) {
      listed.add(name); [vs, ps, decl].forEach((x, k) => { if (!listed.has(x.hash)) { listed.add(x.hash); report(`pipepart ${x.hash} ${partText(x, k)}`); } }); report(`pipe ${name}`);
    }
    if (e?.q) { cachePipe(key, e.q); return null; }
    pk.pipes++;
    const prom = (e ? e.wait.then(() => e.q || makePipe3(w, a, hasDepth, vs, ps, decl)) : makePipe3(w, a, hasDepth, vs, ps, decl)).then(q => { cachePipe(key, q); }, e => {
      if (pipeBad.size < MAX_PIPE_BAD) pipeBad.add(key);
      report(`gpu.js: pipeline refused, its draws are skipped: ${e.message}`);
    }).finally(() => pipeWait.delete(key));
    pipeWait.set(key, prom);
    return prom;
  }
  function makePipe3(w, a, mode, vs, ps, decl) {
    const m = typeof mode === 'boolean' ? (mode ? 1 : 0) : mode;
    const forHud = m === 2, hasDepth = m === 1;
    const attributes = [];
    let bgraMask = 0;
    for (let k = 0; k < 16; k++) {
      const inp = vs.inputs[k];
      if (!inp) continue;
      const usage = (inp >>> 8) & 255, index = inp & 255;
      const e = decl.find(e => e.stream === 0 && e.usage === usage && e.index === index);
      if (!e) fail(`vs input v${k} (usage ${usage}/${index}) not in the declaration`);
      if (!VFMT[e.type]) fail(`vertex element type ${e.type}`);
      const swizzle = !bgraOk && e.type === 4;
      if (swizzle) bgraMask |= 1 << k;
      attributes.push({ shaderLocation: k, offset: e.offset, format: swizzle ? 'unorm8x4' : VFMT[e.type] });
    }
    const vsMod = getShaderMod(vs, bgraMask);
    const psMod = getShaderMod(ps, 0);
    const topoId = w[a + D_TOPO];
    const topo = { 2: 'line-list', 3: 'line-strip', 4: 'triangle-list', 5: 'triangle-strip' }[topoId] || fail(`topology ${topoId}`);
    const cull = w[a + D_CULL] === 3 ? 'back' : w[a + D_CULL] === 2 ? 'front' : 'none';
    const strip = (topoId === 3 || topoId === 5) ? (w[a + D_IB_FMT] ? 'uint16' : 'uint32') : undefined;
    const desc = { layout: drawLayout(ps.texMask),
      vertex: { module: vsMod, entryPoint: 'main', buffers: [{ arrayStride: w[a + D_STRIDE], attributes }] },
      fragment: { module: psMod, entryPoint: 'main',
        targets: [{ format: forHud ? screenFormat : COLOR, blend: blendState(w, a), writeMask: w[a + D_CWRITE] & 15 }] },
      primitive: { topology: topo, frontFace: 'cw', cullMode: cull, stripIndexFormat: strip }, multisample: { count: forHud ? 1 : AA },
      depthStencil: hasDepth ? { format: DEPTH, depthWriteEnabled: !!(w[a + D_ZEN] && w[a + D_ZWRITE]),
        depthCompare: w[a + D_ZEN] ? CMP[w[a + D_ZFUNC]] : 'always' } : undefined };
    return device.createRenderPipelineAsync(desc);
  }
  function pipeline(w, a, mode) {
    const m = typeof mode === 'boolean' ? (mode ? 1 : 0) : mode;
    const vsId = w[a + D_VS], psId = w[a + D_PS], declId = w[a + D_DECL], stride = w[a + D_STRIDE], topoId = w[a + D_TOPO];
    const stripFmt = (topoId === 3 || topoId === 5) ? (w[a + D_IB_FMT] ? 1 : 0) : 0;
    const depthKey = m === 1 ? (w[a + D_ZEN] ? 1 + w[a + D_ZWRITE] * 2 + w[a + D_ZFUNC] * 4 : 64) : (m === 2 ? -2 : -1);
    const cullId = w[a + D_CULL], blendOn = w[a + D_BLEND], srcb = blendOn ? w[a + D_SRCB] : 0, dstb = blendOn ? w[a + D_DSTB] : 0, bop = blendOn ? w[a + D_BOP] : 0, cwrite = w[a + D_CWRITE];
    if (lpPipe && vsId === lpVs && psId === lpPs && declId === lpDecl && stride === lpStride && topoId === lpTopo &&
        stripFmt === lpStrip && depthKey === lpDepth && cullId === lpCull && blendOn === lpBlend && srcb === lpSrcb &&
        dstb === lpDstb && bop === lpBop && cwrite === lpCwrite) return lpPipe;
    const num = pipeNum(w, a, m), key = pipeOf.has(num) ? '' : pipeKeyAndState(w, a, m), p = key ? pipes.get(key) : pipeOf.get(num);
    if (p) {
      if (key) { pipeOf.set(num, p); pipeKeyToNum.set(key, num); }
      lpPipe = p; lpVs = vsId; lpPs = psId; lpDecl = declId; lpStride = stride; lpTopo = topoId; lpStrip = stripFmt;
      lpDepth = depthKey; lpCull = cullId; lpBlend = blendOn; lpSrcb = srcb; lpDstb = dstb; lpBop = bop; lpCwrite = cwrite;
      return p;
    }
    if (pipeWait.has(key) || pipeBad.has(key)) return null;
    startPipeAsync(w, a, m, key);
    return pipes.get(key) || null;             // compiled ahead: there at once
  }

  // ---- encoder and passes -----------------------------------------------------------------------------
  const PASS_STAGE = Object.freeze({ IDLE: 'idle', ENCODING: 'encoding', IN_PASS: 'in_pass' });
  const passState = {
    stage: PASS_STAGE.IDLE,
    enc: null,
    encN: 1,
    pass: null,
    rt: null,
    ds: null,
    draws: 0,
    clearN: 0,
    curPipe: null,
    vpValid: false,
    vp0: 0, vp1: 0, vp2: 0, vp3: 0, vp4: 0, vp5: 0,
    curTex: null,
    curVb: null, curVbOff: -1, curVbSz: -1,
    curIb: null, curIbFmt: -1,
  };
  const clearData = new Float32Array(5);
  const uoffArr = [0];
  const textDec = new TextDecoder();
  let cachedBuf = null, cachedF32 = null, cachedH16 = null, cachedLen = 0;
  function syncMemory() {
    if (M.wasmMemory && M.HEAPU8.byteLength !== M.wasmMemory.buffer.byteLength) {
      const b = M.wasmMemory.buffer;
      M.HEAPU8 = new Uint8Array(b);
      M.HEAP32 = new Int32Array(b);
      M.HEAPU32 = new Uint32Array(b);
    }
    const buf = M.HEAPU8.buffer;
    if (cachedBuf !== buf || cachedLen !== buf.byteLength) {
      cachedBuf = buf; cachedLen = buf.byteLength;
      cachedF32 = new Float32Array(buf); cachedH16 = new Uint16Array(buf);
    }
  }
  // Triple-buffered dynamic arenas: eliminates offset-0 write hazards and Mali-G52 2-3 frame in-flight bufferSubData stalls.
  const GPU_RING = 3, RING_INIT = nonDesktop ? (256 << 10) : (1 << 20);
  const vbufs = [null, null, null], ibufs = [null, null, null], ubufs = [null, null, null], ubinds = [null, null, null];
  const vcaps = [0, 0, 0], icaps = [0, 0, 0], ucaps = [0, 0, 0], ringGen = [0, 0, 0];
  let midVp = null, midJ = 0;                // ?mid=1: viewports in place of the packet's, and which draw is next
  let ringIdx = 0, curRingIdx = 0, vbuf = null, ibuf = null, ubuf = null, ubind = null;
  let passSingleDiscard = false, passDiscardDepth = false;

  function ensureEncoder() {
    if (!passState.enc) {
      passState.enc = device.createCommandEncoder();
      passState.stage = PASS_STAGE.ENCODING;
    }
    return passState.enc;
  }
  function resetPassBindings() {
    passState.curPipe = null;
    passState.vpValid = false;
    passState.curTex = null;
    passState.curVb = null; passState.curVbOff = -1; passState.curVbSz = -1;
    passState.curIb = null; passState.curIbFmt = -1;
  }
  function endPass() {
    if (passState.stage !== PASS_STAGE.IN_PASS) return;
    passState.pass.end();
    passState.pass = null;
    passState.rt = null;
    passState.ds = null;
    passState.draws = 0;
    resetPassBindings();
    passState.stage = passState.enc ? PASS_STAGE.ENCODING : PASS_STAGE.IDLE;
  }
  function flushEnc() {
    endPass();
    if (passState.stage === PASS_STAGE.IDLE) return;
    device.queue.submit([passState.enc.finish()]);
    passState.enc = null;
    passState.encN++;
    passState.clearN = 0;
    passState.stage = PASS_STAGE.IDLE;
  }
  function openPass(rt, ds) {
    endPass();
    const c = rt.clear;
    let z = ds ? ds.clear : undefined;
    if (rt.stale) { if (c || (rt.ms && !rt.msDiscarded)) rt.stale = null; else unstale(rt); }      // keep previous frame before seeding discarded MSAA
    // If a rare partial-clear frame follows a discarded MSAA pass, seed rt.ms from its resolved 1x texture first (zero black areas).
    if (rt.ms && rt.msDiscarded && !c) {
      const sp = seedMsPipe(false);
      if (!rt.seedBind || rt.seedView !== rt.view) {
        rt.seedView = rt.view;
        rt.seedBind = device.createBindGroup({ layout: sp.getBindGroupLayout(0), entries: [{ binding: 0, resource: rt.view }] });
      }
      const p0 = ensureEncoder().beginRenderPass({ colorAttachments: [{ view: rt.msView, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' }] });
      p0.setPipeline(sp); p0.setBindGroup(0, rt.seedBind); p0.draw(3); p0.end();
      rt.msDiscarded = false;
    }
    if (ds && ds.discarded && z === undefined) z = 1;
    // Memoryless TBDR 4x MSAA + depth discard: when the 3D scene runs in a single pass before GPU_PRESENT,
    // resolveTarget writes 1x color and both 4x MSAA color and depth stay on-tile (storeOp/depthStoreOp: 'discard').
    const discMs = !!(passSingleDiscard && rt.ms);
    const discDs = !!(passSingleDiscard && ds && (z !== undefined || passDiscardDepth));
    passState.pass = ensureEncoder().beginRenderPass({
      colorAttachments: [{ view: rt.msView || rt.view, resolveTarget: rt.ms ? rt.view : undefined, loadOp: c ? 'clear' : 'load', clearValue: c, storeOp: discMs ? 'discard' : 'store' }],
      depthStencilAttachment: ds ? { view: ds.view, depthLoadOp: z !== undefined ? 'clear' : 'load', depthClearValue: z, depthStoreOp: discDs ? 'discard' : 'store' } : undefined });
    rt.clear = undefined;
    if (rt.ms) rt.msDiscarded = discMs;
    if (ds) { ds.clear = undefined; ds.discarded = discDs; }
    if (bench) { if (discMs) bench.discMs++; if (discDs) bench.discDs++; }
    passState.rt = rt; passState.ds = ds; passState.draws = 0;
    resetPassBindings();
    passState.stage = PASS_STAGE.IN_PASS;
    pk.passes++;
  }
  function clear(h, f32, a) {
    const rt = res.get(h[a]), ds = h[a + 1] ? res.get(h[a + 1]) : null, flags = h[a + 2];
    if (!rt) return;
    const x0 = h[a + 6], y0 = h[a + 7], x1 = h[a + 8], y1 = h[a + 9];
    pk.clears++;
    if (!(flags & 3)) return;
    const full = x0 === 0 && y0 === 0 && x1 === rt.w && y1 === rt.h;
    const inPass = passState.stage === PASS_STAGE.IN_PASS && rt === passState.rt && (ds === passState.ds || (!(flags & 2) && passState.draws > 0));
    if (full && (!inPass || passState.draws === 0)) {
      endPass();
      if (flags & 1) rt.clear = argb(h[a + 3]);
      if ((flags & 2) && ds) ds.clear = f32[a + 4];
      return;
    }
    if (!inPass) openPass(rt, ds);
    if (passState.clearN === CLEAR_RING) { flushEnc(); openPass(rt, ds); }
    if (bench) bench.inPassClears++;
    const off = 256 * passState.clearN++, c = argb(h[a + 3]);
    clearData[0] = c.r; clearData[1] = c.g; clearData[2] = c.b; clearData[3] = c.a; clearData[4] = f32[a + 4];
    device.queue.writeBuffer(clearRing, off, clearData);
    const pass = passState.pass;
    pass.setPipeline(clearPipe(true, !!passState.ds, flags)); passState.curPipe = null;
    clearOffArr[0] = off;
    pass.setBindGroup(0, clearBind, clearOffArr);
    pass.setViewport(0, 0, passState.rt.w, passState.rt.h, 0, 1); passState.vpValid = false;
    pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
    pass.draw(3);
    pass.setScissorRect(0, 0, passState.rt.w, passState.rt.h);
    passState.draws++;
  }
  function draw(h, f32, a) {
    const rt = res.get(h[a + D_RT]), ds = h[a + D_DS] ? res.get(h[a + D_DS]) : null;
    const p = pipeline(h, a, !!ds);
    if (!p) { noPipe++; return; }
    const ps = shaders.get(h[a + D_PS]), mask = ps ? ps.texMask : 0;
    for (let k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
      const t = res.get(h[a + D_TEX + D_TEXN * k + T_ID]);
      if (t) { t.used = passState.encN; if (t.clear) settle(t); if (t.stale) unstale(t); }
    }
    if (passState.stage !== PASS_STAGE.IN_PASS || rt !== passState.rt || ds !== passState.ds) openPass(rt, ds);
    const pass = passState.pass;
    if (p !== passState.curPipe) { pass.setPipeline(p); passState.curPipe = p; }
    const vo = midVp && midVp[4 * midJ + 2] ? 4 * midJ : -1;
    const vp0 = vo < 0 ? h[a + D_VP] : midVp[vo], vp1 = vo < 0 ? h[a + D_VP + 1] : midVp[vo + 1], vp2 = vo < 0 ? h[a + D_VP + 2] : midVp[vo + 2], vp3 = vo < 0 ? h[a + D_VP + 3] : midVp[vo + 3], vp4 = h[a + D_VP + 4], vp5 = h[a + D_VP + 5];
    if (!passState.vpValid || vp0 !== passState.vp0 || vp1 !== passState.vp1 || vp2 !== passState.vp2 || vp3 !== passState.vp3 || vp4 !== passState.vp4 || vp5 !== passState.vp5) {
      pass.setViewport(vp0, vp1, vp2, vp3, f32[a + D_VP + 4], f32[a + D_VP + 5]);
      passState.vpValid = true; passState.vp0 = vp0; passState.vp1 = vp1; passState.vp2 = vp2; passState.vp3 = vp3; passState.vp4 = vp4; passState.vp5 = vp5;
    }
    if (!emit(pass, h, a, mask, ubind, h[a + D_UOFF], vbuf, ibuf)) return;
    passState.draws++;
    pk.draws++;
    if (capture) captureDraws++;
  }
  // True for a 2D HUD / screen-glass overlay draw: either pretransformed XYZRHW (pos == 2 && !ZENABLE)
  // or Max Payne's e2mfc P_Sprite / P_Text (no depth write, not skinned, screen-glass w row [0,0,1,0|>4000]).
  function isHudDraw(h, f32, uniBase, a, rtId) {
    if (h[a + D_RT] !== rtId) return false;
    const vs = shaders.get(h[a + D_VS]);
    if (vs?.isPosT && !h[a + D_ZEN]) return true;
    if (h[a + D_ZWRITE]) return false;
    const u = (uniBase + h[a + D_UOFF]) >>> 2;
    if (f32[u + 72] === 765) return false;    // FC_PRE.x === 765: skinned 3D character
    const wx = f32[u + 12], wy = f32[u + 13], wz = f32[u + 14], ww = f32[u + 15];
    return (wx === 0 && wy === 0 && wz === 1 && (ww === 0 || ww > 4000)) || (wx * wx + wy * wy + wz * wz <= 1e-12);
  }
  // Draw trailing 2D HUD directly onto the native-DPR swapchain pass after 3D upscale/FXAA.
  function drawHud(pass, hud) {
    if (!hud || (!hud.mid && hud.gen !== ringGen[hud.r])) return;
    const cw = canvas.width, ch = canvas.height, sx = cw / (hud.gw || cw), sy = ch / (hud.gh || ch);
    resetPassBindings();
    let curPipe = null, vpValid = false, lvp0 = 0, lvp1 = 0, lvp2 = 0, lvp3 = 0, lvp4 = 0, lvp5 = 0;
    const runClear = (u, f, a) => {
      const x0 = Math.max(0, Math.min(cw, Math.round(u[a + 6] * sx)));
      const y0 = Math.max(0, Math.min(ch, Math.round(u[a + 7] * sy)));
      const x1 = Math.max(0, Math.min(cw, Math.round(u[a + 8] * sx)));
      const y1 = Math.max(0, Math.min(ch, Math.round(u[a + 9] * sy)));
      if (x1 <= x0 || y1 <= y0) return;
      const off = 256 * (passState.clearN = (passState.clearN + 1) % CLEAR_RING), c = argb(u[a + 3]);
      clearData[0] = c.r; clearData[1] = c.g; clearData[2] = c.b; clearData[3] = c.a; clearData[4] = f[a + 4];
      device.queue.writeBuffer(clearRing, off, clearData);
      pass.setPipeline(clearPipe(true, false, 1, true)); curPipe = null;
      clearOffArr[0] = off;
      pass.setBindGroup(0, clearBind, clearOffArr);
      pass.setViewport(0, 0, cw, ch, 0, 1); vpValid = false;
      pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
      pass.draw(3);
      pass.setScissorRect(0, 0, cw, ch);
    };
    const runOne = (u, f, a, uoff) => {
      const p = pipeline(u, a, 2);
      if (!p) { noPipe++; return; }
      if (p !== curPipe) { pass.setPipeline(p); curPipe = p; }
      const x = Math.max(0, Math.min(cw, u[a + D_VP] * sx));
      const y = Math.max(0, Math.min(ch, u[a + D_VP + 1] * sy));
      const w = Math.max(0, Math.min(cw - x, u[a + D_VP + 2] * sx));
      const h = Math.max(0, Math.min(ch - y, u[a + D_VP + 3] * sy));
      if (w <= 0 || h <= 0) return;
      const z0 = f[a + D_VP + 4], z1 = f[a + D_VP + 5];
      if (!vpValid || x !== lvp0 || y !== lvp1 || w !== lvp2 || h !== lvp3 || z0 !== lvp4 || z1 !== lvp5) {
        pass.setViewport(x, y, w, h, z0, z1);
        vpValid = true; lvp0 = x; lvp1 = y; lvp2 = w; lvp3 = h; lvp4 = z0; lvp5 = z1;
      }
      const ps = shaders.get(u[a + D_PS]), mask = ps ? ps.texMask : 0;
      emit(pass, u, a, mask, hud.ubind, uoff, hud.vbuf, hud.ibuf);
    };
    if (hud.mid) {
      const u = hud.h, f = hud.f, list = hud.list;
      for (let k = 0; k < list.length; k += 3) {
        if (list[k] === GPU_DRAW) runOne(u, f, list[k + 1], list[k + 2] * GPU_USTEP);
        else if (list[k] === GPU_CLEAR) runClear(u, f, list[k + 1]);
      }
    } else {
      const u = hud.cmds, f = hud.f32;
      for (let i = 0; i < u.length;) {
        const op = u[i] & 255, a = i + 1;
        i = a + (u[i] >>> 8);
        if (op === GPU_DRAW) runOne(u, f, a, u[a + D_UOFF]);
        else if (op === GPU_CLEAR) runClear(u, f, a);
      }
    }
    resetPassBindings();
  }
  // The draw itself, into a pass or a bundle whose pipeline and viewport are set. ub, uoff: its uniform block; vb: the streamed vertices.
  function emit(pass, h, a, mask, ub, uoff, vb, useDynIb = ibuf) {
    uoffArr[0] = uoff;
    pass.setBindGroup(0, ub, uoffArr);
    const b = texBind(h, a, mask);
    if (b !== passState.curTex) { pass.setBindGroup(1, b); passState.curTex = b; }

    const vbId = h[a + D_VB_ID];
    if (vbId) {
      const rb = bufs.get(vbId);
      if (!rb) { noPipe++; return false; }
      rb.used = passState.encN;
      if (passState.curVb !== rb.buf || passState.curVbOff !== 0 || passState.curVbSz !== -1) {
        pass.setVertexBuffer(0, rb.buf);
        passState.curVb = rb.buf; passState.curVbOff = 0; passState.curVbSz = -1;
      }
    } else {
      const voff = h[a + D_VOFF], vsz = h[a + D_NVERT] * h[a + D_STRIDE];
      if (passState.curVb !== vb || passState.curVbOff !== voff || passState.curVbSz !== vsz) {
        pass.setVertexBuffer(0, vb, voff, vsz);
        passState.curVb = vb; passState.curVbOff = voff; passState.curVbSz = vsz;
      }
    }

    const nidx = h[a + D_NIDX], baseVtx = h[a + D_BASEVTX] | 0;
    if (nidx) {
      const ibId = h[a + D_IB_ID], fmt16 = h[a + D_IB_FMT] !== 0;
      let useIb;
      if (ibId) {
        const rb = bufs.get(ibId);
        if (!rb) { noPipe++; return false; }
        rb.used = passState.encN;
        useIb = rb.buf;
      } else {
        useIb = useDynIb;
      }
      const fmtKey = fmt16 ? 1 : 0;
      if (passState.curIb !== useIb || passState.curIbFmt !== fmtKey) {
        pass.setIndexBuffer(useIb, fmt16 ? 'uint16' : 'uint32');
        passState.curIb = useIb; passState.curIbFmt = fmtKey;
      }
      const ioff = h[a + D_IOFF];
      pass.drawIndexed(nidx, 1, fmt16 ? (ioff >>> 1) : (ioff >>> 2), baseVtx, 0);
    } else {
      pass.draw(h[a + D_NVERT], 1, baseVtx, 0);
    }
    return true;
  }
  function settle(t) { openPass(t, null); endPass(); }
  function setTargetRec(t, rec) { t.tex = rec.tex; t.view = rec.view; t.rec = rec; dropBinds(t.id); }
  // onePass: the target got a spare texture at its last present; bring the picture back before anything reads it.
  // The source is still intact: the queue reuses a texture only at a present, and a present unstales first.
  function unstale(t) {
    endPass();
    const q = t.stale, k = paceState.freeQ.indexOf(q);
    t.stale = null;
    if (k >= 0) {   // already shown (its pass is submitted): the target takes its own texture back, nothing to copy
      paceState.freeQ[k] = t.rec;
      setTargetRec(t, q);
    } else ensureEncoder().copyTextureToTexture({ texture: q.tex }, { texture: t.tex }, [t.w, t.h]);
  }
  function grow(cap, need, usage) {
    if (need <= cap) return null;
    cap = Math.max(need, cap * 2, RING_INIT);
    return device.createBuffer({ label: 'ring', size: cap, usage: usage | GPUBufferUsage.COPY_DST });
  }
  function upload(slot) {
    const h = M.HEAPU32, u8 = M.HEAPU8, s = box + B_SLOT + slot * B_SLOTN;
    const vtx = h[s + 2], nvtx = (h[s + 3] + 3) & ~3, idx = h[s + 4], nidx = (h[s + 5] + 3) & ~3, uni = h[s + 6], nuni = h[s + 7];
    const r = ringIdx;
    curRingIdx = r;
    ringGen[r] = (ringGen[r] + 1) | 0;
    ringIdx = (ringIdx + 1) % GPU_RING;
    let b;
    if ((b = grow(vcaps[r], nvtx, GPUBufferUsage.VERTEX)) || !vbufs[r]) {
      vbufs[r]?.destroy();
      vbufs[r] = b || device.createBuffer({ label: 'ring', size: RING_INIT, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      vcaps[r] = vbufs[r].size;
    }
    if ((b = grow(icaps[r], nidx + 4, GPUBufferUsage.INDEX)) || !ibufs[r]) {
      ibufs[r]?.destroy();
      ibufs[r] = b || device.createBuffer({ label: 'ring', size: RING_INIT, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      icaps[r] = ibufs[r].size;
    }
    if ((b = grow(ucaps[r], nuni + GPU_USTEP, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC)) || !ubufs[r]) {
      ubufs[r]?.destroy();
      ubufs[r] = b || device.createBuffer({ label: 'ring', size: RING_INIT, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      ucaps[r] = ubufs[r].size;
      ubinds[r] = device.createBindGroup({ layout: drawBgl, entries: [{ binding: 0, resource: { buffer: ubufs[r], size: GPU_USTEP } }] });
    }
    vbuf = vbufs[r]; ibuf = ibufs[r]; ubuf = ubufs[r]; ubind = ubinds[r];
    pk.kb += (nvtx + nidx + nuni) >> 10;
    if (nvtx) device.queue.writeBuffer(vbuf, 0, u8, vtx, nvtx);
    if (nidx) device.queue.writeBuffer(ibuf, 0, u8, idx, nidx);
    if (nuni) device.queue.writeBuffer(ubuf, 0, u8, uni, nuni);
  }

  // Pre-compile any missing pipelines in this packet in parallel (capped at PIPE_BUDGET_MS) so new meshes appear immediately without hitching.
  async function precompilePacketPipes(h, start, end, hudStart = -1, presentOff = -1) {
    let batch = null;
    for (let i = start; i < end;) {
      const cmdOff = i, op = h[i] & 255, a = i + 1;
      i = a + (h[i] >>> 8);
      if (op !== GPU_DRAW) continue;
      const mode = (hudStart >= 0 && cmdOff >= hudStart && cmdOff < presentOff) ? 2 : (h[a + D_DS] !== 0 ? 1 : 0);
      if (pipeOf.has(pipeNum(h, a, mode))) continue;
      const key = pipeKeyAndState(h, a, mode);
      if (pipes.has(key) || pipeBad.has(key)) continue;
      const prom = startPipeAsync(h, a, mode, key);
      if (prom) {
        if (!batch) batch = [];
        if (batch.length < 32) batch.push(prom);
      }
    }
    if (!batch) return;
    await Promise.race([Promise.allSettled(batch), new Promise(ok => setTimeout(ok, keep.tl ? 2000 : PIPE_BUDGET_MS))]);
  }

  let owed = null;                          // textures and buffers of a woken world still to go up
  const thin = new Set(), filled = { n: 0, bytes: 0, t: 0 };      // drawn without their largest levels until those are read from keep.far
  function fill(id, side = Infinity) {        // up to side pixels
    const k = keep.tex.get(id), t = res.get(id); if (!k?.far || !t?.skip) { thin.delete(id); return 0; }
    const n = t.skip; let bytes = 0, from = 0; while (from < n && Math.max(k.w, k.h) >> from > side) from++;
    if (from === n) return 0; if (!from) thin.delete(id);
    regrow(id, t, from);
    for (let l = from; l < n; l++) if (k.far[l]) { const [w, th, at, len] = k.far[l]; bytes += k.bc && !t.bc ? 4 * len : len; putLevel(res.get(id), l - from, w, th, keep.far.get(at, len), k.bc); }
    if (!from) filled.n++; filled.bytes += bytes; if (!thin.size && !from) report(`gpu.js: ${filled.n} textures whole again from the disk, ${(filled.bytes / 1048576).toFixed(0)} MB, ${(performance.now() - filled.t).toFixed(0)} ms after the start`);
    return bytes;
  }
  function presentSize(w, th) {
    if (!outVideo && (canvas.width !== w || canvas.height !== th)) { canvas.width = w; canvas.height = th; }
    if (gameW === w && gameH === th) return;
    gameW = w; gameH = th;
    if (!inWorker) { canvas.gameW = w; canvas.gameH = th; }
    if (env.onAspect) env.onAspect(w, th);
    if (outVideo) { resizeScreen(); screenDirty = true; }
  }
  function captureFrame() {
    if (!capture) return null;
    const h = M.HEAPU32, gs = (M._rn_gamestate_addr ? M._rn_gamestate_addr() : (env.gsAddr || 0)) >>> 2, n = captureDraws;
    captureDraws = 0;
    return { mode: gs ? h[gs + 3] : 0, flags: gs ? h[gs + 4] : 0, draws: n };
  }

  // The picture that stands at the gate of a woken world is drawn with the small levels of its JPEG textures (giveSmall). The game stands still, so its
  // packet is still whole in the ring, and it is drawn once more as soon as they are full. Also after a loss at the gate. keep.gate: that packet's number.
  let redone = !bcOn;
  async function redraw(seq) {
    if (redone || keep.gate !== seq - 1 || paceState.firstFrame || paceState.shownQ.length || mid?.live || mid?.owed) return;
    const h = M.HEAPU32, s = box + B_SLOT + ((seq - 1) >>> 0) % GPU_SLOTS * B_SLOTN;
    for (let i = h[s] >>> 2, end = i + h[s + 1]; i < end; i += 1 + (h[i] >>> 8)) {
      const op = h[i] & 255;
      if (op === GPU_READ || op === GPU_JTEX || op === GPU_FREE || op === GPU_TEXTURE || op === GPU_TARGET) { redone = true; return; }      // more than a picture
      if (op === GPU_DRAW) for (let k = 0; k < GPU_STAGES; k++) if (res.get(h[i + 1 + D_TEX + D_TEXN * k + T_ID])?.small) return;
    }
    redone = true; extra++; await run(((seq - 1) >>> 0) % GPU_SLOTS, true);
    report(`gpu.js: the picture at the gate drawn again with full textures, ${Math.round(performance.now() - filled.t)} ms after the start`);
  }
  // One packet, in order.
  async function run(slot, again) {
    syncMemory(); pktN++;
    let h = M.HEAPU32, u8 = M.HEAPU8, f32 = cachedF32;
    const s = box + B_SLOT + slot * B_SLOTN;
    const blob = h[s + 8], start = h[s] >>> 2, end = start + h[s + 1];
    // Pass 0: process shaders/decls before precompiling pipelines so draws in the same packet find them.
    let hasDraws = false, needs = null;
    const trackVis = seed.on || seed.left > 0 || seed.in.length > 0;
    if (trackVis) lateVis.clear();
    for (let i = start; i < end;) {
      const op = h[i] & 255, a = i + 1;
      i = a + (h[i] >>> 8);
      if (trackVis && op === GPU_DRAW) for (let k = 0; k < GPU_STAGES; k++) { const tid = h[a + D_TEX + D_TEXN * k + T_ID]; if (tid) lateVis.add(tid); }
      if (IDLE && bcOn && !owed && op === GPU_DRAW) for (let k = 0; k < GPU_STAGES; k++) named(h[a + D_TEX + D_TEXN * k + T_ID]);
      if (owed) {
        const now = id => { if (op === GPU_DRAW && res.has(id)) return; const p = owed.now(id); if (p) (needs ||= new Set()).add(p); };
        if (op === GPU_DRAW) { for (let k = 0; k < GPU_STAGES; k++) now(h[a + D_TEX + D_TEXN * k + T_ID]); now(h[a + D_VB_ID]); now(h[a + D_IB_ID]); }
        else if (op === GPU_FREE || op === GPU_TEXTURE || op === GPU_TARGET || op === GPU_JTEX) owed.drop(h[a]);
        else if (op !== GPU_SHADER && op !== GPU_DECL && op !== GPU_PRESENT && op !== GPU_GAMMA && op !== GPU_CLEAR) now(h[a]);
      }
      if (op === GPU_DRAW) { hasDraws = true; continue; }
      if (op === GPU_JTEX && navigator.gpu_js) glAhead(h[a + 1], h[a + 2], h[a + 4] >>> 2);
      if (op === GPU_SHADER) {
        pk.shaders++;
        const id = h[a], n = h[a + 2], m = h[a + 3], p = (a + 21 + n) * 4;
        totalWgslBytes += m;
        const code = textDec.decode(u8.slice(p, p + m));
        const inputs = Array.from(h.subarray(a + 4, a + 20)), texMask = h[a + 20];
        const isPosT = inputs.some(v => v && ((v >>> 8) & 255) === 9);
        dirty.code = true;
        keep.shaders.set(id, { code, inputs, texMask, isPosT });
        shaders.set(id, { id, code, module: null, swz: new Map(), inputs, texMask, isPosT });
      } else if (op === GPU_DECL) {
        const list = [];
        for (let k = 0; k < h[a + 1]; k++) {
          const w0 = h[a + 2 + 2 * k], w1 = h[a + 3 + 2 * k];
          list.push({ stream: w0 & 0xffff, offset: w0 >>> 16, type: w1 & 255, usage: w1 >>> 16 & 255, index: w1 >>> 24 });
        }
        dirty.code = true;
        decls.set(h[a], list);
      }
    }
    if (needs) { await Promise.all(needs); if (lost) throw new Error('device lost'); for (const f of packed.splice(0)) f(); syncMemory(); h = M.HEAPU32; u8 = M.HEAPU8; f32 = cachedF32; }
    const inMid = !!mid && !again && hasDraws && midFits(h, start, end);   // draws, clears and the present wait for midPicture
    if (mid && !inMid && (mid.live || mid.owed)) midLeave();
    // Analyze packet for: (1) trailing 2D HUD suffix (pos == 2 && !ZENABLE) -> native-DPR swapchain,
    // and (2) single-pass 3D scene -> memoryless TBDR MSAA + depth discard.
    let presentOff = -1, presentRtId = 0, presents = 0, hasRead = false, hudStart = -1, hudCount = 0, skipHudZClear = -1, singlePass3d = false;
    if (!inMid && hasDraws) {
      for (let i = start; i < end;) {
        const op = h[i] & 255, a = i + 1, next = a + (h[i] >>> 8);
        if (op === GPU_PRESENT) { presents++; presentOff = i; presentRtId = h[a]; }
        else if (op === GPU_READ) hasRead = true;
        i = next;
      }
      if (presents === 1 && !hasRead && presentOff > start) {
        if (hudSplitOn) {
          const uniBase = h[s + 6], prt = res.get(presentRtId);
          let prevOpOff = -1, prevOp = 0, prevClrFlags = 0, prevClrFull = false;
          for (let i = start; i < presentOff;) {
            const op = h[i] & 255, a = i + 1, next = a + (h[i] >>> 8);
            if (op === GPU_DRAW && isHudDraw(h, f32, uniBase, a, presentRtId)) {
              if (hudStart < 0) {
                hudStart = i;
                // A full-screen depth-only clear immediately before the ZWRITE=0 HUD suffix is moved to next frame's
                // hardware depthLoadOp='clear', letting this pass discard depth (memoryless TBDR) with zero clear quad.
                if (prevOp === GPU_CLEAR && prevClrFlags === 2 && prevClrFull) skipHudZClear = prevOpOff;
              }
              hudCount++;
            } else if (op === GPU_CLEAR && hudCount > 0 && h[a] === presentRtId && (h[a + 2] & 3) === 1) {
              // Trailing color-only clear (e.g., letterbox bar) executes in swapchain HUD pass.
            } else if (op !== GPU_SHADER && op !== GPU_DECL) {
              hudStart = -1; hudCount = 0; skipHudZClear = -1;
            }
            if (op !== GPU_SHADER && op !== GPU_DECL) {
              prevOpOff = i; prevOp = op; prevClrFlags = op === GPU_CLEAR ? (h[a + 2] & 3) : 0;
              prevClrFull = op === GPU_CLEAR && !!prt && h[a + 6] === 0 && h[a + 7] === 0 && h[a + 8] === prt.w && h[a + 9] === prt.h;
            }
            i = next;
          }
        }
        let mainDsId = -1, seenDraw = false, okSingle = true;
        const limit = hudCount > 0 ? hudStart : presentOff;
        for (let i = start; i < limit;) {
          const op = h[i] & 255, a = i + 1, next = a + (h[i] >>> 8);
          if (i === skipHudZClear) { i = next; continue; }
          if (op === GPU_DRAW) {
            if (h[a + D_RT] !== presentRtId) { okSingle = false; break; }
            if (!seenDraw) { seenDraw = true; mainDsId = h[a + D_DS]; }
            else if (h[a + D_DS] !== mainDsId) { okSingle = false; break; }
          } else if (seenDraw) {
            if (op === GPU_CLEAR) {
              if (h[a] !== presentRtId || ((h[a + 2] & 2) && h[a + 1] !== mainDsId)) { okSingle = false; break; }
            } else if (op !== GPU_SHADER && op !== GPU_DECL && op !== GPU_GAMMA) {
              okSingle = false; break;
            }
          }
          i = next;
        }
        singlePass3d = okSingle && seenDraw;
      }
    }
    if (!inMid) upload(slot);
    if (hasDraws) {
      const pt0 = performance.now();
      await precompilePacketPipes(h, start, end, hudCount > 0 ? hudStart : -1, presentOff);
      pk.pipeMs += performance.now() - pt0;
      syncMemory();                          // lite: a game thread may have grown the memory meanwhile, and that detaches every view
      h = M.HEAPU32; u8 = M.HEAPU8; f32 = cachedF32;
    }
    if (mid) mid.busy = inMid;                  // true: no picture of the last packet from here on: this one may free what it used, and wait half way
    let pendingHud = null;
    passSingleDiscard = singlePass3d;
    passDiscardDepth = singlePass3d && hudCount > 0 && skipHudZClear >= 0;
    try {
    for (let i = start; i < end;) {
      const cmdOff = i, op = h[i] & 255, a = i + 1;
      i = a + (h[i] >>> 8);
      if (inMid && (op === GPU_DRAW || op === GPU_CLEAR || op === GPU_PRESENT)) continue;
      if (hudCount > 0 && cmdOff === skipHudZClear) continue;
      if (hudCount > 0 && cmdOff >= hudStart && cmdOff < presentOff) {
        if (op === GPU_DRAW) {
          const ps = shaders.get(h[a + D_PS]), mask = ps ? ps.texMask : 0;
          for (let k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
            const t = res.get(h[a + D_TEX + D_TEXN * k + T_ID]);
            if (t) { t.used = passState.encN; if (t.clear) settle(t); if (t.stale) unstale(t); }
          }
          const vbId = h[a + D_VB_ID], ibId = h[a + D_IB_ID];
          if (vbId) { const rb = bufs.get(vbId); if (rb) rb.used = passState.encN; }
          if (ibId) { const rb = bufs.get(ibId); if (rb) rb.used = passState.encN; }
          pk.draws++;
          if (capture) captureDraws++;
        }
        continue;
      }
      switch (op) {
      case GPU_DRAW: draw(h, f32, a); break;
      case GPU_CLEAR: clear(h, f32, a); break;
      case GPU_TEXDATA: {
        let t = res.get(h[a]);
        if (!t) fail(`data for texture ${h[a]}`);
        if (keep.tex.get(h[a])?.late?.far) { await lateNow(keep.tex.get(h[a])); if (lost) throw new Error('device lost'); syncMemory(); t = res.get(h[a]); h = M.HEAPU32; u8 = M.HEAPU8; f32 = cachedF32; }
        if (t.bc || keep.tex.get(h[a])?.bc || keep.tex.get(h[a])?.jpg) { await unpack(h[a]); t = res.get(h[a]); h = M.HEAPU32; u8 = M.HEAPU8; f32 = cachedF32; }
        if (t.used === passState.encN) flushEnc();
        if (h[a + 1] < t.skip) { if (thin.has(h[a])) { fill(h[a]); t = res.get(h[a]); } if (h[a + 1] < t.skip) t = regrow(h[a], t); }
        const w = h[a + 2], th = h[a + 3], p = blob + h[a + 4];
        pk.texKb += (4 * w * th) >> 10;
        const tx0 = performance.now();
        putLevel(t, h[a + 1] - t.skip, w, th, u8.subarray(p, p + 4 * w * th), false);
        pk.texMs += performance.now() - tx0;
        if (keep.over) break;
        dirty.tex.add(h[a]);
        const kt = keep.tex.get(h[a]);
        if (packable(kt)) { kt.hold = true; holding.add(kt); }
        store(kt, h[a + 1], w, th, u8.subarray(p, p + 4 * w * th), kt.hold ? Infinity : keep.side);
        if (bcOn) written(h[a], kt, h[a + 1]);
        checkKeepCap();
        break;
      }
      case GPU_TEXTURE:
        free(h[a]); forget(h[a]);
        keep.tex.set(h[a], { w: h[a + 1], h: h[a + 2], levels: h[a + 3], mips: [] });
        makeTex(h[a], h[a + 1], h[a + 2], h[a + 3]);
        break;
      case GPU_TARGET:
        pk.targets++;
        free(h[a]); forget(h[a]);
        keep.tex.set(h[a], { w: h[a + 1], h: h[a + 2], depth: h[a + 3] !== 0, target: true });
        makeTarget(h[a], h[a + 1], h[a + 2], h[a + 3] !== 0);
        break;
      case GPU_FREE: free(h[a]); keep.dead.push([forget, h[a]]); break;   // forgotten when the packet is done: a rebuilt device runs it again
      case GPU_BUF: {
        const id = h[a], sz = Math.max(4, (h[a + 1] + 3) & ~3), isIdx = h[a + 2] !== 0;
        freeBuf(id); forgetBuf(id);
        makeBuf(id, sz, isIdx);
        if (!keep.over) {
          const data = new Uint8Array(sz);
          keep.bufs.set(id, { size: sz, isIdx, data });
          keep.bytes += sz;
          checkKeepCap();
        }
        break;
      }
      case GPU_BUFDATA: {
        const id = h[a], dstOff = h[a + 1], len = h[a + 2], boff = blob + h[a + 3];
        const rb = bufs.get(id);
        if (!rb) fail(`data for buffer ${id}`);
        if (rb.used === passState.encN) flushEnc();
        pk.kb += len >> 10;
        device.queue.writeBuffer(rb.buf, dstOff, u8, boff, len);
        if (!keep.over) {
          dirty.bufs.add(id);
          const kb = keep.bufs.get(id);
          if (kb && dstOff + len <= kb.data.length) kb.data.set(u8.subarray(boff, boff + len), dstOff);
        }
        break;
      }
      case GPU_FREE_BUF: freeBuf(h[a]); keep.dead.push([forgetBuf, h[a]]); break;
      case GPU_SHADER: break; // handled in Pass 0
      case GPU_DECL: break;   // handled in Pass 0
      case GPU_GAMMA: {
        const r = (blob + h[a]) >>> 1, h16 = cachedH16;
        for (let k = 0; k < 256; k++) for (let c = 0; c < 3; c++) lutData[4 * k + c] = h16[r + 256 * c + k] >>> 8;
        device.queue.writeTexture({ texture: lut }, lutData, { bytesPerRow: 1024 }, [256, 1]);
        keep.gamma = lutData.slice();
        break;
      }
      case GPU_PRESENT: {
        const rt = res.get(h[a]), w = h[a + 1], th = h[a + 2];
        if (rt.clear) settle(rt);
        endPass();
        if (hudCount > 0 && skipHudZClear >= 0) {
          const ca = skipHudZClear + 1, cds = h[ca + 1] ? res.get(h[ca + 1]) : null;
          if (cds) cds.clear = f32[ca + 4];
        }
        presentSize(w, th);
        if (hudCount > 0 && cmdOff === presentOff) {
          const cmds = h.slice(hudStart, presentOff);
          pendingHud = { mid: false, cmds, f32: new Float32Array(cmds.buffer), r: curRingIdx, gen: ringGen[curRingIdx], vbuf, ibuf, ubind, gw: w, gh: th, count: hudCount };
          if (bench) bench.hudDraws += hudCount;
        }
        const swap = onePass && rt.w === w && rt.h === th;
        if (onePass) { for (const t of res.values()) if (t.stale) unstale(t); flushEnc(); }   // submitted before queueTex may destroy a source
        const spare = queueTex(w, th), q = swap ? rt.rec || queueRec(rt.tex, w, th, rt.view) : spare;
        q.hud = pendingHud; pendingHud = null;
        if (capture) q.frame = captureFrame();
        if (!swap) ensureEncoder().copyTextureToTexture({ texture: rt.tex }, { texture: q.tex }, [w, th]);
        flushEnc();
        if (swap) { rt.id = h[a]; setTargetRec(rt, spare); rt.stale = q; }
        q.mark = plain && !(tot?.[2] & 2) ? plainStep(h, s) : null;
        paceEnqueue(q);
        pk.present = 1;
        break;
      }
      case GPU_READ: read(h, a); break;
      case GPU_JTEX: await jtexPut(h[a], h[a + 1], h[a + 2], h[a + 3], h[a + 4] >>> 2); syncMemory(); h = M.HEAPU32; u8 = M.HEAPU8; f32 = cachedF32; break;
      default: fail(`unknown command ${op}`);
      }
    }
    } finally { passSingleDiscard = false; passDiscardDepth = false; }
    flushEnc();
    if (lost) throw new Error('device lost');   // the packet runs again on the rebuilt device
    if (inMid) { mid.busy = false; const t = capture && performance.now(); midStart(slot, start, end); pk.present = 1; if (capture) mid.t3 = +(performance.now() - t).toFixed(1); }
    for (const [f, id] of keep.dead.splice(0)) f(id);
  }
  // ---- BC7 (web/jtex.js) ----
  // A texture that came as a JPEG (k.jpg) is kept as that file alone, k.mips = [colour, alpha?]: a whole level is some 20 MB. Its blocks are made again
  // from it on a new device. So that no picture waits for that, its small levels (KEEP_BC pixels) stay as blocks too, in k.mips[2]. Textures that came as pixels are packed (packSome), and only those keep blocks.
  const KEEP_BC = 256;                        // larger levels go to keep.far at once
  let jtex = null, jtexIdle = 0, saving = 0;
  const saves = keep.saves = new Set();       // copies on their way back; blocks or an error sum
  const tool = () => { clearTimeout(jtexIdle); jtexIdle = setTimeout(() => jtex?.trim(), 2000); return jtex ||= createJtex(device); };
  // Finished blocks come back once: then(levels as rows of blocks without gaps, mean squared error of a texel's channel) runs with them mapped.
  const comeBack = (then, from) => Object.assign((buf, lv, end, count) => {
    saving += buf.size;
    const p = buf.mapAsync(GPUMapMode.READ).then(() => {
      if (lost) return;
      const mem = buf.getMappedRange(), data = lv.map(m => {
        const row = 4 * up4(m.w), d = new Uint8Array(mem, m.off, m.row * m.rows); if (row === m.row) return d;
        const x = new Uint8Array(row * m.rows); for (let y = 0; y < m.rows; y++) x.set(d.subarray(y * m.row, y * m.row + row), y * row); return x;
      });
      then(data, new Uint32Array(mem, end, 1)[0] / (4 * count));
    }).catch(e => { if (!lost && !/unmapped|destroyed|lost/i.test(e.message)) report('gpu.js: blocks not kept: ' + e.message); }).finally(() => { saving -= buf.size; buf.destroy(); saves.delete(p); });
    saves.add(p);
  }, { from });
  // Small levels in memory, large ones in the file.
  function keepBlocks(id, k, data) {
    data.forEach((d, l) => store(k, l, Math.max(1, k.w >> l), Math.max(1, k.h >> l), d, KEEP_BC));
    dirty.tex.add(id); checkKeepCap();
  }
  // A texture that arrives as JPEG coefficients (host/jtex.c Job at word j). A loss inside this packet: it runs again, so the job goes after it.
  const letGo = j => Atomics.store(M.HEAP32, j, 2);
  // WebGL 2: every picture of a packet is decoded at once, not one after another (run calls this before the first command).
  const ahead = new Map();
  function glAhead(w, h, j) {
    const H = M.HEAP32, file = at => ({ w, th: h, data: M.HEAPU8.slice(H[j + at] >>> 0, (H[j + at] >>> 0) + H[j + at + 1]) });
    const p = jpegPics({ mips: H[j + 7] ? [file(3), file(7)] : [file(3)] }); p.catch(() => {}); ahead.set(j, p);
  }
  async function jtexPut(id, w, h, levels, j) {
    const t0 = performance.now(); let H = M.HEAP32;
    while (Atomics.load(H, j) === 0) {
      const x = Atomics.waitAsync?.(H, j, 0);
      if (!x) await new Promise(ok => setTimeout(ok, 2));
      else if (x.async) await x.value;
      syncMemory(); H = M.HEAP32;             // ?grow=1: the job's blocks may lie in memory that was added while this waited
    }
    if (lost) throw new Error('device lost');
    pk.pipeMs += performance.now() - t0;
    syncMemory(); H = M.HEAP32;
    const t1 = performance.now(), file = at => ({ w, th: h, data: M.HEAPU8.slice(H[j + at] >>> 0, (H[j + at] >>> 0) + H[j + at + 1]) }), words = at => new Uint32Array(H.buffer, H[j + at] >>> 0, H[j + at + 1]);
    const k = { w, h, levels, jpg: true, mips: H[j + 7] ? [file(3), file(7)] : [file(3)] };
    free(id); forget(id); keep.tex.set(id, k); for (const m of k.mips) keep.bytes += m.data.length;
    k.pics = ahead.get(j) || null; ahead.delete(j);
    if (bcOn && H[j + 1]) {
      const tex = tool().put(H[j + 5] ? [words(1), words(5)] : [words(1)], levels, comeBack((data, err) => { if (params.get('texlog') === '3') report(`gpu.js: jpeg ${id} ${w}x${h} m${levels}${k.mips[1] ? ' alpha' : ''} ${(10 * Math.log10(65025 / Math.max(err, 1e-4))).toFixed(1)} dB`); if (keep.tex.get(id) !== k || !k.jpg || keep.over) return;
        const n = data.reduce((n, d) => n + d.length, 0), l = smallFrom(k), all = new Uint8Array(n); let o = 0; for (const d of data) { all.set(d, o); o += d.length; }
        k.mips[2] = { data: all, w: Math.max(1, w >> l), th: Math.max(1, h >> l) }; keep.bytes += n; dirty.tex.add(id);
        if (err > PACK_ERR) tooRough(id, k); checkKeepCap(); }, smallFrom(k)));
      res.set(id, { tex, view: tex.createView(), w, h, skip: 0, bc: true });
    } else if (navigator.gpu_js) await glPicture(id, k);
    else await fromFile(id, k);               // no BC after a loss, or no memory for the coefficients
    keep.dead.push([letGo, j]); checkKeepCap();
    pk.texKb += Math.round(w * h * 4 / 3 / 1024); pk.texMs += performance.now() - t1;
  }
  // WebGL 2: the browser decodes the JPEG on its own threads and the graphics card makes the mips. Before, the 2001 decoder, the mips and the
  // swap of red and blue ran on the CPU: 60% of a level load (tools/weak, 2026-12-27). Alpha comes from a second JPEG, so that one goes by pixels.
  async function glPicture(id, k) {
    let pics = null;
    try { pics = await (k.pics || jpegPics(k)); }
    catch (e) { report(`gpu.js: jpeg ${id} ${k.w}x${k.h} not decoded: ${e.message}`); }      // a flat grey, not a stop
    k.pics = null; if (lost) throw new Error('device lost');
    if (!pics) return asPixels(id, k, new Uint32Array(k.w * k.h).fill(0xff808080));
    if (pics[1]) { k.pics = pics; return asPixels(id, k, await pixels(k)); }
    glPut(id, k, pics[0]);
  }
  function glPut(id, k, pic) {
    makeTex(id, k.w, k.h, k.levels);
    device.queue.copyExternalImageToTexture({ source: pic }, { texture: res.get(id).tex, mips: k.levels > 1 }, [k.w, k.h]); pic.close();
  }
  // A kept JPEG by the browser's own decoder, on its threads (jpegPics), then the same shaders.
  async function fromFile(id, k) {
    const px = bcOn && !k.rough ? null : await pixels(k), pics = px ? null : await (k.pics || jpegPics(k)); k.pics = null;
    const same = () => !lost && keep.tex.get(id) === k && k.jpg && (!res.has(id) || res.get(id).small);
    if (same()) {
      const tex = px ? null : tool().put2(pics, k.levels), swap = () => {
        if (!same()) return tex?.destroy();
        const t = res.get(id); if (t) { flushEnc(); t.tex.destroy(); dropBinds(id); }
        if (px) asPixels(id, k, px); else res.set(id, { tex, view: tex.createView(), w: k.w, h: k.h, skip: 0, bc: true });
      };
      if (res.has(id)) toSwap(swap); else swap();      // drawn with its small levels until now: changed between two packets
    }
    for (const b of pics || []) b.close();
  }
  const smallFrom = k => { let l = 0; while (Math.max(k.w, k.h) >> l > KEEP_BC && l < k.levels - 1 && smallNext(k, l)) l++; return l; };
  function giveSmall(id, k) {                 // true: that is all of it
    const s = smallFrom(k), d = k.mips[2].data; let o = 0;
    makeTex(id, k.w >> s, k.h >> s, k.levels - s, bcOn); Object.assign(res.get(id), { skip: s, small: s > 0 || !!k.rough });
    for (let l = s; l < k.levels; l++) { const w = Math.max(1, k.w >> l), th = Math.max(1, k.h >> l), n = up4(w) * up4(th); putLevel(res.get(id), l - s, w, th, d.subarray(o, o + n), true); o += n; }
    return !res.get(id).small;
  }
  async function pixels(k) { const pics = await (k.pics || jpegPics(k)); k.pics = null; return jpegTexels(pics, k.w, k.h); }      // guest texels of a kept JPEG
  function asPixels(id, k, px, each) {        // the whole chain from the largest level
    makeTex(id, k.w, k.h, k.levels);
    for (let l = 0; l < k.levels; l++) {
      const w = Math.max(1, k.w >> l), h = Math.max(1, k.h >> l); if (l) px = halve(px, Math.max(1, k.w >> l - 1), Math.max(1, k.h >> l - 1));
      const d = new Uint8Array(px.buffer); putLevel(res.get(id), l, w, h, d, false); each?.(l, w, h, d);
    }
  }
  // A few pictures (11 of 411, mostly noise) lose too much as blocks: pixels for them.
  function tooRough(id, k) {
    if (keep.tex.get(id) !== k || !k.jpg) return; k.rough = true; dirty.tex.add(id);
    const p = pixels(k).then(px => toSwap(() => {
      const t = res.get(id); if (keep.tex.get(id) !== k || !k.jpg || !t || lost) return;
      flushEnc(); t.tex.destroy(); dropBinds(id); asPixels(id, k, px);
    })).catch(e => { if (!lost) report('gpu.js: JPEG texture not decoded: ' + e.message); }).finally(() => saves.delete(p));
    saves.add(p);
  }
  // ---- A seed's textures ----
  // A world from the server (web/born.js, /seed/<level>/) comes without its JPEG files and its largest levels: k.late says where they are in one more file,
  // { url, jpg: [[off, len] colour, alpha?] } or { url, far: [[level, w, h, off, len]...] }. They are drawn small (giveSmall) until a worker (web/gpu_worker.js
  // lateMain) has read them, in the file's order. A JPEG then takes the way of a normal load, coefficients and put(): the same bytes on the card.
  const seed = { on: [...keep.tex.values()].some(k => k.late), in: [], n: 0, all: 0, bytes: 0, busy: false, left: 0, t: 0, ws: [], step: 0, card: 0 };      // step, card: the longest time one packet gave to this, here and on the card (ms)
  const lateVis = new Set();                  // texture IDs visible in the current/first frame (visibility-first priority)
  const LATE_PX = 1 << 20;                    // texels a packet, or one texture
  const LATE_MS = 1.8;                        // sub-2ms wall-clock time-slice budget per packet
  function lateStart() {
    seed.on = false; seed.t = performance.now(); for (const w of keep.lateWs || []) w.terminate(); keep.lateWs = seed.ws;
    const by = new Map(); for (const [id, k] of keep.tex) if (k.late) (by.get(k.late.url) || by.set(k.late.url, []).get(k.late.url)).push({ id, w: k.w, h: k.h, levels: k.levels, parts: k.late.jpg || k.late.far.map(f => f.slice(3)), as: k.late.far ? '' : navigator.gpu_js && !k.late.jpg[1] ? 'pic' : bcOn && !k.rough ? 'words' : 'chain' });
    for (const [url, list] of by) {
      const w = globalThis.lateWorker?.(); if (!w) return report("gpu.js: a seed's textures stay small: no worker");
      seed.ws.push(w); seed.left++; seed.all += list.length;
      const end = why => { w.terminate(); seed.left--; if (why && !lost) report(`gpu.js: a seed's textures: ${list.filter(x => keep.tex.get(x.id)?.late).length} of ${list.length} stay small: ${why}`); };
      w.onerror = e => end(e.message);
      w.onmessage = ({ data: m }) => { if (lost) return w.terminate(); if (m.end !== undefined) return end(m.end); m.w = w; m.url = url; seed.in.push(m); nudge(); };
      w.postMessage({ type: 'late', url: new URL(url, env.pageUrl || location.href).href, list: list.sort((a, b) => a.parts[0][0] - b.parts[0][0]) });
    }
  }
  // Between packets: upload arrived seed textures up to LATE_PX and within LATE_MS (sub-2ms time-slice),
  // prioritizing textures visible in the current frame over off-screen ones, and waiting for the card between bursts.
  function lateStep(px = LATE_PX, budgetMs = LATE_MS) {
    const t = performance.now(), said = seed.n === seed.all;
    let did = 0;
    while (seed.in.length && px > 0 && !seed.busy) {
      if (did && performance.now() - t >= budgetMs) break;
      const idx = lateVis.size ? seed.in.findIndex(m => lateVis.has(m.id)) : -1;
      const m = idx > 0 ? seed.in.splice(idx, 1)[0] : seed.in.shift();
      px -= latePut(m);
      did++;
    }
    seed.step = Math.max(seed.step, performance.now() - t);
    if (did || !said && seed.n === seed.all) { seed.busy = true; (navigator.gpu_js ? Promise.resolve() : device.queue.onSubmittedWorkDone()).catch(() => {}).then(() => { seed.busy = false; seed.card = Math.max(seed.card, performance.now() - t); if (seed.in.length) nudge(); if (!said && seed.n === seed.all) report(`gpu.js: a seed's textures: all ${seed.n} whole, ${(seed.bytes / 1048576).toFixed(1)} MB, ${((performance.now() - seed.t) / 1000).toFixed(1)} s after the first picture; the longest took ${seed.step.toFixed(1)} ms here, ${seed.card.toFixed(1)} until the card was done`); }); }
  }
  function latePut({ id, url, w, parts, words, chain, pic }) {
    w.postMessage(0);                         // room for one more on its side
    const k = keep.tex.get(id), t = res.get(id), L = k?.late; seed.n++;
    if (L && L.url === url) {
      delete k.late; dirty.tex.add(id); for (const d of parts) seed.bytes += d.length;
      if (L.far) {
        const from = L.far[0][0], up = t?.skip > from; if (up) regrow(id, t, from);
        L.far.forEach(([l, w, th], i) => { if (up && l < t.skip) putLevel(res.get(id), l - from, w, th, parts[i], k.bc); if (!keep.over) store(k, l, w, th, parts[i], k.bc ? KEEP_BC : keep.side); });
        if (up && !k.bc) for (let l = 0; l < k.levels; l++) if (k.mips[l] || k.far?.[l]) written(id, k, l);
      } else {
        if (!keep.over) parts.forEach((data, i) => { k.mips[i] = { data, w: k.w, th: k.h }; keep.bytes += data.length; });
        flushEnc(); t?.tex.destroy(); dropBinds(id);
        if (words) { const tex = tool().put(words, k.levels); res.set(id, { tex, view: tex.createView(), w: k.w, h: k.h, skip: 0, bc: true }); }
        else if (pic) { glPut(id, k, pic); }
        else { makeTex(id, k.w, k.h, k.levels); chain.forEach((d, l) => putLevel(res.get(id), l, Math.max(1, k.w >> l), Math.max(1, k.h >> l), d, false)); }
      }
      checkKeepCap();
    }
    return L ? k.w * k.h * (words || pic ? 1 : 4) : 0;
  }
  // The game writes to one that is still small: its whole picture first. false: it did not come.
  async function lateNow(k) {
    if (seed.on) lateStart();
    for (const e = performance.now() + 15000; k.late && seed.left + seed.in.length && !lost && performance.now() < e;) { while (seed.in.length && k.late) latePut(seed.in.shift()); if (k.late) await new Promise(ok => setTimeout(ok, 4)); }
    return !k.late;
  }
  function fromSmall(k) {                      // its small levels at full size
    const s = smallFrom(k), w = k.w >> s, px = new Uint32Array(bc7Pixels(k.mips[2].data.slice(0, up4(w) * up4(k.h >> s)), w, k.h >> s).buffer), o = new Uint32Array(k.w * k.h);
    for (let y = 0, i = 0; y < k.h; y++) for (let x = 0; x < k.w; x++) o[i++] = px[(y >> s) * w + (x >> s)];
    return o;
  }
  // Textures that came as pixels (a scaled picture, one of the game's own files) are packed as soon as their whole chain is there; until the blocks are
  // back their texels stay in memory (k.hold), not in the file. One that is written again after that becomes pixels for good. The encoder measures its own error: over PACK_ERR (a squared step of 0..255 per channel) the texture stays as it is.
  const PACK_SIDE = 128, PACK_ERR = 65025 / 10 ** (+(params.get('packdb') || 38) / 10), packing = new Set(), packed = [];
  const nudge = () => { if (shared) Atomics.notify(M.HEAP32, box + B_SEQ); }, toSwap = f => { packed.push(f); nudge(); };      // the loop may sleep until the game's next packet, and at the gate none comes
  const packable = k => bcOn && !k.raw && !k.jpg && k.levels > 1 && Math.max(k.w, k.h) >= PACK_SIDE && !((k.w | k.h) & 3) && !keep.over;
  function written(id, k, l) {
    k.wrote = (k.wrote || 0) + 1; if (!packable(k)) return;
    (k.seen ||= new Set()).add(l); if (k.seen.size === k.levels) packing.add(id); else packing.delete(id);
  }
  const letHold = k => { if (!k.hold) return; k.hold = false; checkKeepCap(); k.mips.forEach((m, l) => { if (m && l < k.levels - 1 && Math.max(m.w, m.th) > keep.side && toFar(k, l, m.w, m.th, m.data)) { keep.bytes -= m.data.length; k.mips[l] = null; } }); };
  function packSome(bytes) {                  // between packets, when no picture of ?mid=1 needs the texture
    for (const f of packed.splice(0)) f();
    for (const id of packing) {
      if (bytes <= 0 || saving > 96 << 20) return;
      packing.delete(id);
      const k = keep.tex.get(id), t = res.get(id); if (!k?.seen || k.bc || !t || t.bc || t.skip || k.seen.size !== k.levels || lost) continue;
      flushEnc(); bytes -= 6 * k.w * k.h;
      const wrote = k.wrote, tex = tool().pack(t.tex, comeBack((data, err) => {
        if (params.get('texlog') === '3') packCheck(id, k, data[0], err);
        if (err > PACK_ERR) { tex.destroy(); if (k.wrote === wrote) { k.raw = true; dirty.tex.add(id); letHold(k); } return; }
        data = data.map(d => d.slice());
        toSwap(() => {
          if (keep.tex.get(id) !== k || k.wrote !== wrote || res.get(id) !== t || lost) return tex.destroy();      // gone or written meanwhile
          for (const m of k.mips) if (m) keep.bytes -= m.data.length; for (const f of k.far || []) if (f) keep.far?.free(f);
          k.mips = []; k.far = undefined; k.bc = true; k.hold = false; keepBlocks(id, k, data);
          flushEnc(); t.tex.destroy(); dropBinds(id);
          res.set(id, { tex, view: tex.createView(), w: k.w, h: k.h, skip: 0, bc: true });
        });
      }, 0));
    }
  }
  // ?texidle=<packets>: a JPEG texture no packet named for so long keeps only its small levels (KEEP_BC) on the GPU. The first packet that names it
  // draws those and asks for the whole picture (bring), which takes their place between two packets: no picture waits.
  // On by default on mobile/nonDesktop or with 4 GB or less, 0 = off. Why: part1_level1 holds 527 MB of blocks and a view names 135 (2026-12-25).
  const IDLE = +(params.get('texidle') ?? (nonDesktop || (globalThis.navigator?.deviceMemory || 8) <= 4 || /Firefox/.test(ua) ? 300 : 0)) || 0, idleSaid = { out: 0, back: 0 }; let pktN = 0;
  function dropIdle() {
    if (!IDLE || !bcOn || pktN & 15) return; let n = 16;
    for (const [id, t] of res) {
      const k = keep.tex.get(id); if (!k?.jpg || !k.mips[2] || k.rough || !t.bc || t.small || t.skip) continue;
      t.named ??= pktN; if (pktN - t.named < IDLE) continue;
      if (smallFrom(k) === 0) { t.named = Infinity; continue; }
      flushEnc(); t.tex.destroy(); dropBinds(id); giveSmall(id, k); idleSaid.out++; if (!--n) break;
    }
    if (!(pktN & 511)) report(`gpu.js: textures without use: ${idleSaid.out} made small, ${idleSaid.back} came back`);
  }
  function named(id) {
    const t = res.get(id); if (!t) return; if (t.named !== Infinity) t.named = pktN;
    if (t.small && !coming.has(id) && !keep.tex.get(id)?.rough && !keep.tex.get(id)?.late) { idleSaid.back++; bring(id); }
  }
  function packCheck(id, k, data, err) {           // ?texlog=3: the packed picture against its texels; colour as it is seen, times alpha
    const f = k.far?.[0], a = k.mips[0]?.data || (f ? keep.far.get(f[2], f[3]) : null); if (!a) return;
    const b = bc7Pixels(data, k.w, k.h); let ec = 0, ea = 0, lost0 = 0, clear = 0, worst = 0;
    for (let i = 0; i < b.length; i += 4) { const p = a[i + 3], q = b[i + 3]; ea += (p - q) ** 2; if (!p) { clear++; if (q) lost0++; } for (let c = 0; c < 3; c++) { const d = (a[i + c] * p - b[i + c] * q) / 255; ec += d * d; worst = Math.max(worst, Math.abs(d)); } }
    const n = b.length / 4, db = e => +(10 * Math.log10(65025 / Math.max(e, 1e-4))).toFixed(1);
    report(`gpu.js: packed ${id} (gpu says ${db(err)}) ${k.w}x${k.h} m${k.levels}: seen colour ${db(ec / n / 3)} dB, alpha ${db(ea / n)} dB, worst ${worst.toFixed(0)}, clear texels ${(100 * clear / n).toFixed(1)}%, no longer clear ${lost0}`);
  }
  async function blocks(t, l, w, th) {        // of a texture nothing is kept of (keep.over)
    const n = 4 * up4(w), row = n + 255 & ~255, rows = up4(th) / 4, buf = device.createBuffer({ size: row * rows, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), e = device.createCommandEncoder(), x = new Uint8Array(n * rows);
    e.copyTextureToBuffer({ texture: t.tex, mipLevel: l }, { buffer: buf, bytesPerRow: row }, [up4(w), up4(th)]); device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ); const s = new Uint8Array(buf.getMappedRange());
    for (let y = 0; y < rows; y++) x.set(s.subarray(y * row, y * row + n), y * n);
    buf.destroy(); return x;
  }
  // Pixels again, for a texture the game writes to after all.
  async function unpack(id) {
    const k = keep.tex.get(id); if (thin.has(id)) fill(id);
    const none = k.late && !await lateNow(k); if (none) delete k.late;
    const t = res.get(id), old = [], px = k.jpg && k.mips.length ? none ? fromSmall(k) : await pixels(k) : null, was = k.mips, jpg = k.jpg;
    if (!px) for (let l = 0; l < k.levels; l++) { const w = Math.max(1, k.w >> l), th = Math.max(1, k.h >> l), f = k.far?.[l]; old.push(bc7Pixels(!jpg && k.mips[l]?.data || (f ? keep.far.get(f[2], f[3]) : await blocks(t, l, w, th)), w, th)); }
    if (lost) throw new Error('device lost');
    for (const m of was) if (m) keep.bytes -= m.data.length; for (const f of k.far || []) if (f) keep.far.free(f);
    flushEnc(); t.tex.destroy(); dropBinds(id);
    Object.assign(k, { bc: false, jpg: false, rough: false, raw: true, mips: [], far: undefined });
    const keepIt = (l, w, th, d) => { if (!keep.over) store(k, l, w, th, d, keep.side); };
    if (px) asPixels(id, k, px, keepIt);
    else { makeTex(id, k.w, k.h, k.levels); old.forEach((d, l) => { const w = Math.max(1, k.w >> l), th = Math.max(1, k.h >> l); putLevel(res.get(id), l, w, th, d, false); keepIt(l, w, th, d); }); }
    dirty.tex.add(id); checkKeepCap();
  }
  function free(id) {
    const t = res.get(id);
    if (t) {
      if (t.used === passState.encN || t === passState.rt || t === passState.ds) flushEnc();
      t.tex.destroy(); t.ms?.destroy();
      res.delete(id);
    }
    dropBinds(id);
  }
  function dropBinds(id) {   // bind groups that hold this texture's view
    bindGen++;
    const ks = texBinds.get(id);
    if (ks) {
      texBinds.delete(id);
      for (const key of ks) {
        const entry = bindCache.get(key);
        bindCache.delete(key);
        if (!entry) continue;
        for (const peer of entry.tids) {
          if (peer === id) continue;
          const ps = texBinds.get(peer);
          if (ps) { ps.delete(key); if (!ps.size) texBinds.delete(peer); }
        }
      }
    }
  }
  function freeBuf(id) {
    const rb = bufs.get(id);
    if (!rb) return;
    if (rb.used === passState.encN || passState.curVb === rb.buf || passState.curIb === rb.buf) flushEnc();
    rb.buf.destroy(); bindGen++;
    bufs.delete(id);
  }
  function read(h, a) { readBack({ id: h[a], level: h[a + 1], w: h[a + 2], th: h[a + 3], dst: h[a + 4], pkt: keep.pkt }); }
  function readBack(r) {
    const t = res.get(r.id), { w, th, dst } = r;
    if (t.clear) settle(t);
    if (t.stale) unstale(t);
    if (thin.has(r.id)) { fill(r.id); return readBack(r); }
    endPass();
    // A level a rebuilt texture does not have (t.skip): the first one it has, enlarged.
    const f = t.skip > r.level ? t.skip - r.level : 0, sw = f ? t.w : w, sh = f ? t.h : th;
    const row = (4 * (t.bc ? up4(sw) : sw) + 255) & ~255, rows = t.bc ? up4(sh) / 4 : sh;
    pk.reads++;
    readsInFlight++;
    keep.reads.add(r);
    const buf = device.createBuffer({ size: row * rows, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    ensureEncoder().copyTextureToBuffer({ texture: t.tex, mipLevel: f ? 0 : r.level - (t.skip || 0) }, { buffer: buf, bytesPerRow: row }, t.bc ? [up4(sw), up4(sh)] : [sw, sh]);
    flushEnc();
    buf.mapAsync(GPUMapMode.READ).then(() => {
      syncMemory();
      let src = new Uint8Array(buf.getMappedRange()), step = row;
      if (t.bc) {
        step = 4 * sw; const n = 4 * up4(sw), x = new Uint8Array(n * rows); for (let y = 0; y < rows; y++) x.set(src.subarray(y * row, y * row + n), y * n);
        src = bc7Pixels(x, sw, sh);
      } else if (rgba) { const px = new Uint32Array(src.buffer, src.byteOffset, src.length >>> 2); swapRB(px, px, px.length); }
      if (f) {
        const px = new Uint32Array(src.buffer, src.byteOffset, src.length >>> 2), out = new Uint32Array(w);
        for (let y = 0; y < th; y++) {
          const from = Math.min(y >> f, sh - 1) * (step >> 2);
          for (let x = 0; x < w; x++) out[x] = px[from + Math.min(x >> f, sw - 1)];
          M.HEAPU8.set(new Uint8Array(out.buffer), dst + y * 4 * w);
        }
      } else for (let y = 0; y < th; y++) M.HEAPU8.set(src.subarray(y * step, y * step + 4 * w), dst + y * 4 * w);
    }).catch(async e => {
      await Promise.race([device.lost, new Promise(ok => setTimeout(ok, 200))]);
      if (!lost) report('STOP gpu.js: read failed: ' + e.message);
      return superseded;                         // the rebuilt device answers this read
    }).then(later => {
      readsInFlight--;
      buf.destroy();
      if (later || !keep.reads.delete(r)) return;
      Atomics.add(M.HEAP32, box + B_READS, 1);
      wake(B_READS);
    });
  }

  // ---- the page's / worker's loop ---------------------------------------------------------------------
  const directKick = inWorker && !shared;
  if (directKick) M.rnKick = kick;
  const canSyncWait = inWorker && shared && typeof Atomics.wait === 'function';
  const ch = new MessageChannel(), yields = [];
  ch.port1.onmessage = () => yields.shift()?.();
  const yieldTask = () => new Promise(f => { yields.push(f); ch.port2.postMessage(0); });
  async function pump() {
    let task = performance.now();
    for (;;) {
      syncMemory();
      const h = M.HEAP32, seq = Atomics.load(h, box + B_SEQ), done = Atomics.load(h, box + B_DONE);
      if (lost) {
        if (superseded || drainOn()) return;
        if (done !== seq) { Atomics.store(h, box + B_DONE, seq); wake(B_DONE); }
        return;
      }
      if (done !== seq) {
        if (mid && !mid.came) mid.came = performance.now();
        const wait = midReady();                 // ?mid=1: the pictures up to the last packet come first
        if (wait) { await wait; continue; }
        if (packed.length) packSome(0);
        if (seed.on && !paceState.firstFrame) lateStart(); if (seed.in.length) lateStep();
        if (!owed) dropIdle();
        if (owed && !paceState.firstFrame) { if (owed.size()) owed.some(4 << 20); else { owed = null; checkKeepCap(); } } else if (packing.size || packed.length) packSome(64 << 20);      // here no picture of ?mid=1 still needs a texture it replaces
        const t = performance.now();
        if (keep.tl && woken) keep.gate = done; else if (keep.gate !== done) redone = true;
        keep.pkt = done; if (keep.tl?.length < 12) { let n = 0; const w = M.HEAPU32, s = box + B_SLOT + (done % GPU_SLOTS) * B_SLOTN; for (let i = w[s] >>> 2, e = i + w[s + 1]; i < e; i += 1 + (w[i] >>> 8)) n += (w[i] & 255) === GPU_DRAW; mk(`packet of ${n} draws`); }
        await run(done % GPU_SLOTS);
        const runMs = performance.now() - t;
        if (bench && pk.present) {
          bench.f++; bench.passes += pk.passes; bench.clears += pk.clears; bench.draws += pk.draws; bench.runMs += runMs;
          if (bench.f >= 120) {
            const n = bench.f;
            report(`gpubench: passes=${(bench.passes / n).toFixed(2)} clears=${(bench.clears / n).toFixed(2)} inPassClears=${(bench.inPassClears / n).toFixed(2)} discMs=${(bench.discMs / n).toFixed(2)} discDs=${(bench.discDs / n).toFixed(2)} hudSplit=${(bench.hudDraws / n).toFixed(1)} draws=${(bench.draws / n).toFixed(1)} runMs=${(bench.runMs / n).toFixed(2)} shaders=${shaders.size} wgslKB=${(totalWgslBytes / 1024).toFixed(1)} pipes=${pipes.size} AA=${AA} hud=${hudSplitOn ? 1 : 0}`);
            for (const k in bench) bench[k] = 0;
          }
        }
        if (capture && mid?.why) Object.assign(mid.why, { run: +runMs.toFixed(1), came: +(t - mid.end).toFixed(1), step: mid.step, pipe: +pk.pipeMs.toFixed(1), tex: +pk.texMs.toFixed(1), kb: Math.round(pk.kb), texKb: Math.round(pk.texKb), end: mid.t3 });
        if (onPacket) {
          onPacket(pk, t + (env.timeOriginDelta || 0), runMs);
          for (const k in pk) pk[k] = 0;
        }
        Atomics.store(M.HEAP32, box + B_DONE, done + 1);
        wake(B_DONE);
        if (performance.now() - task > 8) { await yieldTask(); task = performance.now(); }
        continue;
      }
      if (packed.length && !mid?.live) packSome(0);
      if (seed.on && !paceState.firstFrame) lateStart(); if (seed.in.length && !mid?.live) lateStep();
      if (!redone && !lost) await redraw(seq);
      if (owed && !paceState.firstFrame && !lost && !mid?.live) { if (owed.size()) owed.some(8 << 20); else { owed = null; checkKeepCap(); } if (!owed?.idle()) { await yieldTask(); task = performance.now(); continue; } }
      const asyncBusy = readsInFlight > 0 || saves.size > 0 || !!owed || paceState.shownQ.length > 0 || pipeWait.size > 0 || !!mid?.live;
      if (canSyncWait && !asyncBusy) {
        if (ringSpin(h, box, seq)) continue;
        const w = ringWait(h, box, seq, 4);
        if (w === 'timed-out') { await yieldTask(); task = performance.now(); }
        continue;
      }
      if (shared && Atomics.waitAsync) {
        if (await ringWaitAsync(h, box, seq)) task = performance.now();
        continue;
      }
      if (canSyncWait) {
        ringWait(h, box, seq, 1);
        await yieldTask(); task = performance.now();
        continue;
      }
      if (directKick) {
        // gpu_submit only calls the wake hook while the consumer advertises that it is waiting.
        Atomics.store(h, box + B_R_WAIT, 1);
        await new Promise(ok => { wakePump = ok; });
        Atomics.store(M.HEAP32, box + B_R_WAIT, 0);
      } else await new Promise(ok => setTimeout(ok, 4));
      task = performance.now();
    }
  }
  // No device any more, but the game must reach its autosave: every packet is done unread, every Present shown, every GPU_READ answered
  // (its pixels stay as they were: only the save's thumbnail reads any). DRAIN_MS, then the game stands still as after any stop.
  const DRAIN_MS = 6000;
  let drainEnd = 0;
  async function drain() {
    for (const _ of paceState.shownQ.splice(0)) shown();
    await running;
    if (keep.reads.size) { Atomics.add(M.HEAP32, box + B_READS, keep.reads.size); keep.reads.clear(); wake(B_READS); }   // no device came back for them
    drainEnd = Math.max(drainEnd, performance.now() + DRAIN_MS);   // drainFor() may have come first
    const timer = setInterval(() => {
      syncMemory();
      const h = M.HEAP32, u = M.HEAPU32, seq = Atomics.load(h, box + B_SEQ);
      let done = Atomics.load(h, box + B_DONE), reads = 0;
      for (; done !== seq; done = (done + 1) | 0) {
        const s = box + B_SLOT + ((done >>> 0) % GPU_SLOTS) * B_SLOTN, start = u[s] >>> 2, stop = start + u[s + 1];
        for (let k = start; k < stop; k += 1 + (u[k] >>> 8)) if ((u[k] & 255) === GPU_READ) reads++;
      }
      if (reads) { Atomics.add(h, box + B_READS, reads); wake(B_READS); }
      Atomics.store(h, box + B_DONE, seq); wake(B_DONE);
      Atomics.store(h, box + B_SHOWN, Atomics.load(h, box + B_PRESENTS)); wake(B_SHOWN);
      if (performance.now() > drainEnd) clearInterval(timer);
    }, 8);
  }
  // A rebuilt device: replay textures, static buffers, shaders and gamma before resuming packets.
  if (keep.gamma) { lutData.set(keep.gamma); device.queue.writeTexture({ texture: lut }, lutData, { bytesPerRow: 1024 }, [256, 1]); }
  let coarse = 0;
  keep.dead.length = 0;
  // A woken world (keep.first): what its last pictures drew goes up now; the rest after the first picture, or when something names it.
  const lateTex = new Set(), lateBuf = new Set();
  filled.t = performance.now();
  function giveTex(id, k) {
    const skip = firstKept(k);
    makeTex(id, Math.max(1, k.w >> skip), Math.max(1, k.h >> skip), k.levels - skip, bcOn && k.bc);
    res.get(id).skip = skip; if (skip) { if (keep.far && k.far && !Array.from({ length: skip }, (_, l) => k.far[l]).includes(undefined) && !k.far.slice(0, skip).includes(null)) thin.add(id); else if (!k.late) coarse++; }
    k.mips.forEach((m, level) => m && putLevel(res.get(id), level - skip, m.w, m.th, m.data, k.bc));
    if (k.far) for (let l = skip; l < k.levels; l++) if (k.far[l] && !k.mips[l]) putLevel(res.get(id), l - skip, k.far[l][0], k.far[l][1], keep.far.get(k.far[l][2], k.far[l][3]), k.bc);      // the file was full for the level above it
    if (k.hold && !bcOn) letHold(k);
    if (bcOn && !k.bc && !skip && !k.raw && k.levels > 1) for (let l = 0; l < k.levels; l++) if (k.mips[l] || k.far?.[l]) written(id, k, l);
  }
  function giveBuf(id, kb) {
    makeBuf(id, kb.size, kb.isIdx);
    device.queue.writeBuffer(bufs.get(id).buf, 0, kb.data);
  }
  // JPEGs come back beside the game: what a packet draws first (run waits for it), then the others, LATE_JPG at a time.
  const LATE_JPG = 8, coming = new Map();
  function bring(id) {
    let p = coming.get(id); if (p) return p;
    p = fromFile(id, keep.tex.get(id)).catch(e => { if (!lost) report('STOP gpu.js: JPEG texture not decoded: ' + e.message); }).then(() => { coming.delete(id); lateTex.delete(id); bringMore(); });
    coming.set(id, p); return p;
  }
  function bringMore() { if (lost) return; for (const id of lateTex) { if (coming.size >= LATE_JPG) return; if (!coming.has(id) && keep.tex.get(id)?.jpg) bring(id); } }
  const woken = !!keep.first, side = Math.max(canvas.width, canvas.height) > 1500 ? 2048 : 1024;      // what the screen can show
  const giveNow = id => { if (lateTex.has(id)) { const k = keep.tex.get(id); if (k?.jpg) return bring(id); lateTex.delete(id); if (k) giveTex(id, k); if (woken && paceState.firstFrame && thin.has(id)) fill(id, side); } if (lateBuf.delete(id)) giveBuf(id, keep.bufs.get(id)); };
  const order = keep.first ? [...keep.tex].sort((a, b) => keep.first.tex.has(b[0]) - keep.first.tex.has(a[0])) : keep.tex;      // what was on the screen first
  for (const [id, k] of order) if (k.target) makeTarget(id, k.w, k.h, k.depth); else if (k.late?.jpg) giveSmall(id, k); else if (k.jpg) { if (k.mips[2] ? !giveSmall(id, k) : true) { lateTex.add(id); if (!k.mips[2] && keep.first?.tex.has(id)) bring(id); } } else if (keep.first && !keep.first.tex.has(id)) lateTex.add(id); else giveTex(id, k);
  for (const [id, kb] of keep.bufs) if (keep.first && !keep.first.bufs.has(id)) lateBuf.add(id); else giveBuf(id, kb);
  if (keep.first) { mk(`${thin.size} without their largest levels`); for (const id of [...thin]) fill(id, side); mk(`up to ${side} px, ${filled.bytes >> 20} MB`); }      // the picture that stands at the gate is sharp; the rest while it stands
  if (keep.first?.tex) for (const id of keep.first.tex) lateVis.add(id);
  keep.first = null;
  owed = { size: () => lateTex.size + lateBuf.size + thin.size, idle: () => (coming.size >= LATE_JPG || lateTex.size === coming.size) && !lateBuf.size && !thin.size, now: giveNow, drop: id => lateTex.delete(id), some(bytes, budgetMs = LATE_MS) {
    const t = performance.now();
    let did = 0;
    bringMore();
    for (const id of thin) { if (bytes <= 0 || (did && performance.now() - t >= budgetMs)) return; bytes -= fill(id); did++; }
    for (const id of lateBuf) { if (bytes <= 0 || (did && performance.now() - t >= budgetMs)) return; bytes -= keep.bufs.get(id).data.length; giveNow(id); did++; }
    for (const id of lateTex) { if (keep.tex.get(id)?.jpg) continue; if (bytes <= 0 || (did && performance.now() - t >= budgetMs)) return; for (const m of keep.tex.get(id).mips) if (m) bytes -= m.data.length; giveNow(id); did++; }
  } };
  for (const [id, x] of keep.shaders) shaders.set(id, { id, ...x, isPosT: x.isPosT ?? x.inputs.some(v => v && ((v >>> 8) & 255) === 9), module: null, swz: new Map() });
  // Its pipelines too, all at once and finished before the first packet: one that is missing leaves its draws out of the picture.
  for (const [key, [hasDepth, ...s]] of [...keep.pipes]) { s[D_IB_FMT] = s[D_TEX]; startPipeAsync(s, 0, hasDepth, key); }
  mk(`${keep.tex.size - lateTex.size} of ${keep.tex.size} textures, ${pipeWait.size} pipelines sent`);
  while (pipeWait.size) await Promise.allSettled([...pipeWait.values()]);
  mk('pipelines');
  if (seed.on && bcOn) tool();                // its shaders are compiled while the world is on its way, not in the first second of play
  if (env.go) { await env.go; syncMemory(); abi(); mk('engine there'); }
  if (coarse) report(`gpu.js: ${coarse} of ${keep.tex.size} textures back without their largest levels (kept up to ${keep.side} px)`);
  // Reads the lost device never answered; those of the packet that runs again come with it.
  const again = Atomics.load(M.HEAP32, box + B_DONE);
  for (const r of [...keep.reads]) { keep.reads.delete(r); if (r.pkt !== again && res.has(r.id)) readBack(r); }
  if (!ready) {
    if (lost) throw new Error('device lost again during the rebuild');
    ready = true;
  }
  // ?texlog=1: what the textures take on the GPU, when it changes. ?texlog=2: by size too.
  let texSaid = ''; const texlog = +params.get('texlog') ? setInterval(() => {
    if (lost) return clearInterval(texlog);
    const n = { bc7: [0, 0], rgba: [0, 0], target: [0, 0] }, by = new Map();
    for (const [id, t] of res) {
      let b = 0; const l = t.tex.mipLevelCount; for (let i = 0; i < l; i++) { const w = Math.max(1, t.tex.width >> i), h = Math.max(1, t.tex.height >> i); b += t.bc ? up4(w) * up4(h) : 4 * w * h; }
      const kind = t.bc ? 'bc7' : keep.tex.get(id)?.target ? 'target' : 'rgba'; n[kind][0]++; n[kind][1] += b;
      const k = `${kind} ${t.tex.width}x${t.tex.height} m${l}${keep.tex.get(id)?.raw ? ' raw' : ''}`, x = by.get(k) || [0, 0]; x[0]++; x[1] += b; by.set(k, x);
    }
    const mb = b => (b / 1048576).toFixed(1), s = Object.entries(n).map(([k, [c, b]]) => `${k} ${mb(b)} MB in ${c}`).join(', ') + `, kept ${mb(keep.bytes)} MB, late ${lateTex.size}`;
    if (s === texSaid) return; texSaid = s; report(`gpu.js: textures ${mb(n.bc7[1] + n.rgba[1])} MB: ${s}`);
    if (params.get('texlog') === '2') report('gpu.js: by size: ' + [...by].sort((a, b) => b[1][1] - a[1][1]).slice(0, 24).map(([k, [c, b]]) => `${k} x${c} = ${mb(b)}`).join(' | '));
  }, 2000) : 0;
  running = pump().catch(e => {
    if (lost && (superseded || drainOn())) return;           // the packet cut by the loss: the rebuilt device runs it again
    const h = M.HEAP32, seq = Atomics.load(h, box + B_SEQ), done = Atomics.load(h, box + B_DONE);
    if (done !== seq) { Atomics.store(h, box + B_DONE, seq); wake(B_DONE); }
    report('STOP ' + (e?.message || e) + '\n' + (e?.stack || ''));
  });
  const handle = {
    lose() { device.destroy(); },              // ?gpulose=1
    // What the last pictures drew (web/born.js). Those of ?mid=1 are bundles recorded once and set no t.used: their packet's own commands tell.
    recent: rec = () => {
      const f = m => new Set([...m].filter(([, t]) => t.used > passState.encN - 40).map(([id]) => id)), x = f(res), b = f(bufs), u = mid?.gpu && mid.cmd?.u;
      if (u) for (let i = mid.start; i < mid.stop; i += 1 + (u[i] >>> 8)) if ((u[i] & 255) === GPU_DRAW) { for (let k = 0; k < GPU_STAGES; k++) x.add(u[i + 1 + D_TEX + D_TEXN * k]); b.add(u[i + 1 + D_VB_ID]).add(u[i + 1 + D_IB_ID]); }
      return { tex: [...x].filter(id => res.has(id)), bufs: [...b].filter(id => bufs.has(id)) };
    },
    drainFor(ms) { drainEnd = performance.now() + ms; },   // web/resume.js: a scene must end before the game can save
    setViewport(w, h, dpr) { env.cssW = w; env.cssH = h; if (dpr) env.dpr = dpr; canvasW = w; canvasH = h; if (dpr) curDpr = dpr; resizeScreen(); screenDirty = true; },
    setHidden(h) { env.hidden = isHidden = !!h; if (!isHidden && visibleResolve) { const r = visibleResolve; visibleResolve = null; r(); } },
  };
  env.onHandle?.(handle);                      // a rebuild replaces the handle: size, visibility and lose() must reach the live device
  return handle;
}

// WGSL port: https://github.com/firdawolf/AMD-FSR1-wgpu-shader
/*
MIT License

Copyright (c) 2022 firdawolf

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
//
// Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files(the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and / or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions :
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
function fsrShaders(sharp, withLut) {
  return { easu: `
    fn min3(a:vec3<f32>,b:vec3<f32>,c:vec3<f32>)->vec3<f32>{
      return min(a, min(b,c));
    }
    fn max3(a:vec3<f32>,b:vec3<f32>,c:vec3<f32>)->vec3<f32>{
      return max(a, max(b,c));
    }
    struct FsrTap{
      aC:vec3<f32>,
      aW:f32,
    }
    struct FsrSet{
      dir:vec2<f32>,
      len:f32,
    }
    fn saturate(num:f32)->f32{
      let a : f32 = 0.0;
      let b:f32 = 1.0;
      return clamp(num,0.0,1.0);
    }
    fn matchSet(pp:vec2<f32>,biS:bool, biT:bool, biU:bool, biV:bool) -> f32{
      if(biS){
        return (1.0 - pp.x) * (1.0 - pp.y);
      }
      else if(biT){
        return pp.x * (1.0 - pp.y);
      }
      else if(biU){
        return (1.0 - pp.x) * pp.y;
      }
      else if(biV){
        return pp.x * pp.y;
      }
      else{
        return 0.0;
      }
    }
    fn FsrEasuTap(
    fsr:FsrTap,
    off:vec2<f32>,
    dir:vec2<f32>,
    len:vec2<f32>,
    lob:f32,
    clp:f32,
    c:vec3<f32>
    )-> FsrTap {
      var fsr1 : FsrTap = fsr;
      var aC : vec3<f32> = fsr1.aC;
      var aW : f32 = fsr1.aW;
      var v : vec2<f32> = vec2<f32>(0.0);
      v.x = (off.x * (dir.x)) + (off.y * dir.y);
      v.y = (off.x * (-dir.y)) + (off.y * dir.x);
      v = v * len;
      var d2 : f32 = v.x * v.x + v.y * v.y;
      d2 = min(d2, clp);
      var wB : f32 = 2.0 / 5.0 * d2 - 1.0;
      var wA : f32 = lob * d2 - 1.0;
      wB = wB * wB;
      wA = wA * wA;
      wB = 25.0 / 16.0 * wB - (25.0 / 16.0 - 1.0);
      var w : f32 = wB * wA;
      aC = aC + c * w;
      aW = aW + w;
      fsr1.aC = aC;
      fsr1.aW = aW;
      return fsr1;
    }
    fn FsrEasuSet(
    fsr : FsrSet,
    pp:vec2<f32>,
    biS:bool, biT:bool, biU:bool, biV:bool,
    lA:f32, lB:f32, lC:f32, lD:f32, lE:f32) -> FsrSet{
      var fsr1 : FsrSet = fsr;
      var dir : vec2<f32> = fsr1.dir;
      var len : f32 = fsr1.len;
      var w : f32 = 0.0;
      w = matchSet(pp,biS,biT,biU,biV);
      var dc:f32 = lD - lC;
      var cb:f32 = lC - lB;
      var lenX:f32 = max(abs(dc), abs(cb));
      lenX = 1.0 / max(lenX, 1e-8);
      var dirX :f32 = lD - lB;
      dir.x = dir.x + (dirX * w);
      lenX = saturate(abs(dirX) * lenX);
      lenX = lenX * lenX;
      len = len + (lenX * w);
      var ec :f32 = lE - lC;
      var ca : f32 = lC - lA;
      var lenY :f32 = max(abs(ec), abs(ca));
      lenY = 1.0 / max(lenY, 1e-8);
      var dirY:f32 = lE - lA;
      dir.y = dir.y + (dirY * w);
      lenY = saturate(abs(dirY) * lenY);
      lenY = lenY * lenY;
      len = len + (lenY * w);
      fsr1.dir = dir;
      fsr1.len = len;
      return fsr1;
    }
    fn gather_red_components(c: vec2<f32>) -> vec4<f32> { return textureGather(0,input,sam,c); }
    fn gather_green_components(c: vec2<f32>) -> vec4<f32> { return textureGather(1,input,sam,c); }
    fn gather_blue_components(c: vec2<f32>) -> vec4<f32> { return textureGather(2,input,sam,c); }
    @fragment
    fn fs(@builtin(position) p: vec4f) -> @location(0) vec4<f32>{
      var inputSize : vec2<f32>;
      inputSize.x = f32(textureDimensions(input).x);
      inputSize.y = f32(textureDimensions(input).y);
      var dstSize : vec2<f32>;
      dstSize.x = outputSize.x;
      dstSize.y = outputSize.y;
      var pp:vec2<f32> = (floor(p.xy) + 0.5) / dstSize * inputSize - 0.5;
      var fp : vec2<f32> = floor(pp);
      pp = pp - fp;
      var p0 :vec2<f32> = fp + vec2<f32>(1.0, -1.0);
      var p1 : vec2<f32> = p0 + vec2<f32>(-1.0, 2.0);
      var p2: vec2<f32> = p0 + vec2<f32>(1.0, 2.0);
      var p3: vec2<f32> = p0 + vec2<f32>(0.0, 4.0);
      p0 = p0 / inputSize;
      p1 = p1 / inputSize;
      p2 = p2 / inputSize;
      p3 = p3 / inputSize;
      var bczzR : vec4<f32> = gather_red_components(p0);
      var bczzG : vec4<f32> = gather_green_components(p0);
      var bczzB : vec4<f32> = gather_blue_components(p0);
      var ijfeR : vec4<f32> = gather_red_components(p1);
      var ijfeG : vec4<f32> = gather_green_components(p1);
      var ijfeB : vec4<f32> = gather_blue_components(p1);
      var klhgR : vec4<f32> = gather_red_components(p2);
      var klhgG : vec4<f32> = gather_green_components(p2);
      var klhgB : vec4<f32> = gather_blue_components(p2);
      var zzonR : vec4<f32> = gather_red_components(p3);
      var zzonG : vec4<f32> = gather_green_components(p3);
      var zzonB : vec4<f32> = gather_blue_components(p3);
      var bczzL : vec4<f32> = bczzB * 0.5 + (bczzR * 0.5 + bczzG);
      var ijfeL : vec4<f32> = ijfeB * 0.5 + (ijfeR * 0.5 + ijfeG);
      var klhgL : vec4<f32> = klhgB * 0.5 + (klhgR * 0.5 + klhgG);
      var zzonL : vec4<f32> = zzonB * 0.5 + (zzonR * 0.5 + zzonG);
      var bL :f32 = bczzL.x;
      var cL :f32 = bczzL.y;
      var iL :f32 = ijfeL.x;
      var jL :f32 = ijfeL.y;
      var fL :f32 = ijfeL.z;
      var eL :f32 = ijfeL.w;
      var kL :f32 = klhgL.x;
      var lL :f32 = klhgL.y;
      var hL :f32 = klhgL.z;
      var gL :f32 = klhgL.w;
      var oL :f32 = zzonL.z;
      var nL :f32 = zzonL.w;
      var fsr:FsrSet;
      fsr.dir = vec2<f32>(0.0,0.0);
      fsr.len = 0.0;
      fsr = FsrEasuSet(fsr, pp, true, false, false, false, bL, eL, fL, gL, jL);
      fsr = FsrEasuSet(fsr, pp, false, true, false, false, cL, fL, gL, hL, kL);
      fsr = FsrEasuSet(fsr, pp, false, false, true, false, fL, iL, jL, kL, nL);
      fsr = FsrEasuSet(fsr, pp, false, false, false, true, gL, jL, kL, lL, oL);
      var dir2 :vec2<f32> = fsr.dir * fsr.dir;
      var dirR :f32 = dir2.x + dir2.y;
      var zro : bool = dirR < 1.0 / 32768.0;
      dirR = inverseSqrt(max(dirR, 1e-8));
      if (zro) {dirR = 1.0;};
      if (zro) {fsr.dir.x = 1.0;};
      fsr.dir = fsr.dir * dirR;
      fsr.len = fsr.len * 0.5;
      fsr.len = fsr.len * fsr.len;
      var stretch :f32 = (fsr.dir.x * fsr.dir.x + fsr.dir.y * fsr.dir.y) * 1.0/(max(abs(fsr.dir.x), abs(fsr.dir.y)));
      var len2:vec2<f32> = vec2<f32>(1.0 + (stretch - 1.0) * fsr.len, 1.0 - 0.5 * fsr.len );
      var lob : f32 = 0.5 + ((1.0 / 4.0 - 0.04) - 0.5) * fsr.len;
      var clp : f32 = 1.0/lob;
      var min4 = min(min3(vec3<f32>(ijfeR.z, ijfeG.z, ijfeB.z), vec3<f32>(klhgR.w, klhgG.w, klhgB.w), vec3<f32>(ijfeR.y, ijfeG.y, ijfeB.y)),
      vec3<f32>(klhgR.x, klhgG.x, klhgB.x));
      var max4:vec3<f32> = max(max3(vec3<f32>(ijfeR.z, ijfeG.z, ijfeB.z), vec3<f32>(klhgR.w, klhgG.w, klhgB.w), vec3<f32>(ijfeR.y, ijfeG.y, ijfeB.y)),
      vec3<f32>(klhgR.x, klhgG.x, klhgB.x));
      var fsr2:FsrTap;
      fsr2.aC = vec3<f32>(0.0,0.0,0.0);
      fsr2.aW =0.0;
      fsr2=FsrEasuTap(fsr2, vec2<f32>(0.0, -1.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(bczzR.x, bczzG.x, bczzB.x));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(1.0, -1.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(bczzR.y, bczzG.y, bczzB.y));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(-1.0, 1.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(ijfeR.x, ijfeG.x, ijfeB.x));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(0.0, 1.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(ijfeR.y, ijfeG.y, ijfeB.y));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(0.0, 0.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(ijfeR.z, ijfeG.z, ijfeB.z));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(-1.0, 0.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(ijfeR.w, ijfeG.w, ijfeB.w));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(1.0, 1.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(klhgR.x, klhgG.x, klhgB.x));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(2.0, 1.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(klhgR.y, klhgG.y, klhgB.y));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(2.0, 0.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(klhgR.z, klhgG.z, klhgB.z));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(1.0, 0.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(klhgR.w, klhgG.w, klhgB.w));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(1.0, 2.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(zzonR.z, zzonG.z, zzonB.z));
      fsr2=FsrEasuTap(fsr2, vec2<f32>(0.0, 2.0) - pp, fsr.dir, len2, lob, clp, vec3<f32>(zzonR.w, zzonG.w, zzonB.w));
      var c : vec3<f32> = min(max4, max(min4, fsr2.aC * (1.0/fsr2.aW)));
      return vec4<f32>(c, 1.0);
    }`, rcas: `
    fn tap(uv: vec2f) -> vec3f { let c = textureSampleLevel(input, sam, uv, 0.0).rgb; return ${withLut ? 'applyLut(c)' : 'c'}; }
    fn luma(c: vec3f) -> f32 { return c.b * 0.5 + (c.r * 0.5 + c.g); }
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
      let uv = p.xy / outputSize.xy;
      let px = 1.0 / vec2f(textureDimensions(input));
      let b = tap(uv - vec2f(0.0, px.y)); let d = tap(uv - vec2f(px.x, 0.0));
      let e = tap(uv); let f = tap(uv + vec2f(px.x, 0.0)); let h = tap(uv + vec2f(0.0, px.y));
      let bL = luma(b); let dL = luma(d); let eL = luma(e); let fL = luma(f); let hL = luma(h);
      let lo = min(min(min(bL, dL), min(eL, fL)), hL);
      let hi = max(max(max(bL, dL), max(eL, fL)), hL);
      let nz = 1.0 - 0.5 * clamp(abs(0.25 * (bL + dL + fL + hL) - eL) / max(hi - lo, 1e-8), 0.0, 1.0);
      let mn = min(min(b, d), min(f, h)); let mx = max(max(b, d), max(f, h));
      let hitMin = min(mn, e) / max(4.0 * mx, vec3f(1e-8));
      let hitMax = (vec3f(1.0) - max(mx, e)) / min(4.0 * mn - vec3f(4.0), vec3f(-1e-8));
      let lobes = max(-hitMin, hitMax);
      let lobe = max(-0.1875, min(max(max(lobes.r, lobes.g), lobes.b), 0.0)) * ${Math.pow(2, -(1 - sharp) * 2).toFixed(9)} * nz;
      return vec4f((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0), 1.0);
    }` };
}
