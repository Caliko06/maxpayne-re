// Where the wasm memory really goes: starts its own server on a test port with an empty save dir, runs the page headless and
// prints, at chosen moments, the ranges that were ever written (64 KiB pages holding a nonzero word; fresh wasm pages are zero)
// in guest addresses, plus memory.buffer.byteLength and the game's frame times.
// Usage: node tools/memmap.mjs <port> <profile> <level[,level..]|menu> <secs in each level> [extra query] [scan=0: no page scan]
// More levels: each is entered from the one before, as the launcher does it, in the same page. poke=1 as the 7th argument grows the
// memory by 16 MB ten times during play, from the page, and prints what each growth cost and the worst frame near it.
// MM_CAP=<MB>: the browser grants no more than this, whatever the page asks for as the maximum (a machine out of commit).
// A STOP does not end such a run: the page may start again on a smaller size. Profile "" is Auto, the only one that steps down.
// A page scan reads every page: it holds the page for a moment, so frame times come from runs with scan=0.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchGate, gateStop, blankPicture } from './webgate.mjs';
const [port, profile, levels, secs, extra = '', scan = 'scan=1', poke = ''] = process.argv.slice(2), [level, ...more] = levels.split(',');
if (!/^\d+$/.test(port) || +port < 5186) throw new Error('memmap: test port 5186 or above');
const save = join(homedir(), `Games/save-${port}`), doScan = scan !== 'scan=0', t0 = Date.now(), at = () => ((Date.now() - t0) / 1000).toFixed(1);
rmSync(save, { recursive: true, force: true }); mkdirSync(save, { recursive: true });   // a test port's own save dir, always empty
const srv = spawn('python3', ['tools/serve.py', join(homedir(), 'Games/maxpayne-cc'), port], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let rc = 0;
try {
  for (let k = 0; k < 50; k++) { try { await fetch(`http://127.0.0.1:${port}/`, { method: 'HEAD' }); break; } catch { await sleep(100); } }
  const lv = level === 'menu' ? 'nolauncher=1' : `level=${level}`;
  const url = `http://127.0.0.1:${port}/?${lv}&profile=${profile}&files=server&env=RN_HEAPPEAK=1${extra ? '&' + extra : ''}`;
  const browser = await launchGate(url), page = browser.pages()[0] || await browser.newPage();
  let stop = '';
  page.on('console', m => { const s = m.text(); if (gateStop.test(s) && !process.env.MM_CAP) stop ||= s; if (/heap|memory|STOP|guest|memfit|fault|refused/i.test(s)) console.log(`  [${at()}] ${s.slice(0, 200)}`); });
  page.on('pageerror', e => { stop ||= 'pageerror: ' + e.message; });
  await page.addInitScript(cap => {                      // every size the memory ever had, and when
    const N = WebAssembly.Memory; window.__mem = { list: [], log: [] };
    WebAssembly.Memory = new Proxy(N, { construct(T, a) { if (cap) a[0] = { ...a[0], maximum: Math.max(a[0].initial, Math.min(a[0].maximum, cap * 16)) }; const m = new T(...a); window.__mem.list.push(m); return m; } });
    setInterval(() => { const m = window.__mem.list.at(-1); if (!m) return; const b = m.buffer.byteLength, l = window.__mem.log;
      if (!l.length || l.at(-1)[1] !== b) l.push([Math.round(performance.now()), b]); }, 50);
  }, +process.env.MM_CAP || 0);
  await page.goto(url);
  const map = async label => {
    const r = await page.evaluate(doScan => {
      const M = window.RN_M, mem = window.__mem.list.at(-1), u = new Uint32Array(mem.buffer), P = 16384;
      const g = u[(M._rn_telem_addr() >>> 2) + 30], out = []; let n = 0;
      if (doScan) for (let p = 0, run = -1; p <= u.length / P; p++) {
        let hit = false;
        if (p < u.length / P) for (let i = p * P, e = i + P; i < e; i += 3) if (u[i]) { hit = true; break; }
        if (hit) { n++; if (run < 0) run = p; } else if (run >= 0) { out.push([run * 65536, p * 65536]); run = -1; }
      }
      return { g, bytes: mem.buffer.byteLength, n, out };
    }, doScan);
    const mb = v => (v / 1048576).toFixed(1), rel = v => v >= r.g ? 'g' + (v - r.g).toString(16) : 'h' + v.toString(16);
    const wide = [];                                      // gaps under 1 MB joined, to keep the list short
    for (const [a, b] of r.out) if (wide.length && a - wide.at(-1)[1] < 1 << 20) { wide.at(-1)[1] = b; wide.at(-1)[2] += b - a; } else wide.push([a, b, b - a]);
    console.log(`== ${label} at ${at()} s: committed ${mb(r.bytes)} MB, touched ${mb(r.n * 65536)} MB, guest 0 at wasm ${mb(r.g)} MB`);
    for (const [a, b, t] of wide) console.log(`   ${rel(a).padStart(10)}..${rel(b).padEnd(10)} span ${mb(b - a).padStart(7)} MB touched ${mb(t).padStart(7)} MB`);
  };
  const state = () => page.evaluate(() => { const M = window.RN_M; if (!M?._rn_gamestate_addr) return 0; const b = M._rn_gamestate_addr() >>> 2; const u = new Uint32Array(window.__mem.list.at(-1).buffer); return [u[b + 3], u[b + 4], u[(M._rn_telem_addr() >>> 2) + 20]]; }).catch(() => 0);
  const until = async (ok, ms) => { for (const e = Date.now() + ms; Date.now() < e && !stop; await sleep(200)) { const s = await state(); if (s && ok(s)) return true; } return false; };
  if (level === 'menu') { if (!await until(s => s[0] === 1 && s[2] > 60, 90000)) console.log('no menu'), rc = 1; await sleep(3000); await map('menu'); }
  else {
    if (!await until(s => s[0] === 3 && (s[1] & 3) === 3, 150000)) console.log('no level'), rc = 1;
    await map('level up');
    await page.evaluate(() => {                          // the time between Presents, from the game's own frame counter
      const M = window.RN_M, w = (M._rn_telem_addr() >>> 2) + 20, ft = window.__ft = []; let n = 0, t = performance.now();
      const tick = now => { const v = new Uint32Array(window.__mem.list.at(-1).buffer, w * 4, 1)[0]; if (v !== n) { if (n) ft.push([Math.round(now), now - t, v - n]); n = v; t = now; } requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    const keys = ['KeyW', 'KeyD', 'KeyS', 'KeyA'];
    for (let k = 0, e = Date.now() + secs * 1000; Date.now() < e && !stop; k++) { await page.keyboard.down(keys[k % 4]); await sleep(900); await page.keyboard.up(keys[k % 4]); await sleep(300); }
    await map(`+${secs} s`);
    if (poke === 'poke=1') {
      const g = await page.evaluate(async () => {
        const mem = window.__mem.list.at(-1), out = [];
        for (let k = 0; k < 10; k++) {
          const t = performance.now(); mem.grow(256); const d = performance.now() - t;
          await new Promise(r => setTimeout(r, 700));
          out.push([+d.toFixed(2), +Math.max(...window.__ft.filter(x => x[0] >= t - 20 && x[0] <= t + 600).map(x => x[1])).toFixed(1)]);
        }
        return out;
      });
      console.log(`growth in play, [grow call ms, worst frame ms within 600 ms]: ${JSON.stringify(g)}`);
    }
    for (const lv of more) {
      const from = Date.now();
      await page.evaluate(lv => { window.MPFF.send([`maxpayne_gamemode->gm_init(${lv});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 90000); }, lv);
      const name = () => page.evaluate(() => { const M = window.RN_M, b = M._rn_gamestate_addr() + 128, u = new Uint8Array(window.__mem.list.at(-1).buffer); let s = ''; for (let k = 0; k < 32 && u[b + k]; k++) s += String.fromCharCode(u[b + k]); return s; });
      let up = false;
      while (!stop && !up && Date.now() - from < 60000) { await sleep(200); const s = await state(); up = s && s[0] === 3 && (s[1] & 3) === 3 && (await name()) === lv; }
      if (!up) { console.log(`no ${lv}`); rc = 1; break; }
      await sleep(secs * 1000);
      await map(`${lv} (up after ${((Date.now() - from) / 1000 - secs).toFixed(1)} s)`);
    }
    const f = await page.evaluate(() => window.__ft.map(x => x[1])); f.sort((a, b) => a - b);
    const q = p => f.length ? f[Math.min(f.length - 1, f.length * p | 0)].toFixed(1) : '-';
    console.log(`frames ${f.length}: ft p50 ${q(.5)} p95 ${q(.95)} p99 ${q(.99)} max ${q(1)} ms, over 50 ms: ${f.filter(x => x > 50).length}`);
  }
  console.log('size log (s, MB): ' + (await page.evaluate(() => window.__mem.log)).map(([t, b]) => `${(t / 1000).toFixed(1)}:${b / 1048576}`).join(' '));
  const blank = await blankPicture(page).catch(e => 'shot: ' + e.message);
  await page.screenshot({ path: `build/memmap_${port}.png` });
  if (blank) console.log(blank);
  if (stop) { console.log('STOP ' + stop); rc = 1; }
  await browser.close();
} finally { srv.kill(); }
console.log(rc ? 'memmap: FAIL' : 'memmap: ok');
process.exit(rc);
