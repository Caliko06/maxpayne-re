#!/usr/bin/env node
// Automated verification for Swarm-8 48h live crash killers & 2 GB Android / Firefox / WebView shield.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed++;
    console.log(`PASS [${passed}] ${name}`);
  });
}

// 1. Worker Esc crash: web/input.js inputRing.push(0x101) with NO window global (17 live crashes)
await check('Crash mode 2: web/input.js inputRing Esc (0x101) in Worker without window', () => {
  const code = read('web/input.js');
  const sab = new SharedArrayBuffer(64 * 1024);
  const heap32 = new Int32Array(sab);
  const ctx = vm.createContext({
    Atomics, Int32Array, Uint32Array, Set, Map, Math, Number, Promise,
    globalThis: {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => 0 },
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx, { filename: 'web/input.js' });
  assert.equal(typeof ctx.window, 'undefined', 'worker context must not define window');
  const M = { HEAP32: heap32, _rn_input_ring: () => 0 };
  const ring = ctx.inputRing(M);
  ring.push(0x101); // Esc down
  ring.push(0x001); // Esc up
  assert.equal(Atomics.load(heap32, 0), 2, 'head must advance by 2');
  assert.equal(heap32[8], 0x101, 'Esc down written to ring');
  assert.equal(heap32[9], 0x001, 'Esc up written to ring');
});

// 2. WebGPU: no adapter crash (26 live crashes): gpu_worker.js allowWorkerGl + gpu.js WebGL2 fallback
await check('Crash mode 1: gpuAdapter in Worker falls back to WebGL2 when navigator.gpu.requestAdapter() returns null', async () => {
  const gpuCode = read('web/gpu.js');
  const gwCode = read('web/gpu_worker.js');
  assert.match(gwCode, /allowWorkerGl:\s*true/, 'gpu_worker.js must enable allowWorkerGl');
  assert.match(gpuCode, /env\.workerGl\s*\|\|\s*env\.allowWorkerGl/, 'gpu.js must honor allowWorkerGl');

  // Extract gpuAdapter directly from web/gpu.js and run in a real WorkerGlobalScope mock.
  const m = gpuCode.match(/async function gpuAdapter\([\s\S]*?\n\}/);
  assert.ok(m, 'gpuAdapter found in web/gpu.js');
  class WorkerGlobalScope {}
  const workerSelf = new WorkerGlobalScope();
  let nativeCalls = 0, glCalls = 0, boundCanvas = null;
  const fakeGlAdapter = { info: { vendor: 'webgpu-js', architecture: 'webgl2' }, features: new Set(), limits: {} };
  const fakeNav = {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36',
    maxTouchPoints: 0,
    gpu: { async requestAdapter() { nativeCalls++; return null; } },
    gpu_js: {
      set canvas(c) { boundCanvas = c; },
      async requestAdapter() { glCalls++; return fakeGlAdapter; },
    },
  };
  // Verify native path runs first even if gpu_js isn't pre-populated until fallback; simulate pre-null then fallback
  let shimReady = false;
  const nav = {
    userAgent: fakeNav.userAgent,
    maxTouchPoints: 0,
    gpu: {
      async requestAdapter() {
        nativeCalls++;
        // Simulate gpuAdapter loading webgpu_gl.js right after native returns null
        shimReady = true;
        return null;
      },
    },
    get gpu_js() {
      return shimReady ? fakeNav.gpu_js : undefined;
    },
  };
  const ctx = vm.createContext({
    WorkerGlobalScope,
    self: workerSelf,
    navigator: nav,
    URLSearchParams,
    location: { search: '' },
  });
  vm.runInContext(m[0], ctx, { filename: 'web/gpu.js:gpuAdapter' });
  const fakeCanvas = { width: 1024, height: 768 };
  const adapter = await ctx.gpuAdapter(fakeCanvas, '', true, false, false);
  assert.equal(nativeCalls, 1, 'native navigator.gpu.requestAdapter() must be tried once');
  assert.equal(glCalls, 1, 'WebGL2 shim requestAdapter() must run on fallback');
  assert.equal(boundCanvas, fakeCanvas, 'WebGL2 shim must bind the worker canvas');
  assert.equal(adapter, fakeGlAdapter, 'must return WebGL2 adapter cleanly instead of null/throw');

  // Also verify born.js guards B.down?. and suppresses spurious STOP gpu.js on B.leave()
  const bornCode = read('web/born.js');
  assert.match(bornCode, /B\.down\?\.\(new Error\(r\.error\)\)/, 'born.js must guard B.down?.');
  assert.match(bornCode, /B\.leave\('failed: '[\s\S]*return new Promise\(\(\) => \{\}\)/, 'born.js must not leak rejected B.gpu into STOP gpu.js during reload');
});

// 3. 2 GB Android memory probe ladder (384 -> 320 -> 256 -> 224 MB) in BOTH pthread & lite_worker
await check('Crash mode 3: 2 GB Android WASM probe ladder picks 256 MB cleanly (pthread + lite_worker)', () => {
  const html = read('web/index.html');
  const liteWorkerCode = read('web/lite_worker.js');

  const profM = html.match(/const PROFILES = \{[\s\S]*?\n\};/);
  const minM = html.match(/const WASM_MIN_MB = \d+;/);
  const fitsM = html.match(/const fits = [^\n]+;/);
  const ladderM = html.match(/const LOW_MEM_LADDER = \[[^\]]+\];[\s\S]*?function buildMemLadder\([\s\S]*?\n\}/);
  const reserveM = html.match(/function reserveMemory\(start\) \{[\s\S]*?\n\}/);
  assert.ok(profM && minM && fitsM && ladderM && reserveM, 'memory ladder symbols found in web/index.html');

  // Simulate 2 GB Android refusing anything > 256 MB
  const attempts = [];
  class MockWasmMemory {
    constructor(opts) {
      attempts.push(opts);
      if (opts.maximum > 256 * 16) throw new RangeError('WebAssembly.Memory(): could not allocate memory');
      this.opts = opts;
      this.buffer = new ArrayBuffer(64);
    }
  }
  const memTry = [];
  const logs = [];
  const ctx = vm.createContext({
    Set, URL, URLSearchParams, Promise, RangeError, Error,
    location: { href: 'https://maxpayne.cc/', search: '' },
    MPBorn: { on: false },
    GROW: true,
    memTry,
    line: s => logs.push(s),
    MPCrash: { setMeta() {} },
    WebAssembly: { Memory: MockWasmMemory },
  });
  vm.runInContext([profM[0], minM[0], fitsM[0], ladderM[0], reserveM[0]].join('\n'), ctx);

  // Test pthread reserveMemory from compact (512 -> 384 -> 320 -> 256!)
  const res = ctx.reserveMemory('compact');
  assert.equal(res.name, 'ultralite');
  assert.equal(res.mb, 256);
  assert.equal(res.lowmemLadder, true);
  assert.equal(res.memory.opts.initial, 64 * 16, 'initial must be 64 MB (GROW)');
  assert.equal(res.memory.opts.maximum, 256 * 16, 'maximum must be 256 MB');
  assert.deepEqual(memTry, [512, 384, 320], 'must refuse 512, 384, 320 then succeed at 256');

  // Test lite_worker.js reserve() with same 2 GB Android ceiling
  const lwReserveM = liteWorkerCode.match(/function reserve\(profiles\) \{[\s\S]*?\n\}/);
  assert.ok(lwReserveM, 'reserve() found in web/lite_worker.js');
  const lwEvents = [];
  const lwCtx = vm.createContext({
    Error, RangeError,
    WebAssembly: { Memory: MockWasmMemory },
    send: (type, data) => lwEvents.push({ type, ...data }),
  });
  vm.runInContext('let memory = null;\n' + lwReserveM[0], lwCtx);
  const ladder = ctx.buildMemLadder('compact', true);
  assert.deepEqual(Array.from(ladder, x => x.mb), [512, 384, 320, 256, 224], 'full ladder includes 384->320->256->224');
  lwCtx.reserve(ladder);
  const reserved = lwEvents.find(e => e.type === 'reserved');
  assert.ok(reserved, 'lite_worker must emit reserved event');
  assert.equal(reserved.name, 'ultralite');
  assert.equal(reserved.mb, 256);
  assert.equal(reserved.lowmemLadder, true);
  assert.match(html, /if \(profile\.lowmemLadder\)[\s\S]*RN_LOWMEM:\s*'1'[\s\S]*RN_MAXTEX:\s*'256'/, 'lowmemLadder must set RN_LOWMEM=1 and RN_MAXTEX=256');
});

  // 4. Windows Firefox & 32-bit Chrome OOM shield: GROW + lower keep + texidle + jtex cap
await check('Crash mode 4: Windows Firefox & 32-bit Windows Chrome enforce GROW, 48 MB keep, texidle, 32 MB jtex cap', () => {
  const html = read('web/index.html');
  const gpuCode = read('web/gpu.js');
  const profM = html.match(/const PROFILES = \{[\s\S]*?\n\};/);
  const aliasM = html.match(/const PROFILE_ALIAS = [^\n]+;\nconst resolveProfile = [^\n]+;/);
  const growLines = html.match(/const isFirefox =[\s\S]*?const GROW =[^\n]+;/);
  const wantM = html.match(/function wantProfile\(pick, floor\) \{[\s\S]*?\n\}/);
  assert.ok(profM && aliasM && growLines && wantM, 'GROW and wantProfile found in web/index.html');

  const gpuMemLines = gpuCode.match(/const MAX = 128 << 20[\s\S]*?const keepCap =[^\n]+;/);
  const gpuKeepSnippet = gpuCode.match(/const gpuUa =[\s\S]*?const keepCap =[^\n]+;/);
  const gpuIdleSnippet = gpuCode.match(/const defaultIdle =[^\n]+;/);
  const gpuSavingSnippet = gpuCode.match(/const SAVING_CAP =[^\n]+;/);
  assert.ok(gpuKeepSnippet && gpuIdleSnippet && gpuSavingSnippet, 'gpu.js adaptive memory caps found');

  function evalEnv(ua, devMem, device = 'desktop', search = '') {
    const ctx = vm.createContext({
      URLSearchParams,
      location: { search },
      navigator: { userAgent: ua, deviceMemory: devMem },
      MP_DEVICE: device,
      MPBorn: { on: false },
      window: { MP_LITE: false, MPSoft: false },
    });
    const pageRes = vm.runInContext(
      `${profM[0]}\n${aliasM[0]}\n${growLines[0]}\n${wantM[0]}\n({ isFirefox, isWin32Browser, GROW, profile: wantProfile(null, '') });`,
      ctx,
    );
    const gpuCtx = vm.createContext({
      globalThis: { navigator: { userAgent: ua, deviceMemory: devMem } },
      nonDesktop: device !== 'desktop',
      params: new URLSearchParams(search),
      MAX: 128 << 20,
    });
    const gpuRes = vm.runInContext(
      `${gpuKeepSnippet[0]}\n${gpuSavingSnippet[0]}\n${gpuIdleSnippet[0]}\n({ keepCap, SAVING_CAP, defaultIdle, tightMem });`,
      gpuCtx,
    );
    return { ...pageRes, ...gpuRes };
  }

  const ff = evalEnv('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0', undefined);
  assert.equal(ff.isFirefox, true);
  assert.equal(ff.GROW, true, 'Windows Firefox must enforce GROW');
  assert.equal(ff.keepCap, 48 << 20, 'Windows Firefox keepCap must be 48 MB');
  assert.equal(ff.SAVING_CAP, 32 << 20, 'Windows Firefox jtex staging cap must be 32 MB');
  assert.equal(ff.defaultIdle, 300, 'Windows Firefox texidle must be 300');

  const win32 = evalEnv('Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36', 8);
  assert.equal(win32.isWin32Browser, true);
  assert.equal(win32.GROW, true, '32-bit WOW64 Windows Chrome must enforce GROW');
  assert.equal(win32.profile, 'medium', '32-bit Windows Chrome desktop default must cap at medium (1024 MB)');
  assert.equal(win32.keepCap, 48 << 20, '32-bit Windows Chrome keepCap must be 48 MB');
  assert.equal(win32.SAVING_CAP, 32 << 20, '32-bit Windows Chrome jtex staging cap must be 32 MB');
  assert.equal(win32.defaultIdle, 180, '32-bit Windows Chrome texidle must be 180');

  const android2g = evalEnv('Mozilla/5.0 (Linux; Android 11; Moto G) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36', 2, 'phone');
  assert.equal(android2g.GROW, true, '2 GB Android phone must enforce GROW');
  assert.equal(android2g.profile, 'ultralite', '2 GB Android phone starts at ultralite');
  assert.equal(android2g.keepCap, 32 << 20, '2 GB Android keepCap must be 32 MB');
  assert.equal(android2g.defaultIdle, 180, '2 GB Android texidle must be 180');

  const mac64 = evalEnv('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36', 8);
  assert.equal(mac64.isFirefox, false);
  assert.equal(mac64.isWin32Browser, false);
  assert.equal(mac64.GROW, false, '64-bit 8 GB desktop Chrome keeps default non-GROW');
  assert.equal(mac64.profile, 'full', '64-bit 8 GB desktop Chrome keeps full profile');
  assert.equal(mac64.keepCap, 128 << 20, '64-bit 8 GB desktop Chrome keeps 128 MB keepCap');
  assert.equal(mac64.SAVING_CAP, 96 << 20, '64-bit 8 GB desktop Chrome keeps 96 MB jtex staging cap');
  assert.equal(mac64.defaultIdle, 0, '64-bit 8 GB desktop Chrome keeps texidle off');
});

console.log(`ALL ${passed} SHIELD TESTS PASSED`);
