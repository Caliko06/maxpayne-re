// Records the packets of host/gpu.h that a real run sends to web/gpu.js, for the software renderer's offline work
// (tools/soft_replay.mjs). Every resource command is kept from boot; draws only for the frames of a moment.
// Usage: node tools/soft_capture.mjs "<page url>" <out dir> "<name>@<secs>[:Key+Key],..." [frames per moment]
//   e.g. "http://127.0.0.1:5190/?gpuworker=0&files=server&level=part1_level1" build/cap "start@5,walk@9:KeyW"
// Besides key codes: Mouse0 (left) Mouse1 (right), Turn<n> (n mouse counts each 8 ms), Wait<ms> (from the keys to the first frame kept, 1200).
// secs count from the first steady frame of a level (or the first Present when the url has no level=).
// TEXMAX=<px>: mip levels over that size are left out, so a recording takes some 100 MB and not 2 GB (tools/mid/holes.mjs needs no more).
// The files hold game data: keep them under build/ (gitignored).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchGate } from './webgate.mjs';

const [url, out, spec, per = '2'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await launchGate(url, { profileTag: '-cap' + (process.env.TAG || '') });
const page = browser.pages()[0] || await browser.newPage();
page.on('console', m => { const s = m.text(); if (/STOP|cap:|band:|error|gpu\.js: adapter/i.test(s)) console.log(s.slice(0, 300)); });
page.on('pageerror', e => console.log('pageerror: ' + e.message));
await page.addInitScript(texMax => {
  const levels = new Map();
  const DRAWOPS = new Set([2, 3, 4, 11]);                 // GPU_CLEAR, GPU_PRESENT, GPU_DRAW, GPU_READ
  const C = window.__cap = { parts: [], want: 0, got: 0, presents: 0, bytes: 0 };
  const push = a => { C.parts.push(a); C.bytes += a.byteLength; };
  const record = (M, box) => {
    const h = M.HEAPU32, u8 = M.HEAPU8, s = box + 64 + (h[box + 32] % 3) * 10, d = h.slice(s, s + 10);
    const cmd = h.slice(d[0] >>> 2, (d[0] >>> 2) + d[1]);
    let present = false, keep = [], any = false; const blobs = []; let nblob = 0;
    const move = (i, at, len) => { const p = d[8] + cmd[i + 1 + at]; cmd[i + 1 + at] = nblob; blobs.push(u8.slice(p, p + ((len + 3) & ~3))); nblob += (len + 3) & ~3; };
    for (let i = 0; i < cmd.length;) {
      const op = cmd[i] & 255, n = 1 + (cmd[i] >>> 8);
      if (op === 3) present = true;
      if (texMax) {                                         // the blob is packed again without the large levels
        if (op === 7) levels.set(cmd[i + 1], [cmd[i + 4], Math.max(cmd[i + 2], cmd[i + 3])]);
        if (op === 8) { const l = levels.get(cmd[i + 1]); if (l && l[0] > 1 && Math.max(cmd[i + 3], cmd[i + 4]) > texMax && Math.max(1, l[1] >> l[0] - 1) <= texMax) { i += n; continue; } move(i, 4, 4 * cmd[i + 3] * cmd[i + 4]); }
        if (op === 13) move(i, 3, cmd[i + 3]);
        if (op === 10) move(i, 0, 1536);
      }
      if (C.want > 0 || !DRAWOPS.has(op)) { keep.push(cmd.subarray(i, i + n)); any = true; }
      i += n;
    }
    const full = C.want > 0;
    if (any) {
      const n = keep.reduce((a, k) => a + k.length, 0), c = new Uint32Array(n);
      let at = 0; for (const k of keep) { c.set(k, at); at += k.length; }
      const arena = (p, len, on) => on ? u8.slice(p, p + ((len + 3) & ~3)) : new Uint8Array(0);
      const v = arena(d[2], d[3], full), x = arena(d[4], d[5], full), u = arena(d[6], d[7], full), b = texMax ? new Uint8Array(nblob) : arena(d[8], d[9], true); if (texMax) { let at = 0; for (const x of blobs) { b.set(x, at); at += x.length; } }
      push(new Uint32Array([0x4d504b54, full ? 1 : 0, n, v.length, x.length, u.length, b.length, full && present ? 1 : 0]));
      push(c); push(v); push(x); push(u); push(b);
    }
    if (present) { C.presents++; if (C.want > 0) { C.want--; C.got++; } }
  };
  // A global function declaration replaces any accessor put there first, so wrap it once it exists (the page calls it much later).
  const arm = () => {
    const real = window.startGpuWorker; if (typeof real !== 'function') return setTimeout(arm, 5);
    window.startGpuWorker = (M, canvas, report, first, onPacket) =>
      real(M, canvas, report, first, (pk, t, ms) => { try { record(M, M._rn_gpu_mailbox() >>> 2); } catch (e) { console.log('cap: error ' + e.stack); } onPacket?.(pk, t, ms); });
  };
  arm();
}, +process.env.TEXMAX || 0);
await page.goto(url);
const level = new URL(url).searchParams.has('level');
await page.waitForFunction(level => {
  if (!level) return window.__cap.presents > 30;
  const M = window.RN_M, b = M && M._rn_gamestate_addr && M._rn_gamestate_addr() >>> 2; if (!b) return false;
  const u = M.HEAPU32, f = u[b + 4]; return u[b + 3] === 3 && (f & 3) === 3 && ((f >> 8) & 15) === 1 && u[b + 351] & 1;
}, level, { timeout: 100000, polling: 200 });
console.log('cap: steady');
const t0 = Date.now();
await page.mouse.click(640, 450);
for (const one of spec.split(',')) {
  const [, name, secs, keys = ''] = /^([\w-]+)@([\d.]+)(?::(.*))?$/.exec(one);
  while (Date.now() - t0 < +secs * 1000) await page.waitForTimeout(50);
  const held = keys.split('+').filter(Boolean);
  const pad = k => /^(Mouse|Turn|Tilt|Wait)(-?\d+)$/.exec(k), key = async (k, on) => { const m = pad(k); if (!m) await page.keyboard[on ? 'down' : 'up'](k); else if (m[1] === 'Mouse') await page.mouse[on ? 'down' : 'up']({ button: ['left', 'right', 'middle'][+m[2]] });
    else if (m[1] === 'Turn') await page.evaluate(n => { clearInterval(window.__spin); if (n) window.__spin = setInterval(() => { const M = window.RN_M; Atomics.add(M.HEAP32, (M._rn_input_ring() >>> 2) + 2, n); }, 8); }, on ? +m[2] : 0);
    else if (m[1] === 'Tilt') await page.evaluate(n => { clearInterval(window.__tilt); let k = 0; if (n) window.__tilt = setInterval(() => { const M = window.RN_M; Atomics.add(M.HEAP32, (M._rn_input_ring() >>> 2) + 3, k++ / 40 & 1 ? -n : n); }, 8); }, on ? +m[2] : 0); };
  for (const k of held) await key(k, true);
  if (held.length) await page.waitForTimeout(+(held.map(pad).find(m => m?.[1] === 'Wait')?.[2] ?? 1200));
  const got = await page.evaluate(n => { const C = window.__cap; C.mark = C.parts.length; C.want = n; return C.got; }, +per);
  await page.waitForFunction(g => window.__cap.got >= g, got + +per, { timeout: 20000 });
  await page.screenshot({ path: join(out, name + '.page.png') });
  for (const k of held) await key(k, false);
  const dl = page.waitForEvent('download', { timeout: 120000 });
  await page.evaluate(name => {
    const C = window.__cap, a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(C.parts)); a.download = name; document.body.append(a); a.click(); a.remove();
    // The next moment starts from the resources only.
    const keep = [];
    for (let i = 0; i < C.parts.length; i += 6) {
      const hd = C.parts[i];
      if (!hd[1]) { for (let k = 0; k < 6; k++) keep.push(C.parts[i + k]); continue; }
      const cmd = C.parts[i + 1], res = []; let n = 0;
      for (let j = 0; j < cmd.length;) { const op = cmd[j] & 255, len = 1 + (cmd[j] >>> 8); if (![2, 3, 4, 11].includes(op)) { res.push(cmd.subarray(j, j + len)); n += len; } j += len; }
      const c = new Uint32Array(n); let at = 0; for (const r of res) { c.set(r, at); at += r.length; }
      const z = new Uint8Array(0), b = C.parts[i + 5];
      if (n) keep.push(new Uint32Array([hd[0], 0, n, 0, 0, 0, b.length, 0]), c, z, z, z, b);
    }
    C.parts = keep;
  }, name + '.pkt');
  await (await dl).saveAs(join(out, name + '.pkt'));
  const band = await page.evaluate(() => { const M = window.RN_M, b = M._rn_mid_band?.() >>> 2; if (!b) return ''; const u = M.HEAPU32.subarray(b, b + 12), f = new Float32Array(M.HEAPU32.buffer, 4 * b, 3);
    return `, cull band ${[...f].map(x => x.toFixed(3))}, passes ${u[3]}, scenes ${u[4]}, whole ${u[5]}, ways back ${u[6]}, repeats ${u[7]}, bad ${u[8]}, turns about ${[...new Float32Array(M.HEAPU32.buffer, 4 * b + 36, 3)].map(x => x.toFixed(2))}`; });
  console.log(`cap: ${name} saved${band}`);
}
await browser.close();
