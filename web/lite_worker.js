// The JSPI engine, its GPU consumer, and the game's mailbox/rings share one worker and one ordinary wasm heap.
'use strict';
let memory, gpu, input, M, viewport, onCanvas;
let saveSeq = 0;
const saves = new Map();
const send = (type, data = {}) => postMessage({ type, ...data });
const report = text => send('log', { text });

// Page mirror (web/lite.js): web/hint.js, web/ffwd.js and the coop.js HUD read guest words that the pthread build shares with the
// page. Here the heap is this worker's own, so those regions go to the page by message, and the words the page owns come back.
// Layout in mirror words; one writer per word: the page owns gamestate nav_req and the jump box's seq, cancel and line.
const MIR = (() => {
  const L = { GS: 1, GS_WORDS: 369, JB_WORDS: 5 + 1024, CAM_WORDS: 38, HUD_WORDS: 10 };   // host/gamestate.c, host/jump.c, d3d8.c, coop.c
  L.JB = L.GS + L.GS_WORDS; L.CAM = L.JB + L.JB_WORDS; L.HUD = L.CAM + L.CAM_WORDS;
  // gamestate arrays: count word, address word, stride, max entries (trig[], rooms[], portals[])
  let at = L.HUD + L.HUD_WORDS;
  L.ARR = [[341, 342, 23, 512], [345, 346, 10, 256], [347, 348, 19, 1024]].map(([c, a, st, max]) => { const r = [c, a, st, max, at]; at += st * max; return r; });
  // Co-op: CoopBox (host/coop.c) and MenuBridge (host/cheats.c). MB_WORDS is a window over that struct: only words the page changed
  // are written back, so fields appended to it need no change here. PRE: the 64 characters of rn_prefetch_buf.
  L.BOX = at; L.BOX_WORDS = 925; at += L.BOX_WORDS;
  L.MB = at; L.MB_WORDS = 512; at += L.MB_WORDS;
  L.PRE = at; at += 16;
  L.WORDS = at;
  return L;
})();
let mirNav = -1, mirTimer = 0, mirReady = false;
// 10 Hz: hint.js ticks at 4 Hz, ffwd.js polls its acks at 20 Hz. Paused while the tab is hidden to save mobile CPU/battery.
function mirrorPace() {
  const on = mirReady && !viewport?.hidden;
  if (on === !!mirTimer) return;
  if (!on) { clearInterval(mirTimer); mirTimer = 0; return; }
  mirTimer = setInterval(() => {
    const m = mirrorParts(M.HEAPU32, M._rn_gamestate_addr() >>> 2, true);
    if (m) postMessage({ type: 'mirror', parts: m.parts }, m.transfer);
  }, 100);
}
// CoopBox words: 0..6 magic, version, role, connected, session, tx_seq, rx_seq; 7..469 TX and stats (game); 470..920 RX (page);
// 921..922 the game's presence; 923..924 the partner's.
const BOX_RX = 470, BOX_P1 = 921, BOX_PEER = 923;
let txTimer = 0, txMs = 0, txSeen = -1;
function coopTx() {
  const u = M.HEAPU32, b = M._rn_coop_box() >>> 2, seq = Atomics.load(u, b + 5);
  if (seq & 1 || seq === txSeen) return;
  txSeen = seq;
  const w = u.slice(b + 5, b + BOX_PEER);
  postMessage({ type: 'coop_tx', words: w }, [w.buffer]);
}
// One page batch: role, connected, session and, when it changed, the RX block under its seqlock. No await: the game never sees half.
function coopRx({ head, rx, peer, seq, ms }) {
  const u = M.HEAPU32, b = M._rn_coop_box() >>> 2;
  if (rx) {
    Atomics.store(u, b + 6, (seq - 1) >>> 0);
    u.set(rx, b + BOX_RX);
    u.set(peer, b + BOX_PEER);
    Atomics.store(u, b + 6, seq);
  }
  for (let i = 0; i < 3; i++) Atomics.store(u, b + 2 + i, head[i]);
  const want = head[0] ? ms : 0;                                  // solo: no timer
  if (want !== txMs) { clearInterval(txTimer); txMs = want; txSeen = -1; if (want) txTimer = setInterval(coopTx, want); }
  M.rnWake?.();
}
function mirrorParts(u, gs, full) {
  const parts = [], transfer = [];
  const put = (off, words) => { parts.push(off, words); transfer.push(words.buffer); };
  if (full) {
    if (Atomics.load(u, gs + 1) & 1) return null;                 // seqlock: the game is writing it
    const g = u.slice(gs, gs + MIR.GS_WORDS);
    for (const [cw, aw, st, max, off] of MIR.ARR) {
      const n = Math.min(g[cw], max), a = g[aw] >>> 2;
      g[aw] = a && n ? off * 4 : 0;
      if (!g[aw] || (aw !== 342 && g[338] === mirNav)) continue;    // rooms and portals change only with a nav dump
      put(off, u.slice(a, a + n * st));
    }
    mirNav = g[338];
    g[340] = g[350] = g[352] = 0;                                   // nav[], item[], en_name[]: not mirrored
    put(MIR.GS, g);
    const jb = M._rn_jump_box() >>> 2;
    put(MIR.JB + 1, u.slice(jb + 1, jb + 4));                        // done, sent, failed
    const hud = M._rn_coop_hud_data() >>> 2;
    put(MIR.HUD, u.slice(hud, hud + MIR.HUD_WORDS));
    const mb = M._rn_menu_bridge() >>> 2;                            // the game's words: command ring first, its head after
    put(MIR.MB + 16, u.slice(mb + 16, mb + 32));
    put(MIR.MB + 3, u.slice(mb + 3, mb + 4));
  }
  const cam = M._rn_coop_cam() >>> 2;
  put(MIR.CAM, u.slice(cam, cam + MIR.CAM_WORDS));
  return { parts, transfer };
}
// The page's writes: line words first, then the jump box's seq and cancel, which start or drop a batch (host/jump.c jump_poll).
function mirrorWrite(writes) {
  const u = M.HEAPU32, gs = M._rn_gamestate_addr() >>> 2, jb = M._rn_jump_box() >>> 2, mb = M._rn_menu_bridge() >>> 2;
  const addr = w => w === MIR.GS + 337 ? gs + 337 : w >= MIR.JB && w < MIR.JB + MIR.JB_WORDS ? jb + (w - MIR.JB)
    : w >= MIR.MB && w < MIR.MB + MIR.MB_WORDS ? mb + (w - MIR.MB) : -1;
  const last = w => w === MIR.JB || w === MIR.JB + 4 || w === MIR.MB + 2;   // MIR.MB + 2: ui_gen, after the text it announces
  for (const pass of [false, true])
    for (const [w, v] of writes) if (last(w) === pass && addr(w) >= 0) Atomics.store(u, addr(w), v);
  M.rnWake?.();
}

