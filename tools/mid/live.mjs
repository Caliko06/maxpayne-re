// ?mid=1 in a real run, headless and muted: node tools/mid/live.mjs <port 6120-6149> <name> "<extra query>" [secs=12] [shots]
// Needs tools/serve.py on that port with an empty save dir (tools/mid/live.sh starts both). Walks and turns in part1_level1, then prints: pictures and
// steps a second, CPU per Chrome process per second of play, the game thread's own ms, draws paired, and the delay from a mouse count to the
// picture that shows it (first change, half, 90%) at random moments. LEVEL, FPS (the launcher's frame cap, 0 = the screen's) from the environment.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { launchGate, gateStop } from '../webgate.mjs';
import { playing } from './play.mjs';
const [, , P, NAME, EXTRA = '', SECS = '12', SHOTS = '0'] = process.argv, port = +P, sleep = ms => new Promise(r => setTimeout(r, ms));
if (!(port >= 6120 && port <= 6149)) throw new Error('port 6120-6149 only');
const LEVEL = process.env.LEVEL || 'part1_level1', out = `build/mid/${NAME}`; mkdirSync('build/mid', { recursive: true });
const url = `http://127.0.0.1:${port}/?nolauncher&files=server&level=${LEVEL}&step=1&mid=1&midlog=1${EXTRA}`, tag = '-mid', key = `chrome-gate-${port}${tag}`;
const br = await launchGate(url, { profileTag: tag }), page = br.pages()[0] || await br.newPage(); let stop = '', logs = [];
page.on('console', m => { const s = m.text(); if (s.includes('mid: {')) logs.push(JSON.parse(s.slice(s.indexOf('mid: ') + 5))); else if (s.includes('midcheck: ')) console.log('  ' + s.slice(s.indexOf('midcheck'))); else if (gateStop.test(s) || /webgpu:|gpu\.js: (adapter|pipe)|gpu_worker/.test(s)) { console.log(s.slice(0, 240)); if (gateStop.test(s)) stop = s; } });
page.on('pageerror', e => { stop = 'pageerror ' + e.message; console.log(stop); });
if (process.env.FPS) await page.addInitScript(f => { const t = setInterval(() => { const L = window.MPLaunch; if (!L?.video) return; clearInterval(t); const v = L.video; L.video = (...a) => ({ ...v(...a), fps: f }); }, 1); }, +process.env.FPS);
await page.goto(url);
await playing(page).catch(e => { stop ||= 'no control: ' + e.message.slice(0, 80); });
// God mode: a dead player's camera does not follow the mouse, and the delay and evenness of a turn come out wrong (2026-12-25). `control` in the result is the share of steps that do.
await page.evaluate(() => window.__mpCoop?.setCheat?.(0, true));
await page.evaluate(() => document.querySelector('canvas').focus()); console.log('control after', Math.round(performance.now() / 1000), 's');   // no click: it would fire
await page.screenshot({ path: `${out}.start.png` });
const ps = () => { const m = {}; for (const l of execFileSync('ps', ['-Aww', '-o', 'pid=,time=,command=']).toString().split('\n')) { const r = /^\s*(\d+)\s+(?:(\d+):)?(\d+):([\d.]+)\s+(.*)$/.exec(l); if (r && r[5].includes(key)) m[r[1]] = [(+(r[2] || 0)) * 3600 + r[3] * 60 + +r[4], (/--type=([\w-]+)/.exec(r[5]) || [, 'browser'])[1]]; } return m; };
// Instructions, cycles and energy per process: they do not change with the load of the machine, CPU time does.
const use = () => { const m = ps(), u = JSON.parse(execFileSync('python3', ['tools/mid/rusage.py', ...Object.keys(m)]).toString()), o = {}; for (const k in u) { const g = o[m[k][1]] ||= { ginstr: 0, gcycles: 0, mj: 0, wakes: 0 }; for (const f in g) g[f] += u[k][f]; } return o; };
// THREADS=1: instructions of each thread by name.
const threads = () => { if (!process.env.THREADS) return null; const m = ps(), u = JSON.parse(execFileSync('python3', ['tools/mid/rusage.py', '-t', ...Object.keys(m)], { maxBuffer: 1 << 26 }).toString()), o = {}; for (const k in u) for (const t in u[k].threads) o[t] = [m[k][1] + ' ' + u[k].threads[t][0], u[k].threads[t][1], u[k].threads[t][2]]; return o; };
const cnt = () => page.evaluate(() => { const M = window.RN_M, D = M._rn_telem_addr() >>> 3, f = M.HEAPF64, u = M.HEAPU32; return { steps: u[(M._rn_gpu_mailbox() >>> 2) + 2], shown: RN_PACE.shown, late: RN_PACE.late || 0, wait: f[D] + f[D + 1] + f[D + 7], t: performance.now() }; });
// Mouse counts straight into the page's ring, as web/input.js adds them (a headless page has no pointer lock).
await page.evaluate(() => { const M = window.RN_M, b = M._rn_input_ring() >>> 2; window.__turn = (x, y) => { const h = M.HEAP32; if (x) { Atomics.add(h, b + 2, x); if (window.MP_LOOK) Atomics.add(MP_LOOK, 0, x); } if (y) { Atomics.add(h, b + 3, y); if (window.MP_LOOK) Atomics.add(MP_LOOK, 1, y); } return performance.now(); };
  window.__sweep = (secs, amp) => { const t0 = performance.now(); let cx = 0, cy = 0; const f = () => { const t = (performance.now() - t0) / 1000; if (t > secs) return; const x = Math.round(amp * Math.sin(t * 2.1)), y = Math.round(amp * .12 * Math.sin(t * 3.3)); __turn(x - cx, y - cy); cx = x; cy = y; setTimeout(f, 8); }; f(); }; });
