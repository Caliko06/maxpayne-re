#!/usr/bin/env node
// What a visitor with a weak PC and a slow line sees while the page opens: one sheet of pictures per package and kind of visit.
// --cpu 4: every process of the browser runs 10 ms of each 40 (SIGSTOP, SIGCONT), so the engine's workers and the GPU process are 4 times slower too; CDP's own
// throttle reaches the page thread only. --disk 15: each file of the kept world (web/store.js, warm.js, gpu_worker.js: three at once) is read at 15 MB/s, as from an old hard disk;
// without it the disk is this machine's SSD. The line is one HTTP/2 connection with a rate and a round trip.
// Times mean nothing on a busy machine: each visit waits up to 4 minutes for a load under 8 of 10 cores (--busy 1: does not) and its row says the load.
//   node tools/slowboot.mjs --pkg old=build/a,new=build/b [--kinds cold,warm,born] [--mbps 10] [--rtt 80] [--cpu 4] [--runs 3] [--port 5211] [--out dir] [--level part1_level1]
// cold: a new browser. warm: files and compiled code of one earlier visit (menu reached, 20 s). born: that visit played --level and has a kept world (web/born.js).
// --film 0: no wait for the 8 s picture, to count many visits. --click 1 (born): Continue is pressed as soon as it shows; 'played' is when the game moves on. Needs a page with the gate from the first paint.
// The browsers of warm and born are prepared once per package at full speed, kept in --out/prof-*, and copied for each run (--fresh 1 prepares again).
import http2 from 'node:http2'; import { execFileSync, spawn } from 'node:child_process'; import { createHash, X509Certificate } from 'node:crypto';
import { cpus, loadavg } from 'node:os'; import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { join, resolve } from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const a = process.argv, arg = (k, d) => { const i = a.indexOf('--' + k); return i > 0 ? a[i + 1] : d; };
const PKG = arg('pkg').split(',').map(x => x.split('=')), KINDS = arg('kinds', 'cold,warm,born').split(','), RTT = +arg('rtt', 80), CPU = +arg('cpu', 4), RUNS = +arg('runs', 3), PORT = +arg('port', 5211),
  OUT = resolve(arg('out', 'build/slowboot')), LEVEL = arg('level', 'part1_level1'), QUERY = arg('query', ''), LIMIT = +arg('limit', 45) * 1000, AT = [500, 1000, 2000, 4000, 8000], VERBOSE = a.includes('--v'), CLICK = arg('click') === '1', DISK = +arg('disk', 0);