function reserve(profiles) {
  memory = null;
  let triedGrow = false;
  for (const { name, mb, initial } of profiles) {      // initial: under mb with ?grow=1 (web/index.html GROW)
    if (initial && initial < mb) triedGrow = true;
    try { memory = new WebAssembly.Memory({ initial: (initial || mb) * 16, maximum: mb * 16 }); }
    catch (e) { send('refused', { mb, why: e.message }); continue; }
    send('reserved', { name, grow: initial && initial < mb ? mb : 0 });
    return;
  }
  // 2-4 GB Android & Firefox can refuse a contiguous 384 MB initial allocation (or a 384 MB growable maximum): fall back to growable 64..384/320 MB with RN_GROW.
  const last = profiles[profiles.length - 1];
  if (last) {
    const minMb = last.minMb || 64;
    const caps = triedGrow ? (last.mb > 320 ? [320] : []) : (last.mb > 320 ? [last.mb, 320] : [last.mb]);
    for (const maxMb of caps) {
      try { memory = new WebAssembly.Memory({ initial: minMb * 16, maximum: maxMb * 16 }); }
      catch (e) { send('refused', { mb: maxMb, why: `grow ${minMb}..${maxMb} MB: ${e.message}` }); continue; }
      send('reserved', { name: last.name, grow: maxMb });
      return;
    }
  }
  throw new Error('no memory size fits');
}

