// One level change inside a running game, split into stages: where every second between the order and the playable level goes.
//   node tools/levelchange.mjs <port> <from> <to[,to2..]> [query] [out prefix]     (serve.py on that port; headless and muted)
// The order is what a level script sends (gm_init through host/jump.c's mailbox). One line per change: wall ms to the playable level, then
// the game thread's exclusive ms per stage (host/host.h BP_*), the renderer's ms (MP_BP), MB of texels and the page's network requests.
// RN_SHOT=1: <out>-<level>.png, 1 s after the level is up. RN_MEM=1: the GPU process' footprint after each level.
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { launchGate, gateStop } from './webgate.mjs';
const [port, from, tos, query = '', out = 'build/lane/lc'] = process.argv.slice(2);
if (!+port || +port === 5181) throw new Error('a test port, never 5181');
const sleep = ms => new Promise(r => setTimeout(r, ms)), T0 = Date.now();
const url = `http://127.0.0.1:${port}/?nolauncher=1&nomovies=1&bootprof=1&level=${from}${query ? '&' + query : ''}`;
const ctx = await launchGate(url, { profileTag: '-lc' }), page = ctx.pages()[0] || await ctx.newPage();
const log = []; let stop = '';
page.on('console', m => { const s = m.text(); log.push(`${((Date.now() - T0) / 1000).toFixed(2)} ${s}`); if (gateStop.test(s)) stop ||= s; });
page.on('pageerror', e => { stop ||= 'pageerror ' + e.message; });
const NAMES = ['other', 'file', 'jpeg', 'texcpu', 'upload', 'gpuwait', 'ntex', 'texMB', 'nfile'];
const snap = () => page.evaluate(() => { const M = window.RN_M; if (!M?._rn_gamestate_addr) return null;
  const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32, u8 = M.HEAPU8; let lv = ''; for (let k = 0; k < 32 && u8[(b + 32) * 4 + k]; k++) lv += String.fromCharCode(u8[(b + 32) * 4 + k]);
  const P = M._rn_bootprof_addr() >>> 3, fl = u[b + 4];
  return { t: performance.now(), mode: u[b + 3], lv, up: u[b + 3] === 3 && (fl & 3) === 3 && ((fl >> 8) & 15) === 1, ctl: u[b + 351] & 1,
    bp: [...M.HEAPF64.slice(P, P + 9)], g: { ...window.MP_BP }, req: performance.getEntriesByType('resource').length, boot: document.getElementById('boot')?.style.display !== 'none' }; }).catch(() => null);
async function until(ok, ms, what) { for (const end = Date.now() + ms; Date.now() < end; await sleep(15)) { if (stop) break; const s = await snap(); if (s && ok(s)) return s; }
  throw new Error(`${what}: ${stop || JSON.stringify(await snap())}`); }
const mem = () => { try { const pid = execFileSync('/bin/sh', ['-c', `ps -Ao pid,command | grep -- "--type=gpu-process" | grep "chrome-gate-${port}-lc" | grep -v grep | awk '{print $1}' | head -1`]).toString().trim();
  return +(/phys_footprint: (\d+)/.exec(execFileSync('/usr/bin/footprint', ['-f', 'bytes', pid]).toString())?.[1] || 0) / 1048576 | 0; } catch (e) { return -1; } };
let code = 0; const res = [];
try {
  await page.goto(url);
  await until(s => s.up && s.lv === from && !s.boot, 60000, 'first level');
  console.log(`first level ${from} up ${((Date.now() - T0) / 1000).toFixed(1)} s after launch`);
  await sleep(2500);
  for (const to of tos.split(',')) {
    const a = await snap();
    await page.evaluate(l => { const M = window.RN_M, b = M._rn_jump_box(), e = new TextEncoder().encode(l + '\0'); M.HEAPU8.set(e, b + 20); Atomics.add(M.HEAPU32, b >>> 2, 1); }, `maxpayne_gamemode->gm_init(${to});|@skipcomic`);
    let comic = 0; const z = await until(s => { if (s.mode === 2) comic ||= s.t; return s.up && s.lv === to; }, 90000, to);
    const r = { to, ms: Math.round(z.t - a.t), comic: comic ? Math.round(comic - a.t) : 0 };
    NAMES.forEach((n, i) => { r[n] = Math.round(z.bp[i] - a.bp[i]); });
    for (const k of ['runMs', 'texMs', 'pipeMs', 'pipes']) r['g.' + k] = Math.round((z.g[k] || 0) - (a.g[k] || 0));
    r.req = z.req - a.req;
    await sleep(1000);
    if (process.env.RN_SHOT) writeFileSync(`${out}-${to}.png`, await page.screenshot());
    await sleep(1500);
    if (process.env.RN_MEM) r.gpuMB = mem();
    res.push(r); console.log(JSON.stringify(r));
  }
} catch (e) { console.log('FAIL ' + e.message); code = 1; }
writeFileSync(out + '.json', JSON.stringify({ url, res, log }, null, 1));
await ctx.close(); process.exit(code);