let MBPS = +arg('mbps', 10), rtt = RTT, dir = '';
mkdirSync(OUT, { recursive: true });
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', woff2: 'font/woff2', tsv: 'text/plain' };
const SLOWDISK = `{ const P = globalThis.FileSystemSyncAccessHandle?.prototype, r = P?.read, z = new Int32Array(new SharedArrayBuffer(4)); if (r && typeof document === 'undefined') P.read = function (d, o) { const n = r.call(this, d, o); if (n > 65536) Atomics.wait(z, 0, 0, n / ${DISK * 1000}); return n; }; }\n`;
function local(p, range) {
  if (DISK && /^\/b\/\w+\/(store|warm|gpu_worker)\.js$/.test(p)) return { status: 200, type: TYPES.js, cc: 'public, max-age=31536000, immutable', body: Buffer.concat([Buffer.from(SLOWDISK), readFileSync(join(dir, p))]) };
  const f = join(dir, decodeURIComponent(p === '/' ? '/index.html' : p)), z = p.startsWith('/game-z/') ? ['', 'gzip'] : /^\/(packs|img)\/.*\.br$/.test(p) ? ['', 'br'] : [['.br', 'br'], ['.gz', 'gzip']].find(([x]) => !range && !/^\/packs\//.test(p) && existsSync(f + x));
  if (!z && !existsSync(f)) return { status: 404, body: Buffer.from('') };
  let body = readFileSync(z ? f + z[0] : f), cr; const m = /bytes=(\d+)-(\d*)/.exec(range || '');
  if (m) { const all = body.length, end = Math.min(all - 1, m[2] ? +m[2] : all - 1); body = body.subarray(+m[1], end + 1); cr = `bytes ${m[1]}-${end}/${all}`; }
  return { status: m ? 206 : 200, type: TYPES[p === '/' ? 'html' : p.split('.').pop()], enc: z?.[1], cr, cc: /^\/(b|out|packs|game-z)\//.test(p) ? 'public, max-age=31536000, immutable' : 'no-cache', body };
}
let now_ = ''; const active = []; let tokens = 0, last = performance.now(), sent = 0, log = [];
setInterval(() => {
  const now = performance.now(); tokens = MBPS ? Math.min(tokens + (now - last) * MBPS * 125, MBPS * 12500) : 0; last = now;
  while (active.length && (!MBPS || tokens > 0)) { const s = active.shift(); if (s.st.destroyed) continue; const c = s.body.subarray(s.at, s.at + 16384); s.at += c.length; tokens -= c.length; sent += c.length; if (s.at >= s.body.length) s.st.end(c); else { s.st.write(c); active.push(s); } }
}, 2);
const crt = join(OUT, 'k.pem'); if (!existsSync(crt)) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=localhost', '-keyout', crt, '-out', crt + '.c'], { stdio: 'ignore' });
const SPKI = createHash('sha256').update(new X509Certificate(readFileSync(crt + '.c')).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');       // trusted by its key: Chrome caches nothing from a page with a certificate error
const srv = http2.createSecureServer({ key: readFileSync(crt), cert: readFileSync(crt + '.c') }); srv.on('sessionError', () => {});
srv.on('stream', async (st, h) => {
  st.on('error', () => {}); const p = h[':path'].split('?')[0], iso = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' }, t = Date.now();
  if (rtt) await sleep(rtt);
  if (st.destroyed) return;
  if (h[':method'] === 'POST' || /^\/(crash|coop|room|lobb|relay|ws)/.test(p)) { st.respond({ ':status': 204, ...iso }); return st.end(); }
  const o = local(p, h.range), tag = o.status === 200 ? `"${createHash('sha1').update(o.body).digest('hex')}"` : '';
  if (tag && h['if-none-match'] === tag) { st.respond({ ':status': 304, ...iso, etag: tag, 'cache-control': o.cc }); log.push([p + ' 304', t, Date.now(), 0]); return st.end(); }
  st.respond({ ':status': o.status, ...iso, 'content-type': o.type || 'application/octet-stream', 'content-length': o.body.length, 'cache-control': o.cc, ...(tag ? { etag: tag } : {}), ...(o.enc ? { 'content-encoding': o.enc } : {}), ...(o.cr ? { 'content-range': o.cr } : {}) });
  st.on('close', () => log.push([p + (h.range ? ' ' + h.range : ''), t, Date.now(), o.body.length])); o.body.length ? active.push({ st, body: o.body, at: 0 }) : st.end();
});
await new Promise(ok => srv.listen(PORT, '127.0.0.1', ok));
// Its own process, so this one's work never stretches a turn. New processes of the browser are looked for each 0.5 s; all go on when it ends.
const SLOWER = `import os,signal,subprocess,sys,time
prof,n=sys.argv[1],float(sys.argv[2]); pids=[]; look=0
def each(s):
    for p in pids:
        try: os.kill(p,s)
        except OSError: pass
def end(*a): each(signal.SIGCONT); sys.exit(0)
signal.signal(signal.SIGTERM,end)
while os.getppid()>1:
    t=time.time()
    if t>look:
        look=t+.5; rows=[l.split(None,2) for l in subprocess.run(['ps','-Axo','pid=,ppid=,args='],capture_output=True,text=True).stdout.splitlines()]
        root={r[0] for r in rows if len(r)>2 and '--user-data-dir='+prof in r[2] and 'slower' not in r[2][:7]}; pids=[int(r[0]) for r in rows if len(r)>2 and (r[0] in root or r[1] in root) and 'Chrome' in r[2]]
    each(signal.SIGCONT); time.sleep(.01); each(signal.SIGSTOP); time.sleep(.01*(n-1))
end()`;
const launch = prof => (now_ = prof) && chromium.launchPersistentContext(prof, { executablePath: `${process.env.HOME}/.local/bin/chrome-bot`, headless: true, timeout: 60000, viewport: { width: 1280, height: 720 },
  args: ['--mute-audio', '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-component-update', `--ignore-certificate-errors-spki-list=${SPKI}`] });
const URL_ = `https://localhost:${PORT}/${QUERY}`, kill = prof => { try { execFileSync('pkill', ['-9', '-f', '--', `--user-data-dir=${prof}`]); } catch { /* gone */ } };
const game = p => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return { mode: s?.mode, level: s?.level, ctl: s?.control, fade: s?.flags >> 8 & 15, hp: s?.health, saves: window.MPBorn?.saves || 0 }; }).catch(() => ({}));
const until = async (p, f, ms) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(100)) { const s = await game(p); if (f(s)) return s; } return null; };
const fresh = new Set();
async function prepare(name, kind) {
  const prof = join(OUT, `prof-${name}-${kind}${DISK ? '-disk' + DISK : ''}`); if (existsSync(prof + '.ok') && (arg('fresh') !== '1' || fresh.has(prof))) return prof; fresh.add(prof);
  rmSync(prof, { recursive: true, force: true }); [MBPS, rtt] = [0, 0]; const t = Date.now(), b = await launch(prof), p = b.pages()[0]; p.on('console', m => /^STOP|born:|JS (error|rejection)/.test(m.text()) && console.log('  ' + m.text().slice(0, 200))); p.on('pageerror', e => console.log('  ' + e.message)); await p.goto(URL_);
  if (!await until(p, s => s.mode === 1, 60000)) throw new Error('prepare: no menu');
  if (kind === 'born') { p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 90000), LEVEL).catch(() => {}); if (!await until(p, s => s.saves > 0, 120000)) throw new Error('prepare: nothing kept'); await sleep(3000); }
  else await sleep(12000);
  await p.goto('about:blank'); await sleep(2500); await b.close(); writeFileSync(prof + '.ok', ''); console.log(`prepared ${name} ${kind} in ${((Date.now() - t) / 1000).toFixed(0)} s`); [MBPS, rtt] = [+arg('mbps', 10), RTT]; return prof;
}
async function visit(name, kind, run) {
  const prof = join(OUT, `run-${process.pid}`); rmSync(prof, { recursive: true, force: true });
  if (kind !== 'cold') execFileSync('cp', ['-Rc', await prepare(name, kind), prof]);
  log = []; sent = 0; const b = await launch(prof), p = b.pages()[0], lines = [], frames = [], dog = setTimeout(() => kill(prof), LIMIT + 20000); let slower = null;
  try {
    p.on('console', m => { lines.push([Date.now(), m.text()]); }); p.on('pageerror', e => lines.push([Date.now(), 'pageerror ' + e.message]));
    await p.addInitScript(() => { const m = window.__m = {}; let v; Object.defineProperty(window, 'MPCrash', { configurable: true, get: () => v, set: x => { v = x; const f = x.mark, g = x.funnel; x.mark = (k, t) => { m[k] ??= Math.round(t ?? performance.now()); return f(k, t); }; x.funnel = (e, ...r) => { m[e] ??= Math.round(performance.now()); return g(e, ...r); }; } });
      new PerformanceObserver(l => { for (const e of l.getEntries()) m[e.name === 'first-contentful-paint' ? 'fcp' : 'fp'] = Math.round(e.startTime); }).observe({ type: 'paint', buffered: true });
      console.log('LAB page ' + performance.timeOrigin); });
    const c = await b.newCDPSession(p);
    c.on('Page.screencastFrame', e => { frames.push([e.metadata.timestamp * 1000, e.data]); c.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {}); });
    await c.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 480 });
    if (CPU > 1) slower = spawn('python3', ['-c', SLOWER, prof, CPU], { stdio: 'ignore' });
    await sleep(700); await p.goto(URL_, { waitUntil: 'commit', timeout: 60000 }); let m = {}, t0 = 0, played = 0, pressed = 0; const n0 = s => s.mode === 3 && s.ctl & 1 && s.fade === 1;
    for (const e = Date.now() + LIMIT; Date.now() < e; await sleep(200)) { t0 ||= +/LAB page ([\d.]+)/.exec(lines.find(([, s]) => s.startsWith('LAB page'))?.[1])?.[1] || 0; m = await p.evaluate(() => ({ ...window.__m, now: performance.now(), glass: window.MPBorn?.glassAt, shot: window.MPBorn?.shotAt })).catch(() => m); 
      if (CLICK && kind === 'born') { if (!pressed && await p.evaluate(() => document.getElementById('borngate')?.hidden === false).catch(() => 0)) { await p.keyboard.press('Enter'); pressed = Date.now(); }
        if (pressed && !played && m.glass && n0(await game(p)) && await p.evaluate(() => document.getElementById('borngate').hidden)) { played = Date.now(); await p.screenshot({ path: join(OUT, `played-${name}-${run}.png`) }).catch(() => {}); break; } if (m.stop) break; continue; }
      if ((kind === 'born' && !m.wasm ? m.glass : m.run) || m.stop) break; }
    if (kind !== 'born' && m.run) for (const e = Date.now() + 40000; Date.now() < e && !m.menu; await sleep(100)) if ((await game(p)).mode === 1) m.menu = Date.now() - t0;      // ff is the game's own Loading picture
    if (pressed) Object.assign(m, { pressed: pressed - t0, played: played ? played - t0 : 0 });
    await sleep(arg('film') === '0' ? 100 : Math.max(1500, t0 + AT.at(-1) + 200 - Date.now()));
    const pages = lines.filter(([, s]) => s.startsWith('LAB page')).length, last0 = +lines.filter(([, s]) => s.startsWith('LAB page')).at(-1)?.[1].slice(9), shift = last0 - t0;       // the page reloaded itself: its times count from the first load
    const ends = Object.fromEntries(Object.entries(m).filter(([k, v]) => k !== 'now' && v).map(([k, v]) => [k, Math.round(v + (/menu|pressed|played/.test(k) ? 0 : shift))])), bad = lines.filter(([, s]) => /^STOP|pageerror|^JS (error|rejection)|Aborted\(/.test(s)).map(x => x[1].slice(0, 160));
    if (VERBOSE) writeFileSync(join(OUT, `${name}-${kind}-${run}.log`), [...lines.map(([t, s]) => [t - t0, s]), ...log.map(([u, x, y, n]) => [x - t0, `NET ${u} ${n} B done ${Math.round(y - t0)}`])].sort((x, y) => x[0] - y[0]).map(([t, s]) => `${Math.round(t)} ${s.slice(0, 400)}`).join('\n'));
    return { ends, pages, bad, mb: sent / 1e6, film: AT.map(t => frames.filter(f => f[0] <= t0 + t && f[0] >= t0).at(-1)?.[1] || '') };
  } finally { clearTimeout(dog); slower?.kill(); await sleep(50); await Promise.race([b.close().catch(() => {}), sleep(8000)]); kill(prof); await sleep(300); rmSync(prof, { recursive: true, force: true }); }
}
const rows = []; setTimeout(() => { console.log('slowboot: gave up after --max seconds'); if (now_) kill(now_); process.exit(1); }, +arg('max', 170) * 1000);
for (const kind of KINDS) for (const [name] of PKG) if (kind !== 'cold') { dir = PKG.find(x => x[0] === name)[1]; await prepare(name, kind); }
for (const kind of KINDS) for (let r = 0; r < RUNS; r++) for (const [name, d] of PKG) {
  for (const e = Date.now() + 240000; loadavg()[0] > cpus().length * .8 && Date.now() < e && arg('busy') !== '1';) await sleep(2000);      // someone else's build: later
  dir = d; const load = +loadavg()[0].toFixed(1), v = await visit(name, kind, r).catch(e => ({ ends: {}, bad: [e.message.slice(0, 200)], film: [] })); rows.push({ name, kind, r, load, ...v });
  console.log(`${kind.padEnd(5)} ${name.padEnd(6)} #${r} ${Object.entries(v.ends).map(([k, x]) => `${k} ${(x / 1000).toFixed(2)}`).join('  ')}  loads ${v.pages} ${v.mb?.toFixed(1)} MB  load ${load} ${v.bad.join(' ; ')}`);
}
const title = `${+arg('mbps', 10)} Mbit/s, ${RTT} ms round trip, every thread ${CPU} times slower${DISK ? `, each kept file read at ${DISK} MB/s` : ''}`, tag = `${KINDS.join('-')}-${+arg('mbps', 10)}mbit-${CPU}x${DISK ? `-disk${DISK}` : ''}`;
const html = `<body style="margin:12px;background:#111;color:#ddd;font:13px system-ui"><h3>${title}</h3><table>${rows.map(x => `<tr><td style="width:150px">${x.kind} <b>${x.name}</b> #${x.r}<br>${Object.entries(x.ends).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}`).join('<br>')}${x.pages > 1 ? `<br><b style="color:#f66">loaded ${x.pages} times</b>` : ''}</td>${x.film.map((f, i) => `<td>${AT[i] / 1000} s<br>${f ? `<img width=230 src="data:image/jpeg;base64,${f}">` : '<div style="width:230px;height:129px;background:#fff;color:#000">nothing painted</div>'}</td>`).join('')}</tr>`).join('')}</table>`;
writeFileSync(join(OUT, `sheet-${tag}.html`), html); writeFileSync(join(OUT, `rows-${tag}.json`), JSON.stringify(rows.map(({ film, ...x }) => x), null, 1));
const b = await chromium.launch({ executablePath: `${process.env.HOME}/.local/bin/chrome-bot`, headless: true }), p = await b.newPage({ viewport: { width: 1400, height: 600 } }); await p.setContent(html); await p.screenshot({ path: join(OUT, `sheet-${tag}.jpg`), type: 'jpeg', quality: 70, fullPage: true }); await b.close();
console.log(join(OUT, `sheet-${tag}.jpg`)); process.exit(0);