function audioStream(M, port) {
  let h, ring;
  const views = () => {      // this memory is not shared: growing it detaches every older view
    if (h?.buffer === M.HEAPU8.buffer) return;
    h = new Uint32Array(M.HEAPU8.buffer, M._rn_audio_ring() >>> 0, 12);
    ring = new Float32Array(h.buffer, h[2], 2 * h[3]);
  };
  views();
  const size = h[3];
  let sent = 0, lastTaken = -Infinity;
  // PCM chunks go to the worklet by transfer and come back with its status, so the same buffers go round.
  const CHUNK = 2048, pool = [];                                  // floats: 1024 stereo frames
  port.onmessage = ({ data: { taken, silence, resyncs, peak, skipped, bufs } }) => {
    if (bufs) for (const b of bufs) if (pool.length < 64) pool.push(b);
    lastTaken = performance.now();
    views();
    const progress = h[1] !== taken;
    h[1] = taken;
    h[4] = silence; h[5] = resyncs; h[6] = peak; h[8] = skipped;
    if (progress) M.rnWake?.();
  };
  setInterval(() => {
    // A suspended worklet stops reporting (it posts ~4x/s). Keep only the latest frames in wasm until it resumes.
    if (performance.now() - lastTaken > 600) return;
    views();
    const end = h[0];
    let left = Math.min((end - sent) >>> 0, size);
    while (left) {
      const count = Math.min(left, CHUNK / 2), start = (end - left) >>> 0, offset = 2 * (start % size);
      const first = Math.min(2 * count, ring.length - offset);
      const samples = new Float32Array(pool.pop() || new ArrayBuffer(4 * CHUNK));
      samples.set(ring.subarray(offset, offset + first));
      if (first < 2 * count) samples.set(ring.subarray(0, 2 * count - first), first);
      port.postMessage({ start, samples, n: 2 * count }, [samples.buffer]);
      left -= count;
    }
    sent = end;
  }, 12);
  return size;
}

