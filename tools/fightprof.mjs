// What each active enemy costs on the game thread: one level load, then the same fight with 0, 1, 4 and 8 enemies.
// Usage: node tools/fightprof.mjs <port> <game dir> <out dir> [counts 0,1,4,8] [seconds per count 5] [extra query]
// Max stands in the bar of part1_level5 and keeps aiming (@aim); every enemy is brought to the bar, invulnerable and with endless
// ammunition, so the count stays. Per count: guest-thread ms per frame, V8 self and inclusive time per guest function, a screenshot.
// FIGHT_SCOUT=w1,w2,..: no profile, one screenshot and enemy list per place where Max could stand, with all eight there.
// Build with RN_PROF=1 RN_SPLIT=0 (the split strips the names). Timing is void while tools/air.sh busy prints.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { launchGate } from './webgate.mjs';
const [port, game, out, countsArg = '0,1,4,8', secsArg = '5', extra = ''] = process.argv.slice(2);
if (!(+port > 5185)) throw new Error('a test port, never 5181');
const counts = countsArg.split(',').map(Number), secs = +secsArg, sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(out, { recursive: true });
const saves = `${os.homedir()}/Games/save-${port}`; fs.rmSync(saves, { recursive: true, force: true }); fs.mkdirSync(saves, { recursive: true });
const srv = spawn('python3', ['tools/serve.py', game, port], { stdio: 'ignore' }); await sleep(1200);
const url = `http://127.0.0.1:${port}/?nolauncher&telemetry=0&profile=low&level=part1_level5${extra ? '&' + extra : ''}`;
const EN = ['bar::e1', 'bar::e2', 'bar::e3', 'bar::e4', 'bar2::e1', 'bar2::e2', 'bar2::e3', 'disco2::e1'], SPOT = ['w5', 'w3', 'w4', 'w5', 'w3', 'w4', 'w5', 'w3'];
// INSTR=1: instructions of the game thread per step (tools/weak/weakcpu.c counts, nothing is slowed), read with no profiler on. Holds under load.
let cpu = null, said = '';
if (process.env.INSTR) {
  const W = `${process.cwd()}/build/wk`, mach = `mp.fight.${process.pid}`; fs.mkdirSync(W, { recursive: true });
  if (!fs.existsSync(`${W}/weakcpu`)) for (const a of [['-o', `${W}/weakcpu`], ['-dynamiclib', '-DDYLIB', '-o', `${W}/weakcpu.dylib`]]) execFileSync('clang', ['-O2', '-include', 'signal.h', '-w', 'tools/weak/weakcpu.c', ...a]);
  cpu = spawn(`${W}/weakcpu`, [mach, 8, 100, '300'], { stdio: ['pipe', 'pipe', 'inherit'] }); cpu.stdout.on('data', d => said += d); await sleep(300);
  const wrap = `${W}/chrome-fight-${port}.sh`; fs.writeFileSync(wrap, `#!/bin/sh\nexport WEAKCPU=${mach} DYLD_INSERT_LIBRARIES=${W}/weakcpu.dylib\nA=$(ls -d "$HOME"/Library/Caches/chrome-bot/chrome/*/chrome-mac-arm64/"Google Chrome for Testing.app" | sort -V | tail -1)\nexec "$A/Contents/MacOS/Google Chrome for Testing" --use-mock-keychain --password-store=basic "$@"\n`); fs.chmodSync(wrap, 0o755); process.env.RN_CHROME = wrap;
}
const stat = async () => { said = ''; cpu.stdin.write('stat\n'); for (let k = 0; k < 60 && !said.includes('\n'); k++) await sleep(20); return JSON.parse(said.split('\n')[0]); };
const br = await launchGate(url), page = br.pages()[0] || await br.newPage(), log = fs.createWriteStream(`${out}/page.log`);
let code = 0;
try {
  page.on('console', m => log.write(m.text() + '\n')); page.on('pageerror', e => log.write('pageerror ' + e.message + '\n'));
  const c = await br.newCDPSession(page), subs = new Map(), wait = new Map(); let id = 0;
  c.on('Target.receivedMessageFromTarget', e => { const m = JSON.parse(e.message); wait.get(m.id)?.(m.result); wait.delete(m.id); });
  const t0 = Date.now(), T = () => ((Date.now() - t0) / 1000).toFixed(1);
  await page.goto(url);
  const send = lines => page.evaluate(l => window.MPFF.send(l, 60000), lines);
  await page.waitForFunction(() => { const M = window.RN_M, b = M?._rn_gamestate_addr && M._rn_gamestate_addr() >>> 2; return b && window.MPFF && M.HEAPU32[b + 3] >= 2; }, null, { timeout: 60000, polling: 200 });
  await page.mouse.click(640, 450);
  if (!await send(['!@skipcomic'])) throw new Error('the level did not start');
  await send(['player->c_setinvulnerable(true);', 'player->C_Teleport("::bar::w2");']);
  for (const e of EN) await send([`::${e}->c_setinvulnerable(true);`, `::${e}->C_SetInfiniteAmmo(beretta, true);`, `::${e}->C_Teleport("::backstage1::w1");`]);
  console.log(`${T()} s: level up`);
  c.on('Target.attachedToTarget', e => subs.set(e.sessionId, e.targetInfo.title || e.targetInfo.url));
  await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }); await sleep(400);
  const ask = (s, method, params = {}) => new Promise(ok => { const n = ++id; wait.set(n, ok); c.send('Target.sendMessageToTarget', { sessionId: s, message: JSON.stringify({ id: n, method, params }) }); setTimeout(ok, 15000); });
  const all = f => Promise.all([...subs.keys()].map(f)), st = () => page.evaluate(() => { const M = window.RN_M, u = M.HEAPU32, f = M.HEAPF32 || new Float32Array(M.HEAPU8.buffer), b = M._rn_gamestate_addr() >>> 2; let near = 0; for (let i = 0; i < u[b + 29]; i++) if (u[b + 48 + i * 6 + 5] === u[b + 336] && f[b + 48 + i * 6 + 3] > 0) near++; return { frame: u[b + 2], near, hp: f[b + 21], bt: u[b + 28] }; });
  await all(s => ask(s, 'Profiler.enable')); await all(s => ask(s, 'Profiler.setSamplingInterval', { interval: 400 }));
  const wake = async n => { for (; have < n; have++) await send([`::${EN[have]}->C_Teleport("::bar::${SPOT[have]}");`, `::${EN[have]}->C_SetStateMachine(mobstercombat);`, `::${EN[have]}->C_ForceUpdate(600);`]); };
  let have = 0;
  if (process.env.FIGHT_SCOUT) {
    await wake(8);
    for (const w of process.env.FIGHT_SCOUT.split(',')) {
      await send(['@aimoff', `player->C_Teleport("::bar::${w}");`, '@aim:1.2']); await sleep(2500);
      const l = await page.evaluate(() => { const M = window.RN_M, u = M.HEAPU32, f = new Float32Array(M.HEAPU8.buffer), b = M._rn_gamestate_addr() >>> 2, nm = u[b + 352], r = v => v.toFixed(1); let o = `max ${[6, 7, 8].map(k => r(f[b + k]))} yaw ${r(Math.atan2(f[b + 15], f[b + 17]))}`;
        for (let i = 0; i < u[b + 29]; i++) { const e = b + 48 + i * 6; if (u[e + 5] !== u[b + 336]) continue; let s = ''; for (let k = nm + i * 64; M.HEAPU8[k]; k++) s += String.fromCharCode(M.HEAPU8[k]); o += ` | ${s} ${[0, 1, 2].map(k => r(f[e + k]))} hp ${r(f[e + 3])} fl ${u[e + 4].toString(16)}`; } return o; });
      console.log(`${T()} s: ${w}: ${l}`); await page.screenshot({ path: `${out}/scout_${w}.jpg`, type: 'jpeg', quality: 60 });
    }
    counts.length = 0;
  }
  for (const n of counts) {
    await wake(n);
    await send(['@aim:1.2']); await sleep(1500);
    if (cpu) {
      await stat(); const g0 = await st(); await sleep(secs * 1000); const u = await stat(), g1 = await st(), top = u.threads.filter(x => /Dedicated/.test(x[2])).sort((x, y) => y[6] - x[6])[0];
      console.log(`${T()} s: INSTR ${n} enemies: ${(top[6] / (g1.frame - g0.frame)).toFixed(2)} M instructions a step, ${(top[3] / (g1.frame - g0.frame)).toFixed(2)} ms a step, ${g1.frame - g0.frame} steps, ${g1.near} alive`);
      if (!process.env.PROF) continue;
    }
    const a = await st(); await all(s => ask(s, 'Profiler.start')); const f0 = await st(), w0 = Date.now(); await sleep(secs * 1000); const f1 = await st(), w1 = Date.now();
    const prof = (await Promise.all([...subs].map(async ([s, t]) => ({ t, p: (await ask(s, 'Profiler.stop'))?.profile })))).filter(x => x.p);
    let best = null; for (const x of prof) { const nm = new Map(x.p.nodes.map(q => [q.id, q.callFrame.functionName])); let b = 0, g = 0; x.p.samples.forEach((s, i) => { const k = nm.get(s); if (k !== '(idle)' && k !== '(program)') { b += x.p.timeDeltas[i]; } }); g = x.p.nodes.filter(q => /^f_|Present/.test(q.callFrame.functionName)).length; if (!best || g > best.g) best = { ...x, g, b }; }
    const frames = f1.frame - f0.frame; fs.writeFileSync(`${out}/n${n}.json`, JSON.stringify({ n, frames, near: f1.near, profile: best.p }));
    await page.screenshot({ path: `${out}/n${n}.jpg`, type: 'jpeg', quality: 60 });
    console.log(`${T()} s: ${n} asked, ${f0.near}-${f1.near} alive in the room, ${(frames * 1000 / (w1 - w0)).toFixed(1)} fps, hp ${f1.hp.toFixed(0)}, guest thread busy ${(best.b / 1000 / frames).toFixed(2)} ms per frame`);
  }
} catch (e) { console.log('FAIL ' + e.message); code = 1; }
await br.close(); cpu?.kill(); srv.kill(); log.end(); process.exitCode = code;
