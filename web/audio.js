// Browser audio: an AudioWorklet plays the PCM ring that host/dsound.c's mixer thread fills in the shared heap.
// Ring header (u32 words, host/dsound.c ring_hdr): [0] frames written (mixer), [1] frames taken (here),
// [2] ring address (bytes), [3] ring size in stereo float frames, [4] frames of silence played (underruns),
// [5] resyncs, [6] peak level (0..32767) since web/telemetry.js last cleared it, [7] samples the mixer saturated at full scale (written by host/dsound.c emit, never cleared), [8] frames a resync skipped (audio dropped here), [9] frames the mixer overwrote before this page took them (written by emit). The mixer keeps ~2048 frames (46 ms) ahead of the wall clock; the worklet keeps its own fill
// between LOW and HIGH frames and jumps to the target when it drifts out (audio clock vs wall clock).
'use strict';
const WORKLET = `
class RingPlayer extends AudioWorkletProcessor {
  constructor(o) {
    super();
    const { sab, hdr, ring, size, target, high, ratio } = o.processorOptions;
    this.ratio = ratio || 1; this.frac = 0;       // mixer frames per output frame (44100 / device rate)
    this.h = sab ? new Uint32Array(sab, hdr, 12) : new Uint32Array(12);
    this.r = sab ? new Float32Array(sab, ring, 2 * size) : new Float32Array(2 * size);
    this.stream = null;
    this.blocks = 0;
    this.mask = (size & (size - 1)) === 0 ? size - 1 : 0;   // power of two (RING 16384): index with &, else %
    // Adaptive target: +512 per underrun episode, -128 after ~4 s of clean playback, back toward the base.
    this.base = target; this.maxTarget = Math.max(target, high - 1024); this.dry = false; this.clean = 0;
    // One status object, reused: the clone happens in postMessage.
    this.status = { taken: 0, silence: 0, resyncs: 0, peak: 0, skipped: 0, bufs: [] };
    this.sentSilence = 0; this.sentResyncs = 0; this.posted = -96;
    this.size = size; this.target = target; this.high = high; this.synced = false; this.quiet = 0; this.ramp = 1;
    this.lastL = 0; this.lastR = 0;
    this.port.onmessage = e => {
      if (e.data?.type === 'resync') { this.synced = false; this.ramp = 0; this.frac = 0; }
      if (e.data?.type === 'stream') {
        this.stream = e.data.port;
        this.stream.onmessage = ({ data: { start, samples, n } }) => {
          const len = n ?? samples.length;
          const offset = 2 * (start % this.size), first = Math.min(len, this.r.length - offset);
          this.r.set(samples.subarray(0, first), offset);
          if (first < len) this.r.set(samples.subarray(first, len));
          this.h[0] = (start + len / 2) >>> 0;
          this.status.bufs.push(samples.buffer);   // back to the worker's pool with the next status
        };
      }
    };
  }
  // ~4 posts/s (96 blocks); sooner on a new underrun or resync, at most one per 8 blocks.
  publishTaken() {
    if (!this.stream) return;
    const h = this.h, since = ++this.blocks - this.posted;
    if (since < 96 && (since < 8 || (h[4] === this.sentSilence && h[5] === this.sentResyncs))) return;
    const s = this.status;
    s.taken = h[1]; s.silence = this.sentSilence = h[4]; s.resyncs = this.sentResyncs = h[5]; s.peak = h[6]; s.skipped = h[8];
    this.posted = this.blocks;
    this.stream.postMessage(s, s.bufs);
    s.bufs.length = 0;
  }
  process(_, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    const L = out[0], R = out[1] || null, n = L.length, h = this.h;
    const w = Atomics.load(h, 0);
    let t = Atomics.load(h, 1);
    if (!w) { L.fill(0); if (R) R.fill(0); this.lastL = 0; this.lastR = 0; this.publishTaken(); return true; }          // the game has not opened DirectSound yet
    let fill = (w - t) | 0;
    if (!this.synced || fill > this.high || fill < -this.size) {          // first block, or the clocks drifted apart
      if (this.synced) { Atomics.add(h, 5, 1); if (fill > this.high) Atomics.add(h, 8, fill - this.target); }
      t = w > this.target ? ((w - this.target) >>> 0) : 0; this.frac = 0; fill = (w - t) | 0; this.synced = true;
      this.ramp = 0;                                          // 3 ms fade: the jump is a step, not a click
    }
    let peak = 0, sil = 0;
    // Dynamic Rate Control (Mafia II / RetroArch): nudge resampling ratio by at most +-0.4% (<7 cents, inaudible)
    // whenever fill drifts >256 frames from target, preventing CoreAudio/monotonic clock skew from causing resync skips.
    let effRatio = this.ratio;
    const err = fill - this.target;
    Atomics.store(h, 10, fill > 0 ? fill : 0);
    if (Math.abs(err) > Atomics.load(h, 11)) Atomics.store(h, 11, Math.abs(err));
    if (err > 256 || err < -256) {
      const nudge = Math.max(-0.004, Math.min(0.004, err * 1.5e-5));
      effRatio = this.ratio * (1 + nudge);
    }
    const resamp = effRatio !== 1 || this.frac !== 0;
    const mask = this.mask, size = this.size;
    for (let k = 0; k < n; k++, t = (t + 1) >>> 0) {
      let lv, rv;
      const rem = (w - t) | 0;
      if (resamp && rem > 1) {              // device rate != 44100 or DRC active: linear interpolation between t and t+1
        const u = (t + 1) >>> 0, i = 2 * (mask ? t & mask : t % size), j = 2 * (mask ? u & mask : u % size), f = this.frac;
        lv = this.r[i] + (this.r[j] - this.r[i]) * f; rv = this.r[i + 1] + (this.r[j + 1] - this.r[i + 1]) * f;
        const a = f + effRatio, s = Math.floor(a); this.frac = a - s; t = (t + s - 1) >>> 0;   // loop adds the last 1
      } else if (resamp && rem > 0) {       // boundary sample under 48 kHz / DRC: hold sample and keep fractional phase
        const i = 2 * (mask ? t & mask : t % size); lv = this.r[i]; rv = this.r[i + 1];
        const a = this.frac + effRatio, s = Math.floor(a); this.frac = a - s; t = (t + s - 1) >>> 0;
      } else if (rem > 0) {
        const i = 2 * (mask ? t & mask : t % size); lv = this.r[i]; rv = this.r[i + 1];
      } else {
        // Underrun: smoothly decay tail to 0 instead of hard-stepping to eliminate clicks.
        this.lastL *= 0.85; this.lastR *= 0.85;
        if (Math.abs(this.lastL) < 1e-5) this.lastL = 0;
        if (Math.abs(this.lastR) < 1e-5) this.lastR = 0;
        if (R) { L[k] = this.lastL; R[k] = this.lastR; } else { L[k] = 0.5 * (this.lastL + this.lastR); }
        sil++; this.ramp = 0; this.frac = 0; t = (w - 1) >>> 0; continue;
      }
      if (this.ramp < 1) { this.ramp = Math.min(1, this.ramp + 1 / 128); lv *= this.ramp; rv *= this.ramp; }
      this.lastL = lv; this.lastR = rv;
      if (R) { L[k] = lv; R[k] = rv; } else { L[k] = 0.5 * (lv + rv); }
      const m = Math.max(Math.abs(lv), Math.abs(rv)) * 32767 | 0;
      if (m > peak) peak = m;
    }
    if (sil) {
      Atomics.add(h, 4, sil);
      if (!this.dry) this.target = Math.min(this.maxTarget, this.target + 512);
      this.dry = true; this.clean = 0;
    } else {
      this.dry = false;
      if (this.target > this.base && (this.clean += n) >= 4 * sampleRate) { this.clean = 0; this.target = Math.max(this.base, this.target - 128); }
    }
    Atomics.store(h, 1, t);
    if (peak > Atomics.load(h, 6)) Atomics.store(h, 6, peak);
    this.publishTaken();
    return true;
  }
}
registerProcessor('mp-ring', RingPlayer);
`;

