// First picture after a wake, query against query on one package, one browser at a time and turn about: node tools/born_wake.mjs [port] [dist] [level] [queries, | between] [wakes]
// Prints ms to the first drawn picture (median, all), when it is drawn again with full textures (?jtex=1), the last wake's steps, the size of every file in OPFS born/, and how much of the kept guest heap is free blocks.
// LOSE=1 (the page's own test loss) or LOSE=kill (the GPU process dies): 1.5 s into play, and every long wait in the 2.5 s after it.
import { spawn } from 'node:child_process'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from './webgate.mjs';
const [, , PORT = '6435', DIST = 'build/public-cdn', LEVEL = 'part1_level1', QS = 'jtex=1|jtex=0', N = '5'] = process.argv, qs = QS.split('|'), base = `http://localhost:${PORT}`; mkdirSync('build/moment', { recursive: true });
const srv = spawn('python3', ['tools/static_server.py', PORT, DIST], { stdio: 'ignore' }); for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(100);
const LOSE = process.env.LOSE, tag = k => `-wake${k}`, R = qs.map(q => ({ q, ms: [], steps: '', stop: '' }));
const st = p => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return { mode: s?.mode, fade: s?.flags >> 8 & 15, ctl: s?.control, hp: s?.health, level: s?.level, saves: window.MPBorn?.saves || 0, glass: window.MPBorn?.glassAt }; }).catch(() => ({}));
const until = async (p, f, ms) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(30)) { const s = await st(p); if (f(s)) return s; } return null; };
async function visit(k, first) {
  const r = R[k], b = await launchGate(base, { profileTag: tag(k) }), p = await b.newPage(); p.on('console', m => { const s = m.text(); if (/born, renderer/.test(s)) r.steps = s; const g = /drawn again with full textures, (\d+)/.exec(s); if (g) (r.sharp ||= []).push(+g[1]); if (gateStop.test(s)) r.stop ||= s; }); p.on('pageerror', e => { r.stop ||= e.message; });
  await p.addInitScript(() => { let last = 0, at = 0; window.gaps = []; window.lossAt = 0; setInterval(() => { const n = window.RN_PACE?.shown || 0, t = performance.now(); if (n === last) return; if (window.lossAt && t - at > 25) window.gaps.push([Math.round(at - window.lossAt), Math.round(t - at)]); last = n; at = t; }, 4); });
  await p.goto(`${base}/?gpulose=1&${r.q}`, { waitUntil: 'commit' });
  if (first) {
    await until(p, x => x.mode === 1, 40000); p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 90000), LEVEL).catch(() => {});
    if (!await until(p, x => x.level === LEVEL && x.mode === 3 && x.fade === 1 && x.ctl & 1 && x.saves > 0, 90000)) r.stop ||= 'no world kept';
    await p.evaluate(() => MPBorn.save()).catch(e => { r.stop ||= e.message; });
    r.born = await p.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'), o = {}; for await (const [n, f] of d) { const s = (await f.getFile()).size / 1048576; if (s > 1) o[n] = +s.toFixed(1); } return o; });
    r.heap = await p.evaluate(() => {      // host/win32.c: blocks of size | used, the previous one's size; the heap is the last span but one
      const M = window.RN_M, H = M.HEAPU32, x = M._rn_moment_box() >>> 2, at = [...H.subarray(x, x + 24)], u = M.HEAPU8; for (let k = 0; k < 20; k++) { const mem = at[k], sp = at[k + 1] >>> 2, n = at[k + 2]; if (!(n > 4 && n <= 64 && mem > 1 << 16 && sp > 1 << 14)) continue;
        const lo = H[sp + 2 * n - 4], len = H[sp + 2 * n - 3]; const used = {}, large = [], mb = v => +(v / 1048576).toFixed(1); let free = 0, dirty = 0, count = 0, big = 0; const top = lo + len;
        for (let b = lo; b < top;) { const h = H[mem + b >>> 2], sz = h & ~1; if (!sz) break; if (h & 1) { if (sz >= 1 << 22) { const w = mem + b + 16 >>> 2; let z = 0, n = 0; for (let i = 0; i < sz - 16 >> 2; i += 1021) { n++; if (H[w + i] === 0xff000000) z++; } large.push(`${mb(sz)}:${H[w] === 0x5845544a ? 'stub ' + H[w + 3] : H[w].toString(16)},${(100 * z / n).toFixed(0)}% ff000000`); } if (sz >= 1 << 18) used[sz] = (used[sz] || 0) + 1; } else { free += sz; count++; if (sz >= 1 << 20) big += sz; for (let q = b + 16 + 4095 & ~4095; q + 4096 <= b + sz; q += 4096) { for (let i = mem + q >>> 2, e = i + 1024; i < e; i++) if (H[i]) { dirty += 4096; break; } } } b += sz; }
        return { large, spans: Array.from({ length: n }, (_, i) => mb(H[sp + 2 * i + 1])), heap: mb(len), free: mb(free), blocks: count, inBlocksOver1MB: mb(big), freeButNotZero: mb(dirty), usedBlocks: Object.entries(used).sort((a, b) => b[0] * b[1] - a[0] * a[1]).slice(0, 12).map(([s, n]) => `${n} x ${mb(+s)}`).join(', ') }; } return 'not found'; }).catch(e => e.message);
  } else { const s = await until(p, x => x.glass, 15000); if (s) r.ms.push(Math.round(s.glass)); else r.stop ||= 'no wake'; if (LOSE && s) {
      await p.keyboard.press('Enter'); await sleep(1500); await p.evaluate(() => { window.lossAt = performance.now(); });
      if (LOSE === 'kill') await (await p.context().newCDPSession(p)).send('Browser.crashGpuProcess').catch(() => {}); else await p.evaluate(() => MPGpuLose());
      await sleep(2500); (r.gaps ||= []).push(await p.evaluate(() => window.gaps)); await p.evaluate(() => MPBorn.save()).catch(e => { r.stop ||= e.message; });      // two wakes without a save and web/born.js starts afresh
    }
    await sleep(700); await p.screenshot({ path: `build/moment/wake_${LEVEL}_${k}.png` }).catch(() => {}); }
  await p.close(); await b.close();
}
for (let k = 0; k < qs.length; k++) rmSync(`build/chrome-gate-${PORT}${tag(k)}`, { recursive: true, force: true });
for (let k = 0; k < qs.length; k++) await visit(k, true);
for (let n = 0; n < +N; n++) for (let k = 0; k < qs.length; k++) await visit(k, false);
for (const r of R) { const s = r.ms.slice().sort((a, b) => a - b); if (r.gaps) { const m = r.gaps.map(g => Math.max(0, ...g.map(x => x[1]))), o = m.slice().sort((a, b) => a - b); console.log(`${LEVEL} ${r.q}: longest wait after a loss, median ${o[o.length >> 1]} ms of ${m.join(' ')}; each wait over 25 ms as [ms after the loss, length]:\n${r.gaps.map(g => '    ' + JSON.stringify(g)).join('\n')}`); }
  console.log(`${LEVEL} ${r.q}: median ${s[s.length >> 1]} ms of ${r.ms.join(' ')} ${r.sharp ? `(full textures at the gate ${r.sharp.join(' ')} ms after the renderer started) ` : ''}${r.stop ? 'FAIL ' + r.stop : ''}\n  born/ ${Object.values(r.born || {}).reduce((a, b) => a + b, 0).toFixed(0)} MB ${JSON.stringify(r.born)}\n  ${JSON.stringify(r.heap)}\n  ${r.steps.slice(0, 420)}`); }
srv.kill(); for (let k = 0; k < qs.length; k++) rmSync(`build/chrome-gate-${PORT}${tag(k)}`, { recursive: true, force: true }); process.exit(R.some(r => r.stop) ? 1 : 0);
