// node tools/desk_watch_test.mjs : web/index.html deskWatch against made-up PCs: who gets the pictures between steps (RN_PACE.fit -1), who loses them (-2), who gets 60 steps with them (-3). No browser, <1 s
import fs from 'node:fs'; import vm from 'node:vm';
const src = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8').match(/function deskWatch\(video\) \{[\s\S]*?\n\}\n/)[0];
function run(pc, { mem = {}, mid = 'auto', device = 'desktop', frames = 2000, fps, fit = '', gpu = {} } = {}) {
  const g = { MP_DEVICE: device, navigator: { gpu }, location: { search: `?${mid == null ? '' : 'mid=' + mid}${fit}` }, URLSearchParams, RN_PACE: {}, line() {}, MPCrash: { setMeta() {} }, localStorage: { getItem: k => mem[k] ?? null, setItem: (k, v) => { mem[k] = v; } } };
  g.globalThis = g; const w = vm.runInNewContext(src + 'deskWatch', g)(fps ? { fps } : undefined), seen = [];
  if (w) for (let i = 0; i < frames; i++) { const [dt, busy] = pc(i, g.RN_PACE.fit < 0 && g.RN_PACE.fit !== -2, g.RN_PACE.fit === -3); w(dt, busy); if (seen.at(-1) !== g.RN_PACE.fit && g.RN_PACE.fit) seen.push(g.RN_PACE.fit); }
  return seen.join(',') + '|' + (mem['mp.slow'] ?? '');
}
const T = [
  ['healthy, 60', i => [i % 50 ? 16.7 : 30, 5], {}, '|'],
  ['busy but holds 60', () => [16.7, 14], {}, '|'],
  ['CPU always slow', (i, on) => on ? [33.3, 24] : [26, 25], {}, '-1|1'],
  ['CPU spikes: 60 steps tried, given back, each time later', (i, on, full) => on && !full ? [33.3, 9] : i % 8 ? [16.7, 8] : [34, 30], { frames: 20000 }, '-1,-3,-1,-3,-1,-3,-1,-3,-1,-3,-1|1'],
  ['fast mode, CPU with room: 60 steps', (i, on, full) => full ? [16.7, 6] : [33.3, 6], { mid: null }, '-3|'],
  ['fast mode, CPU short of 60', () => [33.3, 13], { mid: null }, '|'],
  ['fast mode, GPU short of 60', (i, on, full) => full ? [30, 5] : [33.3, 6], { mid: null, frames: 900 }, '-3,-1,-3,-1|'],
  ['fast mode, a slow load does not end 60', (i, on, full) => full ? [i % 100 ? 16.7 : 200, 6] : [33.3, 6], { mid: null, frames: 9000 }, '-3|'],
  ['fast mode, the player picked 30', () => [33.3, 6], { mid: null, fps: 30 }, '|'],
  ['fast mode, ?fit=0', () => [33.3, 6], { mid: null, fit: 'fit=0' }, '|'],
  ['GPU short', () => [68, 12], {}, '|'],
  ['CPU and GPU short: worse, off for good', (i, on) => on ? [110, 30] : [30, 27], {}, '-1,-2|gpu'],
  ['very slow CPU: stays on', (i, on) => on ? [69, 54] : [49, 47], {}, '-1|1'],
  ['very slow CPU, put off by the old rule', (i, on) => on ? [69, 54] : [49, 47], { mem: { 'mp.slow': '0' } }, '-1|1'],
  ['very slow CPU: on after 5 s, not 15', () => [49, 47], { frames: 110 }, '-1|1'],
  ['remembered slow', () => [33.3, 20], { mem: { 'mp.slow': '1' } }, '-1|1'],
  ['remembered worse', () => [26, 25], { mem: { 'mp.slow': 'gpu' } }, '|gpu'],
  ['plain group', () => [26, 25], { mid: '0' }, '|'],
  ['phone', () => [40, 38], { device: 'phone' }, '|'],
];
let bad = 0; for (const [name, pc, o, want] of T) { const got = run(pc, o); if (got !== want) bad++; console.log(got === want ? 'ok  ' : 'FAIL', name, got === want ? '' : `got ${got} want ${want}`); }
process.exit(bad ? 1 : 0);