// ---- Shared audio state & iOS playback-session unlock (used by the layout speaker button on phone & desktop) ----
const MPAudio = (() => {
  const KEY = 'mp-mute', GAIN = 0.67;
  // 1-sample silent WAV: playing it once inside a user gesture switches iOS Safari's audio session from ambient (muted by
  // the hardware silent switch) to playback on iOS < 17 where navigator.audioSession is absent.
  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
  let muted = false, ctx = null, gain = null, resync = null, iosEl = null, iosPrimed = false;
  try { muted = localStorage.getItem(KEY) === '1'; } catch {}
  const subs = new Set();
  const state = () => {
    const active = !!ctx && ctx.state === 'running';
    return { muted, active, blocked: !!ctx && !active, on: !muted && (!ctx || active) };
  };
  const emit = () => { const s = state(); for (const fn of subs) try { fn(s); } catch {} };
  function applyGain(immediate = false) {
    if (!gain || !ctx) return;
    const v = muted ? 0 : GAIN;
    try {
      if (immediate || ctx.state !== 'running') gain.gain.setValueAtTime(v, ctx.currentTime);
      else gain.gain.setTargetAtTime(v, ctx.currentTime, 0.015);
    } catch { gain.gain.value = v; }
  }
  function primeIOS() {
    try { if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'; } catch {}
    if (iosPrimed || typeof Audio === 'undefined') return;
    iosPrimed = true;
    try {
      if (!iosEl) { iosEl = new Audio(SILENT_WAV); iosEl.setAttribute('playsinline', ''); iosEl.playsInline = true; }
      const p = iosEl.play();
      if (p && p.catch) p.catch(() => { iosPrimed = false; });
    } catch { iosPrimed = false; }
  }
  function unlock() {
    primeIOS();
    if (!ctx || ctx.state === 'closed') return;
    if (ctx.state !== 'running') {
      ctx.resume().then(() => { applyGain(true); resync?.(); emit(); }).catch(() => { emit(); });
    } else {
      applyGain();
    }
  }
  function setMuted(next) {
    muted = !!next;
    try { localStorage.setItem(KEY, muted ? '1' : '0'); } catch {}
    if (!muted) unlock();
    else applyGain();
    emit();
  }
  function toggle() {
    if (!muted && ctx && ctx.state !== 'running') { unlock(); emit(); return true; }
    setMuted(!muted);
    return !muted;
  }
  function attach(c, g, onResync) {
    ctx = c; gain = g; resync = onResync;
    applyGain(true);
    if (!muted) try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    emit();
  }
  function sync() { applyGain(); emit(); }
  function onChange(fn) { subs.add(fn); fn(state()); return () => subs.delete(fn); }
  // Prime iOS playback audioSession on the very first tap/click (e.g. Play / Continue / Join) so sound works immediately even with the hardware silent switch on.
  if (typeof addEventListener === 'function') {
    const firstGesture = () => { if (!muted) primeIOS(); };
    for (const ev of ['pointerdown', 'touchend', 'click']) addEventListener(ev, firstGesture, { capture: true, once: true, passive: true });
  }
  return { get muted() { return muted; }, state, unlock, setMuted, toggle, attach, sync, onChange };
})();
globalThis.MPAudio = MPAudio;

// Desktop top-left speaker button (mobile embeds the exact same toggle inside touch.js .menu-bar).
(function mountDesktopSoundBtn() {
  if (typeof document === 'undefined' || globalThis.MP_DEVICE !== 'desktop') return;
  if (new URLSearchParams(location.search).has('touch')) return;
  const run = () => {
    if (document.getElementById('mp-sound') || !document.body) return;
    const st = document.createElement('style');
    st.textContent =
      '#mp-sound{position:fixed;top:max(10px,env(safe-area-inset-top,0px));left:max(14px,env(safe-area-inset-left,0px));z-index:22;' +
      'width:38px;height:38px;display:grid;place-items:center;padding:0;margin:0;cursor:pointer;appearance:none;' +
      'border-radius:12px;border:1.5px solid color-mix(in srgb,var(--paper2,#e9e4d8) 45%,transparent);' +
      'background:color-mix(in srgb,var(--ink,#0b0b0b) 48%,transparent);color:var(--paper2,#e9e4d8);opacity:.48;' +
      'transition:opacity 120ms linear,background-color 120ms linear,transform 100ms ease-out;}' +
      '#mp-sound:hover,#mp-sound:focus-visible,#mp-sound.off{opacity:.9;}' +
      '#mp-sound.off{border-color:color-mix(in srgb,var(--red-label,#e04a3d) 75%,transparent);}' +
      '#mp-sound:active{transform:scale(.94);}' +
      '#mp-sound svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;}';
    document.head.append(st);
    const SVG_ON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
    const SVG_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M16 9l5 6M21 9l-5 6"/></svg>';
    const btn = document.createElement('button');
    btn.id = 'mp-sound'; btn.type = 'button';
    const stop = e => { e.stopPropagation(); };
    btn.addEventListener('pointerdown', stop);
    btn.addEventListener('mousedown', stop);
    btn.addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); MPAudio.toggle(); btn.blur(); });
    MPAudio.onChange(s => {
      const on = s.on;
      btn.innerHTML = on ? SVG_ON : SVG_OFF;
      btn.classList.toggle('off', !on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.setAttribute('aria-label', on ? 'Mute sound' : 'Unmute sound');
      btn.title = on ? 'Sound on (click to mute)' : 'Sound off (click to enable)';
    });
    document.body.append(btn);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
})();

