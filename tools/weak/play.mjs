// The same stretch of play on a slow PC with few cores (tools/weak/weakcpu.c), one package after another, in the order given.
//   node tools/weak/play.mjs <port> <level> name=<package>[?query] ...     SECS=20 CORES=2 GIPS=3 (thousand million instructions a second of a core) HW=2 (navigator.hardwareConcurrency) ARGS="--..." SHOT=<prefix> FULL=1 (no slowing) SETTLE=5 (slow seconds before measuring; mid=auto needs 48 to decide) PROF=<prefix> LOG=<prefix>
// Prints per run: pictures and game steps a second, pictures later than 25/34/50 ms, the longest freeze, audio silence, CPU ms a second of each thread.
import { spawn, execFileSync } from 'node:child_process'; import { existsSync, rmSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'; import { resolve } from 'node:path'; import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises'; import { launchGate } from '../webgate.mjs';
const E = process.env, [, , PORT, LEVEL, ...L] = process.argv, SECS = +(E.SECS || 20), CORES = E.CORES || 2, GIPS = E.GIPS || 3, HW = +(E.HW || 2), W = resolve('build/wk'); mkdirSync(W, { recursive: true });
if (!existsSync(`${W}/weakcpu`)) for (const a of [['-o', `${W}/weakcpu`], ['-dynamiclib', '-DDYLIB', '-o', `${W}/weakcpu.dylib`]]) execFileSync('clang', ['-O2', '-include', 'signal.h', '-w', 'tools/weak/weakcpu.c', ...a]);
const base = `http://localhost:${PORT}`;
// Stops the profiles and prints each by function.
async function sums(prof) {
  for (const x of await Promise.all(prof.map(async x => ({ name: x.name, r: (await x.ask('Profiler.stop'))?.profile })))) {
    if (!x.r) { console.log(`   ${x.name}: no profile`); continue; }
    const by = new Map(x.r.nodes.map(n => [n.id, { ...n, self: 0 }])), up = new Map(); for (const n of x.r.nodes) for (const c of n.children || []) up.set(c, n.id);
    x.r.samples.forEach((id, k) => { by.get(id).self += x.r.timeDeltas[k] / 1000; }); const self = {}, all = {}, key = n => `${n.callFrame.functionName || '(anon)'}@${n.callFrame.url.split('/').pop().split('?')[0]}:${n.callFrame.lineNumber + 1}:${n.callFrame.columnNumber}`;
    for (const n of by.values()) { const k = key(n); self[k] = (self[k] || 0) + n.self; const seen = new Set(); for (let i = n.id; i; i = up.get(i)) { const q = key(by.get(i)); if (!seen.has(q)) { seen.add(q); all[q] = (all[q] || 0) + n.self; } } }
    const span = (x.r.endTime - x.r.startTime) / 1e6, top = o => Object.entries(o).filter(([k]) => !/^\((idle|root)\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, +(E.TOP || 14)).map(([k, v]) => `${(v / span).toFixed(1)} ${k}`).join(' | ');
    writeFileSync(`${E.PROF}-${x.name.replace(/\W+/g, '_')}.cpuprofile`, JSON.stringify(x.r)); console.log(`   ${x.name}: idle ${((self['(idle)@:0:-1'] || 0) / span / 10).toFixed(0)}%; self ms/s: ${top(self)}\n      with callees: ${top(all)}`);
  }
}
let logNow = () => {}; process.on('SIGTERM', () => { logNow(); process.exit(1); });      // cut from outside: the log so far is written
for (const one of L) {
  const name = one.slice(0, one.indexOf('=')), [dist, q = ''] = one.slice(one.indexOf('=') + 1).split('?'), tag = `-weak-${name}`, mach = `mp.weak.${process.pid}.${name}`;
  if (await fetch(base).then(() => 1, () => 0)) { console.log(`port ${PORT} is taken: a server left by a killed run serves another package`); process.exit(2); }
  const srv = spawn('python3', ['tools/static_server.py', PORT, dist], { stdio: 'ignore' }); for (let n = 0; n < 60 && !await fetch(base).then(r => r.ok, () => 0); n++) await sleep(100);
  const want = readFileSync(`${dist}/index.html`, 'utf8'), got = await fetch(base).then(r => r.text()), pageId = t => /src="(b\/\w+)\//.exec(t)?.[1]; if (pageId(got) !== pageId(want)) { console.log(`${name}: the server gives ${pageId(got)}, not ${pageId(want)} of ${dist}`); srv.kill(); process.exit(2); }
  const cpu = spawn(`${W}/weakcpu`, [mach, CORES, GIPS, '300'], { stdio: ['pipe', 'pipe', 'inherit'] }); let said = ''; cpu.stdout.on('data', d => said += d); await sleep(300);
  const wrap = `${W}/chrome-${name}.sh`; writeFileSync(wrap, `#!/bin/sh\nexport WEAKCPU=${mach} DYLD_INSERT_LIBRARIES=${W}/weakcpu.dylib\nA=$(ls -d "$HOME"/Library/Caches/chrome-bot/chrome/*/chrome-mac-arm64/"Google Chrome for Testing.app" | sort -V | tail -1)\nexec "$A/Contents/MacOS/Google Chrome for Testing" --use-mock-keychain --password-store=basic --autoplay-policy=no-user-gesture-required ${E.ARGS || ''} "$@"\n`); chmodSync(wrap, 0o755); process.env.RN_CHROME = wrap;
  const b = await launchGate(base, { profileTag: tag }), p = b.pages()[0] || await b.newPage(); let stop = ''; const log = []; logNow = () => { if (E.LOG) writeFileSync(`${E.LOG}-${name}.log`, log.join('\n')); };
// TEX=<prefix> (WebGL 2): every mipmapped texture as it lies on the graphics card, to compare two ways of making them (tools/weak/texcmp.mjs)
  if (E.TEX) await p.addInitScript(() => {
    const P = WebGL2RenderingContext.prototype, bind = P.bindTexture, make = P.texStorage2D, del = P.deleteTexture, now = new WeakMap(), all = window.__tex = new Map();
    P.bindTexture = function (t, x) { if (t === 3553) now.set(this, x); return bind.call(this, t, x); };
    P.texStorage2D = function (t, n, f, w, h) { if (t === 3553 && n > 2) all.set(now.get(this), [this, n, w, h]); return make.apply(this, arguments); };
    P.deleteTexture = function (x) { all.delete(x); return del.call(this, x); };
    window.__texDump = () => { const out = []; for (const [x, [gl, n, w, h]] of all) { const f = gl.createFramebuffer(), old = gl.getParameter(gl.FRAMEBUFFER_BINDING); gl.bindFramebuffer(gl.FRAMEBUFFER, f); const lv = {};
      for (const l of [0, 1, 2, 3, 4, 5].filter(l => l < n)) { const a = Math.min(32, w >> l), b = Math.min(32, h >> l); if (!a || !b) continue; gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x, l); const d = new Uint8Array(4 * a * b); gl.readPixels((w >> l) - a >> 1, (h >> l) - b >> 1, a, b, gl.RGBA, gl.UNSIGNED_BYTE, d); lv[l] = Array.from(d); }
      gl.bindFramebuffer(gl.FRAMEBUFFER, old); gl.deleteFramebuffer(f); out.push({ w, h, n, lv }); } return out; };
  });
  const T0 = Date.now(); p.on('console', m => { log.push(E.EARLY ? `${((Date.now() - T0) / 1000).toFixed(2)} ${m.text()}` : m.text()); if (/^STOP|JS error/.test(m.text())) stop ||= m.text(); }); p.on('pageerror', e => { log.push('pageerror ' + e.message); });
  await p.addInitScript(n => Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => n }), HW);
  if (E.EARLY) { if (!E.FULL) cpu.stdin.write(`on ${GIPS}\n`); await sleep(300); cpu.stdin.write('stat\n'); await sleep(100); said = ''; }   // EARLY=1: slow from the first byte on; the table of the boot comes first
  // PROF=<prefix>: a CPU profile of the page's thread and of each worker (V8's sampler), written and summed by function: of the measured seconds, or with EARLY=1 of the level's load.
  const prof = []; let cdp = null;
  const profile = async () => {
    cdp = await b.newCDPSession(p); const kids = []; cdp.on('Target.attachedToTarget', m => kids.push(m)); let id = 1e6; const back = new Map();
    cdp.on('Target.receivedMessageFromTarget', m => { const r = JSON.parse(m.message), k = m.sessionId + r.id; back.get(k)?.(r.result); back.delete(k); });
    const ask = (s, method, params = {}) => new Promise(ok => { const n = ++id; back.set(s + n, ok); cdp.send('Target.sendMessageToTarget', { sessionId: s, message: JSON.stringify({ id: n, method, params }) }).catch(() => ok()); setTimeout(ok, 5000); });
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }); await sleep(500);
    prof.push({ name: 'page', ask: (m, a) => cdp.send(m, a) }, ...kids.map((k, i) => ({ name: `w${i}-${k.targetInfo.title || k.targetInfo.url.split('/').pop()}`.slice(0, 30), ask: (m, a) => ask(k.sessionId, m, a) })));
    for (const x of prof) { x.ask('Profiler.enable'); x.ask('Profiler.setSamplingInterval', { interval: 500 }); x.ask('Profiler.start'); } await sleep(200);   // not awaited: a worker asleep in Atomics.wait answers when it wakes
  };
  const t00 = Date.now(); await p.goto(`${base}/?nolauncher&level=${LEVEL}&step=1&capture=1&born=0&telemetry=0&${q}`, { waitUntil: 'commit' });
  const ctl = () => p.evaluate(() => { const s = window.MPFF?.read?.(); return s?.mode === 3 && (s.flags >> 8 & 15) === 1 && s.control & 1; }).catch(() => 0);
  if (E.PROF && E.EARLY) { while (Date.now() - t00 < 60000 && !log.some(l => /gm_init/.test(l))) await sleep(50); await profile(); }
  while (Date.now() - t00 < (E.EARLY ? 180000 : 90000) && !stop && !log.some(l => /no graphics adapter|SIMD unsupported/.test(l)) && !await ctl()) await sleep(200);
  const boot = (Date.now() - t00) / 1000; if (stop || boot >= (E.EARLY ? 180 : 90) || log.some(l => /no graphics adapter|SIMD unsupported/.test(l))) { console.log(`${name.padEnd(8)} no game after ${boot.toFixed(0)} s: ${stop || await p.evaluate(() => document.body.innerText.slice(0, 300)).catch(() => '')}`.replace(/\n+/g, ' | ')); if (E.SHOT) await p.screenshot({ path: `${E.SHOT}-${name}.png` }).catch(() => 0); if (E.LOG) writeFileSync(`${E.LOG}-${name}.log`, log.join('\n')); await b.close().catch(() => 0); cpu.kill(); srv.kill(); await sleep(300); rmSync(`build/chrome-gate-${PORT}${tag}`, { recursive: true, force: true }); continue; } await p.evaluate(() => window.__mpCoop?.setCheat?.(0, true)).catch(() => 0); if (E.EARLY) { if (E.PROF) { await sums(prof); prof.length = 0; await cdp.detach().catch(() => 0); } cpu.stdin.write('stat\n'); for (let k = 0; k < 50 && !said.includes('\n'); k++) await sleep(20); const u = JSON.parse(said.split('\n')[0]); let all = 0; for (const x of u.threads) all += x[6];
    console.log(`${name.padEnd(8)} control at ${boot.toFixed(1)} s, G instructions ${(all / 1000).toFixed(1)}: ${u.threads.sort((x, y) => y[6] - x[6]).slice(0, 12).map(x => `${x[2] || 'main'}#${x[1] % 1000} ${(x[6] / 1000).toFixed(2)}`).join('; ')}`); } else await sleep(2500);
  if (!E.FULL && !E.EARLY) cpu.stdin.write(`on ${GIPS}\n`); await sleep(+(E.SETTLE ?? (E.EARLY ? 0 : 5)) * 1000); cpu.stdin.write('stat\n');
  if (E.PROF && !E.EARLY) await profile();
  const run = p.evaluate(ms => new Promise(ok => {
    const M = window.RN_M, lite = !M?._rn_gpu_mailbox, box = lite ? 0 : M._rn_gpu_mailbox() >>> 2, I = () => new Int32Array(M.HEAPU8.buffer), T = lite ? 0 : M._rn_telem_addr() >>> 3, A = lite ? 0 : M._rn_audio_ring() >>> 2, d = []; let last = 0;
    Object.defineProperty(window, 'RN_SCREEN_FRAME', { configurable: true, set(f) { if (last) d.push(f.t - last); last = f.t; } });
    const get = () => lite ? { steps: d.length, wait: [0, 0, 0, 0, 0, 0, 0, 0], aud: [0, 0, 0, 0], t: performance.now() } : ({ steps: Atomics.load(I(), box + 2), wait: [0, 1, 2, 3, 4, 5, 6, 7].map(k => M.HEAPF64[T + k]), aud: [0, 1, 4, 5].map(k => Atomics.load(I(), A + k) >>> 0), t: performance.now() }), a = get(), z = 0;
    let n0 = window.RN_PACE?.shown || 0, soft = 0; if (window.MPSoft) soft = setInterval(() => { const n = RN_PACE.shown; if (n !== n0) { n0 = n; window.RN_SCREEN_FRAME = { t: performance.now() }; } }, 3);   // the CPU renderer does not report its pictures
    const t0 = performance.now(); let was = 0; const turn = setInterval(() => { const x = Math.round(700 * Math.sin((performance.now() - t0) / 700)), n = x - was; was = x; if (M?.rnInput && !lite) Atomics.add(I(), (M.rnInput >>> 2) + 2, n); if (window.MP_LOOK) Atomics.add(MP_LOOK, 0, n); }, 8);
    setTimeout(() => { clearInterval(turn); clearInterval(soft); ok({ d, a, b: get(), path: `${window.MP_DEVICE} ${document.getElementById('screen')?.width}x${document.getElementById('screen')?.height}` }); }, ms);
  }), SECS * 1000);
  const keys = (async () => { for (const e = Date.now() + SECS * 1000 - 800; Date.now() < e;) for (const k of ['KeyW', 'KeyS']) { await p.keyboard.down(k); await sleep(700); await p.keyboard.up(k); } })();
  const r = await run; said = ''; cpu.stdin.write('stat\n'); await keys; for (let k = 0; k < 50 && !said.includes('\n'); k++) await sleep(50); const u = JSON.parse(said.split('\n')[0] || '{"threads":[],"ms":1}');
  if (E.PROF && !E.EARLY) await sums(prof);
  if (E.TEX) writeFileSync(`${E.TEX}-${name}.json`, JSON.stringify(await p.evaluate(() => __texDump())));
  if (E.SHOT) await p.screenshot({ path: `${E.SHOT}-${name}.png`, timeout: 20000 }).catch(() => 0); cpu.stdin.write('off\n');
  const s = (r.b.t - r.a.t) / 1000, sort = r.d.slice().sort((x, y) => x - y), at = f => sort[Math.min(sort.length - 1, sort.length * f | 0)]?.toFixed(0), late = n => (100 * r.d.filter(x => x > n).length / Math.max(1, r.d.length)).toFixed(0);
  const kinds = {}; for (const [pid] of u.threads) kinds[pid] ||= /--type=([\w-]+)(?:.*--utility-sub-type=[\w.]*?(\w+)\b)?/.exec(execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).toString())?.slice(1).filter(Boolean).join(':') || 'browser';
  const tot = u.threads.reduce((n, x) => n + x[3], 0) / u.ms, wait = r.b.wait.map((x, k) => ((x - r.a.wait[k]) / (r.b.steps - r.a.steps)).toFixed(1));
  console.log(`${name.padEnd(8)} ${(r.d.length / s).toFixed(1)} pictures/s, ${((r.b.steps - r.a.steps) / s).toFixed(1)} steps/s | picture ms p50 ${at(.5)} p95 ${at(.95)} p99 ${at(.99)} max ${at(1)}, over 25/34/50: ${late(25)}/${late(34)}/${late(50)}% | silence ${(r.b.aud[2] - r.a.aud[2])} of ${r.b.aud[1] - r.a.aud[1]} frames, resyncs ${r.b.aud[3] - r.a.aud[3]} | boot ${boot.toFixed(0)} s ${pageId(got)} ${r.path}${stop ? ' STOP ' + stop.slice(0, 200) : ''}`);
  const ins = u.threads.reduce((n, x) => n + x[6], 0), game = u.threads.reduce((m, x) => /Dedicated/.test(x[2]) && x[6] > (m?.[6] || 0) ? x : m, null) || [];
  console.log(`   ms a step: gpu wait ${wait[0]}, lock main ${wait[1]} other ${wait[2]}, idle ${wait[4]}, screen ${wait[7]} | G instructions/s ${(ins / u.ms).toFixed(2)} of ${E.FULL ? 'all' : (CORES * GIPS).toFixed(1)} | M instructions: a step of the game ${(game[6] / (r.b.steps - r.a.steps)).toFixed(1)}, all the rest a picture ${((ins - game[6]) / r.d.length).toFixed(1)}`);
  console.log(`   CPU ms/s (waiting for a core ms/s, wakes/s, M instr/s): ${u.threads.sort((x, y) => y[6] - x[6]).slice(0, +(E.TOP || 14)).map(x => `${kinds[x[0]]}/${x[2] || 'main'}#${x[1] % 1000} ${[x[3], x[4], x[5], x[6]].map(v => (v / u.ms * 1000).toFixed(0)).join(' ').replace(/ (.*)/, ' ($1)')}`).join('; ')}`);
  if (E.LOG) writeFileSync(`${E.LOG}-${name}.log`, log.join('\n')); await b.close().catch(() => 0); cpu.kill(); srv.kill(); await sleep(300); if (!E.KEEP) rmSync(`build/chrome-gate-${PORT}${tag}`, { recursive: true, force: true });
}
process.exit(0);
