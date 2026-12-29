// The GPU dies and the game must not notice: no reload, same place, same health, pictures again at once.
// node tools/rescue/immortal.mjs <url base> <when: load|comic|scene|play|pause> [times] [query]   KILL=1: Chrome's GPU process really dies; else the device is destroyed.
// Prints the longest time without a new picture around each loss; exit 1 on a reload, a stop, a changed place or health, or a gap over MAX_MS (1000).
import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , base, when = 'play', N = '1', Q = ''] = process.argv, MAX = +(process.env.MAX_MS || 1000), LEVEL = process.env.LEVEL || 'part1_level1';
const tag = when + (/gpuhang/.test(Q) ? '_hang' : '') + (process.env.KILL ? '_kill' : '') + (/webgl2/.test(Q) ? '_gl' : '') + (/lite/.test(Q) ? '_lite' : '');
const b = await launchGate(base, { profileTag: '-imm' + tag }), p = b.pages()[0]; let stop = '', loads = 0;
p.on('console', m => { const s = m.text(); if (/^STOP|resume|device|gpu\.js|webgpu/i.test(s)) console.log('  ' + s.slice(0, 220)); if (/^STOP/.test(s)) stop ||= s; });
p.on('pageerror', e => console.log('  pageerror ' + e.message)); p.on('load', () => loads++);
const jump = `maxpayne_gamemode->gm_init(${LEVEL});|x_modeswitch->s_modeswitch(game);` + (/^(play|pause)$/.test(when) ? '|!@skipcomic' : '');
await p.addInitScript(j => {
  if (!sessionStorage.mpOnce) { sessionStorage.mpOnce = 1; sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j } })); }
  // Longest wait for a new picture since the mark, watched from the page's own timer.
  let last = 0, at = 0; window.immGap = 0; window.immMark = () => { window.immGap = 0; at = performance.now(); };
  setInterval(() => { const n = window.RN_PACE?.shown || 0, t = performance.now(); if (n !== last) { last = n; at = t; } else window.immGap = Math.max(window.immGap, t - at); }, 4);
}, jump);
await p.goto(`${base}/?nolauncher&gpulose=1${Q}`, { waitUntil: 'commit' });
const st = () => p.evaluate(() => { const s = window.MPFF?.read?.(); return { mode: s?.mode, fade: s?.flags >> 8 & 15, ctl: s?.control, hp: s?.health, level: s?.level, pos: s?.pos?.map(x => +x.toFixed(2)), phase: typeof appFsm === 'object' ? appFsm.phase : '', lose: typeof window.MPGpuLose, shown: window.RN_PACE?.shown, gap: Math.round(window.immGap) }; }).catch(() => ({}));
const on = { load: s => s.mode === 3 && !(s.hp > 0), comic: s => s.mode === 2 && s.fade === 1, scene: s => s.mode === 3 && s.hp > 0 && s.ctl === 2, play: s => s.mode === 3 && s.fade === 1 && s.ctl & 1, pause: s => s.mode === 1 && s.hp > 0 && s.fade === 1 };
let s = {}, esc = 0, bad = 0;
for (const e = Date.now() + 80000; Date.now() < e; await sleep(40)) { s = await st(); if (s.lose === 'function' && s.phase === 'playing' && on[when](s)) break; if (when === 'pause' && on.play(s) && Date.now() - esc > 3000) { esc = Date.now(); await sleep(1000); await p.keyboard.press('Escape', { delay: 80 }); } }
if (!on[when](s)) { console.log(`NEVER SEEN ${when}: ${JSON.stringify(s)}`); await b.close(); process.exit(2); }
await sleep(when === 'load' ? 700 : 2500);
const shot = n => p.screenshot({ path: `build/early/imm_${tag}_${n}.png` }).catch(() => {});
await shot('0');
for (let k = 1; k <= +N; k++) {
  await p.evaluate(() => immMark()); await sleep(1000);
  const a = await st(), n = loads, calm = a.gap; await p.evaluate(() => immMark());
  if (process.env.KILL) await (await p.context().newCDPSession(p)).send('Browser.crashGpuProcess').catch(e => console.log('  crash: ' + e.message.slice(0, 120))); else await p.evaluate(() => MPGpuLose());
  await sleep(150); if (k === 1) await shot('1');
  if (when === 'load') {                       // the level must open by itself
    const t0 = Date.now(); let q = {}, w = null;
    for (; Date.now() - t0 < 9000 && !(q.hp > 0); await sleep(250)) { q = await st(); if (!w && Date.now() - t0 > 5000) { w = await p.evaluate(() => { const M = window.RN_M, h = M.HEAPU32, b = M._rn_gpu_mailbox() >>> 2; return [...Array(96)].map((_, i) => h[b + i]).join(' '); }).catch(e => e.message); console.log('  ring at 5 s: ' + w); for (const k of p.workers()) console.log('  worker ' + k.url().slice(-40) + ' ' + await Promise.race([k.evaluate(() => String(globalThis.__w) + ' | ' + globalThis.__e).catch(e => e.message), sleep(1500).then(() => 'BLOCKED')])); } }
    console.log(`  level open ${((Date.now() - t0) / 1000).toFixed(1)} s after the loss: ${JSON.stringify(q)}`);
  }
  await sleep(4000); const z = await st(), far = a.pos && z.pos ? Math.hypot(...a.pos.map((x, i) => x - z.pos[i])) : 0;
  await shot(k + 1);
  const why = [stop && 'stopped', loads !== n && 'reloaded', !/load|scene/.test(when) && far > 0.5 && `moved ${far.toFixed(2)} m`, a.hp !== z.hp && when !== 'load' && `hp ${a.hp} -> ${z.hp}`, !(z.shown > a.shown + 30) && 'no pictures', z.gap > MAX && when !== 'load' && `gap over ${MAX} ms`].filter(Boolean);
  console.log(`${why.length ? 'FAIL' : 'PASS'} ${tag} loss ${k}: ${z.gap} ms without a picture (${calm} before), ${z.shown - a.shown} pictures since, hp ${a.hp} -> ${z.hp}, moved ${far.toFixed(2)} m${why.length ? ': ' + why.join(', ') : ''}`); bad ||= why.length;
}
if (process.env.NEXT) {                         // the game goes on to another level after the loss: every texture is freed and sent again
  await p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 40000, true).catch(e => String(e)), process.env.NEXT);
  let z = {}; const t0 = Date.now(); while (Date.now() - t0 < 45000 && !(z.level === process.env.NEXT && z.hp > 0)) { await sleep(250); z = await st(); }
  await sleep(2500); await shot('next'); const ok = z.level === process.env.NEXT && !stop; console.log(`${ok ? 'PASS' : 'FAIL'} ${tag} next level after the loss: ${JSON.stringify(z)}`); bad ||= !ok;
}
await b.close(); process.exit(bad ? 1 : 0);