// No sound is never a stop: a browser without AudioWorklet, a refused worklet module or a context the browser will not make
// resolves null with one log line, and the game plays on mute (web/index.html).
async function startAudio(M, log, stream = null, opts) {
  const mobile = opts?.mobile ?? (!!globalThis.MP_DEVICE && globalThis.MP_DEVICE !== 'desktop');
  const say = log || (() => {});
  const hdr = stream ? 0 : M._rn_audio_ring() >>> 0;                          // byte address of the header
  const H = stream ? null : new Uint32Array(M.HEAPU8.buffer, hdr, 12);
  const size = stream ? stream.size : H[3];
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx || typeof AudioWorkletNode === 'undefined') { say('audio off: no AudioWorklet in this browser'); return null; }
  // 44100 is a request: iOS Safari and Bluetooth outputs may keep 48000, the worklet resamples by ratio. A browser that
  // refuses the rate (NotSupportedError) gets the device's own.
  let ctx;
  try { ctx = new Ctx({ sampleRate: 44100, latencyHint: 'interactive' }); }
  catch (e) { say(`audio context at 44100 Hz refused (${e.name}), using the device rate`); try { ctx = new Ctx({ latencyHint: 'interactive' }); } catch (e2) { say(`audio off: ${e2.name}: ${e2.message}`); return null; } }
  if (!ctx.audioWorklet) { say('audio off: no audioWorklet (not a secure context?)'); ctx.close().catch(() => {}); return null; }
  // blob: worked in the OWNER's Safari 26.3 session (out/safari_1104); a data: URL is the fallback if a browser refuses it.
  const blobUrl = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
  // Bound addModule so a dead audio device (e.g. headless --mute-audio) never stalls boot.
  const loaded = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Object.assign(Error('worklet load timed out'), { name: 'TimeoutError' })), ms))]);
  let node;
  try {
    try { await loaded(ctx.audioWorklet.addModule(blobUrl), 6000); }
    catch (e) { say(`audio worklet blob: failed (${e.name}: ${e.message}), trying data:`); await loaded(ctx.audioWorklet.addModule('data:text/javascript,' + encodeURIComponent(WORKLET)), 6000); }
    node = new AudioWorkletNode(ctx, 'mp-ring', {
      numberOfInputs: 0, outputChannelCount: [2],
      processorOptions: { sab: stream ? null : M.HEAPU8.buffer, hdr, ring: H ? H[2] >>> 0 : 0, size, target: mobile || globalThis.MPSlow ? 3072 : 2048, high: 6144, ratio: 44100 / ctx.sampleRate },
    });
    if (stream) node.port.postMessage({ type: 'stream', port: stream.port }, [stream.port]);
    node.onprocessorerror = e => say(`audio worklet processorerror: ${e?.message || e?.type || e}`);
    // OWNER 2026-12-05: the game sounded too loud at times. The whole mix plays 33% lower through one output gain; the game's
    // own volume settings still work on top of it.
    const out = ctx.createGain(); out.gain.value = MPAudio.muted ? 0 : 0.67;
    node.connect(out); out.connect(ctx.destination);
    var outGain = out;
  } catch (e) { say(`audio off: worklet refused (${e.name}: ${e.message})`); ctx.close().catch(() => {}); return null; }
  finally { URL.revokeObjectURL(blobUrl); }
  say(`audio worklet up, context ${ctx.state} at ${ctx.sampleRate} Hz, ring ${size} frames`);
  // Chrome starts a context suspended until a gesture; the first click or key on the page resumes it.
  // Safari and Chrome keep Web Audio silent until a click or key (the first menu is mute otherwise, 4.7 s lost in the OWNER's
  // Safari session): a small banner says so and goes away when the context runs. It never blocks the boot (headless gates).
  let note = null;
  const hasDoc = typeof document !== 'undefined';
  const banner = on => {
    if (!hasDoc) return;
    if (on && !MPAudio.muted && !note && document.body) {
      note = document.createElement('div'); note.textContent = globalThis.MP_DEVICE === 'desktop' ? T('Click or press a key for sound') : T('Tap for sound');
      note.className = 'mp-notice'; note.setAttribute('role', 'status');
      document.body.appendChild(note);
    } else if ((!on || MPAudio.muted) && note) { note.remove(); note = null; }
  };
  let armed = false, prevState = ctx.state;
  const UNLOCK = ['pointerdown', 'keydown', 'touchend', 'click'];
  const requestResync = () => { try { node.port.postMessage({ type: 'resync' }); } catch {} };
  const arm = on => {
    if (on === armed || !hasDoc) return;
    armed = on;
    for (const ev of UNLOCK) (on ? addEventListener : removeEventListener)(ev, resume, true);
  };
  const onVis = () => { if (document.visibilityState === 'visible') { requestResync(); if (!MPAudio.muted) resume(); } };
  const onFocus = () => { if (ctx.state !== 'running' && !MPAudio.muted) resume(); };
  if (hasDoc) {
    document.addEventListener('visibilitychange', onVis);
    addEventListener('focus', onFocus);
  }
  let statsTimer = 0;
  const syncState = () => {
    const st = ctx.state;
    if (st === 'closed') {
      banner(false); arm(false);
      if (hasDoc) {
        document.removeEventListener('visibilitychange', onVis);
        removeEventListener('focus', onFocus);
      }
      clearInterval(statsTimer); statsTimer = 0; MPAudio.sync(); return;
    }
    if (st === 'running' && prevState !== 'running') requestResync();
    prevState = st;
    const need = st !== 'running' && !MPAudio.muted;
    banner(need); arm(need);
    MPAudio.sync();
  };
  const resume = () => {
    if (MPAudio.muted || ctx.state === 'running' || ctx.state === 'closed') return;
    MPAudio.unlock();
    ctx.resume().then(() => { requestResync(); say(`audio ${ctx.state} ${ctx.sampleRate} Hz`); syncState(); }).catch(() => {});
  };
  MPAudio.attach(ctx, outGain, requestResync);
  MPAudio.onChange(() => { banner(ctx.state !== 'running' && !MPAudio.muted); arm(ctx.state !== 'running' && !MPAudio.muted); });
  ctx.onstatechange = syncState;
  syncState();
  if (!MPAudio.muted) resume();
  let ticks = 0, lastBad = 0;
  if (H) statsTimer = setInterval(() => {                                            // the first minute every 5 s, then only when it got worse
    if (ctx.state === 'closed') { clearInterval(statsTimer); statsTimer = 0; return; }
    const sil = Atomics.load(H, 4), res = Atomics.load(H, 5), ov = Atomics.load(H, 9);
    const bad = sil + res + ov;
    if (ticks++ < 12 || bad !== lastBad) say(`audio ${ctx.state}: mixed ${Atomics.load(H, 0)} played ${Atomics.load(H, 1)} frames, silence ${sil}, resyncs ${res} (skipped ${Atomics.load(H, 8)}), overwritten ${ov}, peak ${Atomics.load(H, 6)}/32767, clipped ${Atomics.load(H, 7)}`);
    lastBad = bad;
  }, 5000);
  return { ctx, node };
}
globalThis.startAudio = startAudio;