async function boot(data) {
  importScripts(data.gpuUrl, data.inputUrl, data.engineUrl);
  M = await MaxPayne({
    noInitialRun: true,
    wasmMemory: memory,
    instantiateWasm(imports, receive) {
      const instance = new WebAssembly.Instance(data.wasm, imports);
      receive(instance, data.wasm);
      return instance.exports;
    },
    print: text => send('print', { text }),
    printErr: report,
    onAbort: what => report('STOP wasm abort: ' + what),
    rnSaveFailed: what => send('save_failed', { what }),
    rnSave: data.filesUrl ? (method, rel, dir, body) => new Promise((resolve, reject) => {
      const id = ++saveSeq;
      saves.set(id, { resolve, reject });
      postMessage({ type: 'save', id, method, rel, dir, body }, body ? [body.buffer] : []);
    }) : undefined,
    rnSub: (...args) => send('subtitle', { args }),
    preRun: [m => {
      if (data.filesUrl) m.ENV.RN_FILES = data.filesUrl;
      Object.assign(m.ENV, data.env);
      m.FS.mkdirTree('/build/img');
      for (const [name, bytes] of data.images) m.FS.writeFile('/build/img/' + name, bytes);
      data.images = null;
    }],
  });
  if (M.HEAPU8.buffer !== memory.buffer) throw new Error('lite wasm did not import the reserved memory');
  input = inputRing(M);
  const gs = M._rn_gamestate_addr() >>> 2;
  const mb = M._rn_menu_bridge() >>> 2; // MenuBridge.subs at byte offset 20, host/cheats.c
  let subs = +data.subs;
  M.HEAPU32[mb + 5] = subs;
  const audioSize = audioStream(M, data.audioPort);
  gpu = await startGpu(M, data.canvas, report, () => send('first'), null, undefined, {
    ...data.viewport, ...viewport, workerGl: true,
    search: data.search, video: data.video, deviceKind: data.deviceKind,
    timeOriginDelta: performance.timeOrigin - data.pageTimeOrigin,
    onAspect: (w, h) => send('aspect', { w, h }),
    onScreenFrame: frame => send('screen_frame', { frame }),
    onForceWebGL2: () => send('force_webgl2'),
    onLost: (stop, gl) => send('gpu_lost', { stop, gl: !!gl || !!navigator.gpu_js }),      // no rebuild in place: web/resume.js on the page saves and reloads
    // A GPU process kill cuts this canvas from the screen for good: a ?gpuretry=1 rebuild draws on a new one (web/gpu_worker.js too).
    freshCanvas: () => new Promise(ok => { onCanvas = ok; send('fresh_canvas'); }),
    onHandle: h => { gpu = h; },         // the rebuilt device's handle: later sizes and visibility go there
    onPresent: () => {
      // GameState through word 47 includes mode, flags and both level names (host/gamestate.c).
      const state = M.HEAPU32.slice(gs, gs + 48), m = mirrorParts(M.HEAPU32, gs, false);
      postMessage({ type: 'present', state, exclusive: input.exclusive(), mirror: m.parts }, [state.buffer, ...m.transfer]);
      const next = M.HEAPU32[mb + 5];
      if (next !== subs) { subs = next; send('subtitle_toggle', { on: !!next }); }
    },
  });
  if (viewport) { gpu.setViewport(viewport.cssW, viewport.cssH, viewport.dpr); gpu.setHidden(viewport.hidden); }
  mirReady = true;
  mirrorPace();
  const box = M._rn_coop_box() >>> 2, { ARR, ...mirror } = MIR;
  send('ready', { audioSize, mirror, box: M.HEAPU32.slice(box, box + MIR.BOX_WORDS), menu: M.HEAPU32.slice(mb, mb + MIR.MB_WORDS) });
  await M.callMain(data.args);
}

onmessage = ({ data }) => {
  switch (data.type) {
    case 'reserve':
      try { reserve(data.profiles); } catch (e) { send('error', { message: e.message }); }
      break;
    case 'boot':
      boot(data).catch(e => send('error', { message: String(e?.stack || e) }));
      break;
    case 'input':
      if (input) {
        input[data.op](...data.values);
        M.rnWake?.();
      }
      break;
    case 'viewport':
      viewport = data.viewport;
      gpu?.setViewport(viewport.cssW, viewport.cssH, viewport.dpr);
      gpu?.setHidden(viewport.hidden);
      mirrorPace();
      break;
    case 'canvas': onCanvas?.(data.canvas); onCanvas = null; break;
    case 'lose': gpu?.lose(); break;      // ?gpulose=1
    case 'drain': gpu?.drainFor(data.ms); break;
    case 'save_result': {
      const save = saves.get(data.id);
      saves.delete(data.id);
      if (data.error) save?.reject(new Error(data.error)); else save?.resolve();
      break;
    }
    case 'mirror_write':
      if (M) mirrorWrite(data.writes);
      break;
    case 'coop_rx':
      if (M) coopRx(data);
      break;
    case 'prefetch':                      // host/files.c rn_prefetch_buf: a level name ahead of the game
      if (M) {
        const p = M._rn_prefetch_buf() >>> 0;
        M.HEAPU8.set(data.text, p);
        M._rn_prefetch_go();
        M.rnWake?.();
      }
      break;
    case 'snap': {                        // host/files.c rn_snap_stage: the host's savegame for the next S_LoadGame
      const p = M ? M._rn_snap_buf(data.bytes.length) >>> 0 : 0;
      if (p) M.HEAPU8.set(data.bytes, p);
      if (!p || M._rn_snap_stage(data.slot, data.bytes.length)) report('coop: the savegame did not fit, slot ' + data.slot);
      break;
    }
    case 'subtitle_toggle':
      if (M) M.HEAPU32[(M._rn_menu_bridge() >>> 2) + 5] = +data.on;
      break;
  }
};
