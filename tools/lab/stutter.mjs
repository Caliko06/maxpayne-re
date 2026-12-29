// Where play stutters, seen and heard, without a sound: node tools/lab/stutter.mjs <out dir> name=[&query] ...    (run it on the second machine)
// Env: BASE, LEVEL, SECS (40). Per name: <name>.json (time of every shown picture; the sound ring's underruns, resyncs, skips) and <name>.webm, the
// game's own output recorded digitally. Then: node tools/lab/stutter_view.mjs <out dir> name ...   makes the histogram and the spectrograms.
import { chromium } from 'playwright'; import fs from 'node:fs'; import { mute } from './mute.mjs';
const { BASE = 'http://localhost:5261/', LEVEL = 'part3_level4', SECS = '40' } = process.env, [out, ...vars] = process.argv.slice(2), sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'; fs.mkdirSync(out, { recursive: true });
for (const one of vars) { const [, name, q] = /^([\w.-]+)=?(.*)$/.exec(one);
  const b = await chromium.launch({ headless: true, executablePath: process.env.RN_CHROME || undefined, args: '--use-angle=metal --ignore-gpu-blocklist --mute-audio --autoplay-policy=no-user-gesture-required'.split(' ') });
  const c = await b.newContext({ viewport: { width: 852, height: 393 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: UA }); await mute(c);
  await c.addInitScript(() => { const real = AudioNode.prototype.connect; AudioNode.prototype.connect = function (to, ...r) {      // a second way out of the graph, into a recorder
    if (to instanceof AudioDestinationNode && !window.__tape) { const d = to.context.createMediaStreamDestination(); real.call(this, d); window.__tape = d.stream; } return real.call(this, to, ...r); }; });
  const p = await c.newPage(), bad = []; p.on('console', m => { if (/STOP|refused/.test(m.text())) bad.push(m.text().slice(0, 160)); });
  await p.goto(`${BASE}?crash=0&nolauncher=1&nomovies=1&level=${LEVEL}${q}`); const t0 = Date.now(); let ok = 0;
  while (Date.now() - t0 < 120000 && !ok) { await sleep(250); ok = await p.evaluate(() => { const s = MPFF?.read?.(); return s && s.mode === 3 && (s.flags & 3) === 3 && ((s.flags >> 8) & 15) === 1 && (s.control & 1); }).catch(() => 0); }
  await p.touchscreen.tap(430, 60);
  const cpu = +(/cpu=(\d+)/.exec(q)?.[1] || 1), stall = +(/stall=(\d+)/.exec(q)?.[1] || 0);      // &cpu=6: the page's thread 6 times slower. &stall=120: blocked that long every 2 s, the control: stutter_view must find it at 0.5 Hz
  if (cpu > 1) await (await c.newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: cpu });
  if (stall) await p.evaluate(ms => setInterval(() => { const t = performance.now(); while (performance.now() - t < ms); }, 2000), stall);
  const rec = p.evaluate(async secs => { const T = [], raf = []; let last = RN_PACE.shown, on = true; const t0 = performance.now();
    const M = window.RN_M, hdr = M?._rn_audio_ring ? M._rn_audio_ring() >>> 2 : 0, ring = () => hdr ? [...M.HEAPU32.subarray(hdr, hdr + 10)] : null, a0 = ring();
    const chunks = []; let mr; if (window.__tape) { mr = new MediaRecorder(window.__tape, { audioBitsPerSecond: 192000 }); mr.ondataavailable = e => chunks.push(e.data); mr.start(1000); }
    const tick = t => { raf.push(+(t - t0).toFixed(2)); const s = RN_PACE.shown; if (s !== last) { T.push([+(performance.now() - t0).toFixed(2), s - last]); last = s; } if (on) requestAnimationFrame(tick); }; requestAnimationFrame(tick);
    await new Promise(r => setTimeout(r, secs * 1000)); on = false; const a1 = ring(); let tape = '';
    if (mr) { await new Promise(r => { mr.onstop = r; mr.stop(); }); const u = new Uint8Array(await new Blob(chunks).arrayBuffer()); for (let i = 0; i < u.length; i += 8192) tape += String.fromCharCode(...u.subarray(i, i + 8192)); tape = btoa(tape); }
    return { muted: !!window.__MUTED, shown: T, raf, ring: a0 && a1 ? a1.map((x, i) => x - a0[i]) : null, tape }; }, +SECS);
  const keys = ['KeyW', 'KeyD', 'KeyW', 'KeyA', 'KeyS']; for (let i = 0; Date.now() && i < +SECS / 2 - 1; i++) { const k = keys[i % 5]; await p.keyboard.down(k); await sleep(1900); await p.keyboard.up(k); }
  const r = await rec; if (r.tape) fs.writeFileSync(`${out}/${name}.webm`, Buffer.from(r.tape, 'base64')); r.tape = r.tape.length; fs.writeFileSync(`${out}/${name}.json`, JSON.stringify({ name, q, level: LEVEL, control: ok, bad, ...r }));
  console.log(name, ok ? 'control' : 'NO CONTROL', 'muted', r.muted, 'pictures', r.shown.length, 'tape', r.tape, 'ring', JSON.stringify(r.ring), bad); await b.close(); }