// PROF=1: V8 self time of the page and of each worker, ms per second of play (wasm frames by index: the engine has no names).
async function profile(secs) {
  const c = await br.newCDPSession(page), subs = new Map(), wait = new Map(); let id = 0;
  c.on('Target.receivedMessageFromTarget', e => { const m = JSON.parse(e.message); wait.get(m.id)?.(m.result); });
  c.on('Target.attachedToTarget', e => subs.set(e.sessionId, e.targetInfo.title || e.targetInfo.url));
  await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }); await sleep(300);
  const send = (s, method, params = {}) => new Promise(ok => { const n = ++id; wait.set(n, ok); c.send('Target.sendMessageToTarget', { sessionId: s, message: JSON.stringify({ id: n, method, params }) }); setTimeout(ok, 15000); });
  const all = [...subs.keys()], start = f => Promise.all([f('Profiler.enable'), f('Profiler.setSamplingInterval', { interval: 500 }), f('Profiler.start')]);
  await page.evaluate(s => __sweep(s, 170), secs + 1); await start((m, p) => c.send(m, p)); await Promise.all(all.map(s => start((m, p) => send(s, m, p)))); await sleep(secs * 1000);
  const got = [['page', await c.send('Profiler.stop')], ...await Promise.all(all.map(async s => [subs.get(s).slice(-30), await send(s, 'Profiler.stop')]))];
  for (const [name, r] of got) { if (!r?.profile) continue; const by = new Map(), node = new Map(r.profile.nodes.map(n => [n.id, n])); let busy = 0;
    r.profile.samples.forEach((x, i) => { const f = node.get(x).callFrame, d = r.profile.timeDeltas[i] / 1000, k = (f.functionName || 'anon') + ':' + f.lineNumber; if (/^\((idle|program)\)/.test(k)) return; busy += d; by.set(k, (by.get(k) || 0) + d); });
    if (busy / secs > 1) console.log(`prof ${name}: ${(busy / secs).toFixed(1)} ms/s: ` + [...by].sort((x, y) => y[1] - x[1]).slice(0, +process.env.PROF > 1 ? +process.env.PROF : 16).map(([k, v]) => `${k} ${(v / secs).toFixed(1)}`).join(', ')); }
}
const med = v => { v.sort((x, y) => x - y); return v.length ? +v[v.length >> 1].toFixed(1) : null; };
// One mode for a while (PHASES: names with game or mid in them; trace: delay and evenness too; it paces ahead and back while turning, so all see the same place; WALK: seconds ahead first): [2] of MP_LOOK switches ?mid=1 off, so both are measured in one session, at one place, under one load.
async function phase(name, off) {
  const res = {}, from = logs.length;
  const trace = name.includes('trace'); await page.evaluate(o => { MP_LOOK[2] = o; }, off | (trace ? 0 : 2)); await page.waitForFunction(() => (window.MPFF.read()?.control & 7) === 1, null, { timeout: 30000, polling: 200 }).catch(() => console.log('no control')); await sleep(400);   // the traces cost CPU: only in phases that need them
  let pacing = true; const pace = (async () => { for (let k = 'KeyS'; pacing; k = k === 'KeyW' ? 'KeyS' : 'KeyW') { await page.keyboard.down(k); await sleep(700); await page.keyboard.up(k); } })(); await page.evaluate(s => __sweep(s, 170), +SECS + 3); await sleep(700);
  if (trace && !off) for (let i = 0; i < 3; i++) { await page.evaluate(() => { MP_LOOK[3] = 1; }); await sleep(400); }   // the shaders against the CPU twin (web/gpu.js midCheck)
  const t0 = await page.evaluate(() => performance.now()), a = ps(), ua = use(), ta = threads(), c = await cnt(); await sleep(+SECS * 1000); const b = ps(), ub = use(), tb = threads(), d = await cnt(), dt = (d.t - c.t) / 1000;
  res.steps = +((d.steps - c.steps) / dt).toFixed(1); res.pictures = +((d.shown - c.shown) / dt).toFixed(1); res.late = d.late - c.late; res.gameCpuMsPerSec = +(((d.t - c.t) - (d.wait - c.wait)) / dt).toFixed(0);
if (tb) { const v = Object.entries(tb).map(([k, [n, x, y]]) => [n, Math.round((x - (ta[k]?.[1] || 0)) * 1000 / dt), ((y - (ta[k]?.[2] || 0)) / dt).toFixed(0) + 'ms']).filter(x => x[1] > 3).sort((x, y) => y[1] - x[1]); console.log('  M instructions/s: ' + v.map(x => x.join(' ')).join(', ')); }
  const all = { ginstr: 0, gcycles: 0, mj: 0, wakes: 0 }; res.per = {};
  for (const k in ub) { const v = {}; for (const f in all) { v[f] = +((ub[k][f] - (ua[k]?.[f] || 0)) / dt).toFixed(3); all[f] += v[f]; } if (v.ginstr > .005) res.per[k] = v.ginstr; }
  for (const f in all) res[f] = +all[f].toFixed(3);                 // per second of play; mj a second = mW
  let sum = 0; res.cpu = {}; for (const k in b) if (a[k]) { const v = 100 * (b[k][0] - a[k][0]) / dt; sum += v; if (v > .5) res.cpu[b[k][1]] = +((res.cpu[b[k][1]] || 0) + v).toFixed(1); } res.cpuTotal = +sum.toFixed(1);
  if (process.env.SAMPLE) for (const [pid, [, kind]] of Object.entries(ps())) if (/renderer|gpu/.test(kind)) try { execFileSync('sample', [pid, '1', '-file', `${out}.${name}.${kind}.${pid}.txt`], { stdio: 'ignore' }); } catch {}
  for (let i = 0; i < +SHOTS; i++) await page.screenshot({ path: `${out}.${name}.${i}.png` });
  pacing = false; await pace; if (process.env.PROF) await profile(4); await sleep(900);
  const flicks = []; if (trace) {
  // Delay: a flick of 60 counts at random moments.
  for (let i = 0; i < 10; i++) { flicks.push(await page.evaluate(x => __turn(x, 0), i & 1 ? -60 : 60)); await sleep(380 + Math.random() * 60); }
  await sleep(1100); }
  // The same for a key: from standing, W or S down; the first picture whose camera has moved.
  const keys = []; if (trace) { await page.evaluate(() => { if (!window.__k) addEventListener('keydown', e => { if (!e.repeat) __k.push(performance.now()); }, true); window.__k = []; });
    for (let i = 0; i < 20; i++) { const k = i & 1 ? 'KeyW' : 'KeyS'; await page.keyboard.down(k); await sleep(200); await page.keyboard.up(k); await sleep(650 + Math.random() * 60); } keys.push(...await page.evaluate(() => __k)); await sleep(1100); }
  const mine = logs.slice(from), pt = mine.flatMap(l => l.pt).sort((x, y) => x[0] - y[0]), D = [[], [], []];
  for (const t of flicks) {
    const before = pt.filter(p => p[0] < t).at(-1), end = pt.filter(p => p[0] > t + 280 && p[0] < t + 370)[0]; if (!before || !end) continue;
    const go = end[3] - before[3]; if (Math.abs(go) < .1) continue;
    [.05, .5, .9].forEach((q, i) => { const p = pt.find(p => p[0] > t && (p[3] - before[3]) / go >= q); if (p) D[i].push(p[0] - t); });
  }
  if (trace) {
  res.delay = { n: D[0].length, first: med(D[0]), half: med(D[1]), ninety: med(D[2]) };
  res.keyDelay = (v => ({ n: v.length, half: med(v), all: v.map(x => +x.toFixed(0)).join(' ') }))(keys.map(t => pt.find(p => p[0] > t && p[0] < t + 400 && p[6] > .002)?.[0] - t).filter(x => x > 0));
  // Evenness of the sweep on the screen: change of the turn speed from one picture to the next, against the speed.
  const sw = pt.filter(p => p[0] > t0 && p[0] < t0 + SECS * 1000), av = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
  const uneven = (c, f) => { const v = sw.slice(1).map((p, k) => f * (p[c] - sw[k][c]) / Math.max(1, Math.round((p[5] - sw[k][5]) / 16.667)) * 60); return +(100 * av(v.slice(1).map((x, k) => Math.abs(x - v[k]))) / av(v.map(Math.abs))).toFixed(1) + '% of ' + av(v.map(Math.abs)).toFixed(2) + ' rad/s'; };
  const steps = new Map(sw.filter(p => p.length > 9).map(p => [p[1], p[9]])); res.control = Math.round(100 * [...steps.values()].filter(x => x > .9).length / (steps.size || 1)) + '%';
  res.uneven = uneven(3, 1); res.mouseUneven = uneven(4, .00628); }
  const w = mine.filter(l => l.packets); if (w.length) { const s = k => w.reduce((x, l) => x + (l[k] || 0), 0); res.pairedPct = +(100 * s('paired') / s('d3')).toFixed(1); res.flat = s('flat') + '/' + s('packets'); res.rendererMsPerPicture = +(w.reduce((x, l) => x + l.ms * l.n, 0) / s('n')).toFixed(3); res.k = w.at(-1).look.k; res.bundles = s('made') + ' new of ' + s('runs'); res.slots = w.at(-1).slots; res.held = s('held') + '/' + s('n'); res.stepCost = w.at(-1).cost; }
  console.log(NAME, name, JSON.stringify(res)); all[name] = res;
}
// AB=<n>: n slots of 2 s, the mode switched each time (A B B A), the player pacing and turning all along: both modes see the same play.
// Prints the sums of each mode per second of play and the change, for processes and for the threads that matter.
// MODES: other values of the switch to compare (first = what the change is against).
async function abba(n) {
  const modes = (process.env.MODES || '1,0').split(',').map(Number), N = modes.length;
  let pacing = true; const pace = (async () => { for (let k = 'KeyS'; pacing; k = k === 'KeyW' ? 'KeyS' : 'KeyW') { await page.keyboard.down(k); await sleep(700); await page.keyboard.up(k); } })();
  await page.evaluate(s => __sweep(s, 170), 2.7 * n + 2); await sleep(500);
  const S = modes.map(() => ({})), add = (o, k, v) => { o[k] = (o[k] || 0) + v; }, snap = async () => { const m = ps(), u = JSON.parse(execFileSync('python3', ['tools/mid/rusage.py', '-t', ...Object.keys(m)], { maxBuffer: 1 << 26 }).toString()), c = await cnt(); return { m, u, c }; };
  for (let i = 0; i < n; i++) {
    const q = i % (2 * N), at = q < N ? q : 2 * N - 1 - q, o = S[at]; await page.evaluate(v => { MP_LOOK[2] = v; }, modes[at] | 2); await sleep(350);
    const a = await snap(); await sleep(2000); const b = await snap(); add(o, 'secs', (b.c.t - a.c.t) / 1000);
    add(o, 'steps', b.c.steps - a.c.steps); add(o, 'pictures', b.c.shown - a.c.shown); add(o, 'late', b.c.late - a.c.late);
    for (const k in b.u) { const x = b.u[k], y = a.u[k]; if (!y) continue; add(o, 'cpu ms', 1000 * (b.m[k][0] - a.m[k][0])); for (const [f, q, g] of [['ginstr', 'M instr', 1000], ['gcycles', 'M cycles', 1000], ['mj', 'energy mW', 1]]) add(o, q, (x[f] - y[f]) * g); add(o, 'wakes', x.wakes - y.wakes);
      for (const t in x.threads) { const d = (x.threads[t][1] - (y.threads[t]?.[1] || 0)) * 1000, e = x.threads[t][2] - (y.threads[t]?.[2] || 0); add(o, '- ' + b.m[k][1] + ' ' + (x.threads[t][0] === 'DedicatedWorker thread' ? 'worker ' + t : x.threads[t][0] || 'unnamed'), d); add(o, 'thread ms', e); } }
  }
  pacing = false; await pace; console.log(`${NAME}: ${n} slots of 2 s, per second of play   ${modes.map(m => m & 1 ? 'game' : m ? 'mid+' + m : 'mid').join(' | ')} | change of each`);
  for (const k of [...new Set(S.flatMap(o => Object.keys(o)))]) { if (k === 'secs') continue; const v = S.map(o => (o[k] || 0) / o.secs); if (k[0] === '-' && Math.max(...v) < 8) continue; console.log(`  ${k.padEnd(44)} ${v.map(x => x.toFixed(1).padStart(8)).join(' | ')} | ${v.slice(1).map(x => (100 * (x / v[0] - 1)).toFixed(0) + '%').join(' ')}`); }
}
// What the game culls for (host/band.c): the band in degrees, passes of the portal walk, rooms in the last one.
const bandNow = () => page.evaluate(() => { const M = window.RN_M, b = M._rn_mid_band?.() >>> 2; if (!b) return 'none'; const u = M.HEAPU32, f = new Float32Array(u.buffer, 4 * b, 2); return `${[...f].map(x => (x * 57.2958).toFixed(0))} degrees, pass ${u[b + 3]}, rooms ${u[b + 4]}, repeats ${u[b + 7]}, bad ${u[b + 8]}`; });
const all = {}; if (process.env.WALK) { await page.keyboard.down('KeyW'); await sleep(1000 * process.env.WALK); await page.keyboard.up('KeyW'); }
if (!stop && process.env.AB) await sleep(1000 * (process.env.SETTLE ?? 15));   // the page still compiles and unpacks in its first seconds of play
if (!stop && process.env.AB) await abba(+process.env.AB); else if (!stop) for (const m of (process.env.PHASES || '1game,2mid,3mid,4game').split(',')) await phase(m, /game/.test(m) ? 1 : 0);
if (!stop) { const v = []; for (const m of [1, 0]) { await page.evaluate(x => { MP_LOOK[2] = x; }, m); await sleep(500); v.push(await bandNow()); } console.log(`cull band: game ${v[0]} | mid ${v[1]}`); }
await page.screenshot({ path: `${out}.png` }).catch(() => {});
writeFileSync(`${out}.json`, JSON.stringify({ all, logs })); if (stop) console.log('STOP', stop);
await br.close(); process.exit(stop ? 1 : 0);
