// The Intel gen-9 half (web/index.html gen9Arm) with a made-up adapter name: which renderer each half gets on the first visit and after a
// reload, what the beacons say, frame times and a picture. argv: package port arm(0|1) [level] [secs]
import { spawn } from 'node:child_process'; import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , D, P, ARM, LV = 'part1_level1', S = '20'] = process.argv; const srv = spawn('node', ['tools/startup_weight.mjs', D, '--serve', '--port', P], { stdio: 'ignore' }); await sleep(1500);
const b = await launchGate(`http://localhost:${P}`, { profileTag: `-gen9-${ARM}` }), p = b.pages()[0], beacons = []; let bad = 0;
await p.addInitScript(arm => {
  if (!localStorage.getItem('mp.arm9')) localStorage.setItem('mp.arm9', arm);
  const info = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'info');
  Object.defineProperty(GPUAdapter.prototype, 'info', { get() { const i = info.get.call(this); return { vendor: 'intel', architecture: 'gen-9', device: '', description: '', subgroupMinSize: i.subgroupMinSize, subgroupMaxSize: i.subgroupMaxSize }; } });
  const send = navigator.sendBeacon.bind(navigator); navigator.sendBeacon = (u, d) => { d?.text?.().then(t => console.log('BEACON ' + t)); return true; };
}, ARM);
p.on('console', m => { const s = m.text(); if (s.startsWith('BEACON')) { const j = JSON.parse(s.slice(7)); beacons.push(`${j.ev || j.format}:${j.gpu || '-'}:${j.reason || ''}`); } else if (/STOP|gpu\.js: adapter|resume/.test(s)) console.log(s.slice(0, 160)); if (/^STOP/.test(s)) bad++; });
const st = () => p.evaluate(() => { const m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, ctl: g ? m.HEAPU32[g + 351] : 0, shown: window.RN_PACE?.shown, dropped: window.RN_PACE?.dropped, gl: !!navigator.gpu_js, t: performance.now() }; }).catch(() => ({}));
for (let visit = 1; visit <= 2; visit++) {
  await p.goto(`http://localhost:${P}/?nolauncher&level=${LV}&gl=arm9&crash=1`, { waitUntil: 'commit' });
  for (const e = Date.now() + 90000; Date.now() < e && !((await st()).ctl & 1); await sleep(300));
  await sleep(4000); const a = await st(); await sleep((visit === 1 ? +S : 5) * 1000); const c = await st();
  console.log(`visit ${visit}: mode ${c.mode} control ${c.ctl} webgl2 ${c.gl} fps ${((c.shown - a.shown) * 1000 / (c.t - a.t)).toFixed(1)}`);
  if (c.gl !== (ARM === '1') || c.mode !== 3) bad++;
  await p.screenshot({ path: `build/gen9_${ARM}_${visit}.png` });
}
console.log('beacons', beacons.join(' | ')); await b.close(); srv.kill(); process.exit(bad ? 1 : 0);
