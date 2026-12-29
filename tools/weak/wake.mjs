// What a level costs loaded, and what the same level costs woken from the kept world (web/born.js), in instructions of the whole browser.
//   node tools/weak/wake.mjs <port> <level> <package> [query]     PLAY=26 (seconds of play before the second visit)   RUNS=2 (wakes)   SIZE=1
import { spawn } from 'node:child_process'; import { readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'; import { resolve } from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises'; import { launchGate } from '../webgate.mjs';
const [, , PORT, LEVEL, DIST, q = 'gl=webgl2&mid=1&jtex=0&pipes=0'] = process.argv, W = resolve('build/wk'), base = `http://localhost:${PORT}`, mach = `mp.wake.${process.pid}`, tag = '-weak-wake';
if (await fetch(base).then(() => 1, () => 0)) { console.log('port taken'); process.exit(2); }
const srv = spawn('python3', ['tools/static_server.py', PORT, DIST], { stdio: 'ignore' }); for (let n = 0; n < 60 && !await fetch(base).then(r => r.ok, () => 0); n++) await sleep(100);
const cpu = spawn(`${W}/weakcpu`, [mach, '2', '3', '300'], { stdio: ['pipe', 'pipe', 'inherit'] }); let said = ''; cpu.stdout.on('data', d => said += d); await sleep(300);
const stat = async () => { said = ''; cpu.stdin.write('stat\n'); for (let k = 0; k < 100 && !said.includes(']}'); k++) await sleep(10); const u = JSON.parse(said.split('\n')[0]); return u.threads.reduce((n, x) => n + x[6], 0) / 1000; };
const wrap = `${W}/chrome-wake.sh`; writeFileSync(wrap, `#!/bin/sh\nexport WEAKCPU=${mach} DYLD_INSERT_LIBRARIES=${W}/weakcpu.dylib\nA=$(ls -d "$HOME"/Library/Caches/chrome-bot/chrome/*/chrome-mac-arm64/"Google Chrome for Testing.app" | sort -V | tail -1)\nexec "$A/Contents/MacOS/Google Chrome for Testing" --use-mock-keychain --password-store=basic --autoplay-policy=no-user-gesture-required "$@"\n`); chmodSync(wrap, 0o755); process.env.RN_CHROME = wrap;
const b = await launchGate(base, { profileTag: tag }), p = b.pages()[0] || await b.newPage(), log = []; p.on('console', m => log.push(m.text())); p.on('pageerror', e => log.push('pageerror ' + e.message));
const until = async (f, ms) => { for (const e = Date.now() + ms; Date.now() < e;) { if (await f()) return true; await sleep(25); } return false; };
const ctl = () => p.evaluate(() => { const s = window.MPFF?.read?.(); return s?.mode === 3 && (s.flags >> 8 & 15) === 1 && s.control & 1; }).catch(() => 0);
await stat(); let t = Date.now(); await p.goto(`${base}/?nolauncher&level=${LEVEL}&step=1&telemetry=0&${q}`, { waitUntil: 'commit' }); const up = await until(ctl, 60000), load = await stat(); console.log(`load: ${up ? 'control' : 'NO control'} after ${((Date.now() - t) / 1000).toFixed(1)} s, ${load.toFixed(1)} G instructions`);
const kept = await until(() => log.some(l => /born: kept/.test(l)), (+process.env.PLAY || 40) * 1000); console.log(kept ? log.filter(l => /born: kept/.test(l)).at(-1) : 'NOT KEPT: ' + log.filter(l => /born/.test(l)).slice(-3).join(' | ')); await sleep(1500);
if (process.env.SIZE && kept) {      // SIZE=1: what the kept world weighs, and gzipped
  await p.goto(`${base}/robots.txt`); await sleep(1500);
  for (const x of await p.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'), out = []; for await (const [n, h] of d.entries()) { const f = await h.getFile(); if (f.size < 1e5) continue; let z = 0; const r = f.stream().pipeThrough(new CompressionStream('gzip')).getReader(); for (;;) { const { done, value } = await r.read(); if (done) break; z += value.length; } out.push([n, f.size, z]); } return out; })) console.log(`${x[0]}: ${(x[1] / 1e6).toFixed(1)} MB, gzip ${(x[2] / 1e6).toFixed(1)} MB`);
}
for (let k = 0; kept && k < +(process.env.RUNS || 2); k++) {
  log.length = 0; await p.goto('about:blank'); await sleep(1500); await stat(); t = Date.now(); await p.goto(`${base}/?telemetry=0&born=1&${q}`, { waitUntil: 'commit' });
  const ok = await until(() => log.some(l => /first picture is drawn/.test(l)), 15000), g = await stat(), s = (Date.now() - t) / 1000, c = await until(ctl, 10000), g2 = g + await stat();
  console.log(`wake ${k + 1}: ${ok ? 'picture' : 'NO picture'} after ${s.toFixed(2)} s, ${g.toFixed(1)} G; control ${c ? 'yes' : 'NO'} by ${g2.toFixed(1)} G = ${(100 * g2 / load).toFixed(1)} % of the load | ${log.filter(l => /drawn at|failed|STOP/.test(l)).join(' | ').slice(0, 200)}`);
  await sleep(1000); await p.screenshot({ path: `out/weakpc/pf/wake-${k}.png` }).catch(() => 0);
}
await b.close().catch(() => 0); cpu.kill(); srv.kill(); rmSync(`build/chrome-gate-${PORT}${tag}`, { recursive: true, force: true }); process.exit(0);
