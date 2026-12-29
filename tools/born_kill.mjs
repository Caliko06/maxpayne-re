// The browser is killed (-9) at random moments, again and again, also while a new level is being written: every next visit must open on a
// whole world no older than the last save.   node tools/born_kill.mjs [port] [level] [kills] [query] [level to change to at every 3rd]
// DIST=build/public-cdn tests a package.
import { spawn, spawnSync } from 'node:child_process'; import { homedir } from 'node:os'; import { mkdirSync, rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const [, , PORT = '6180', LEVEL = 'part1_level1', KILLS = '9', Q = '', NEXT = 'part1_level4'] = process.argv, prof = `build/chrome-gate-${PORT}-kill`;
mkdirSync('build/moment', { recursive: true }); rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', process.env.DIST ? ['tools/static_server.py', PORT, process.env.DIST] : ['tools/serve.py', homedir() + '/Games/maxpayne-cc', PORT], { stdio: 'ignore' }), base = `http://localhost:${PORT}`;
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
let b, p, stop = '', bad = 0, saves = [];
const open = async (url, init) => {
  b = await launchGate(base, { profileTag: '-kill' }); p = b.pages()[0]; stop = ''; saves = [];
  p.on('console', m => { const s = m.text(); if (/^STOP|born: (failed|not)|RuntimeError|Aborted/i.test(s)) console.log('  ' + s.slice(0, 300)); if (/^STOP|RuntimeError|Aborted|born: failed/.test(s)) stop ||= s; if (s.startsWith('KEPT ')) saves.push(JSON.parse(s.slice(5))); });
  p.on('pageerror', e => { stop ||= e.message; });
  await p.addInitScript(j => { if (j) sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j } }));
    let was = null; setInterval(() => { const l = window.MPBorn?.last; if (l && l !== was) { was = l; const s = MPFF.read(); console.log('KEPT ' + JSON.stringify({ level: l.level, seq: l.seq, whole: !!l.whole, ms: l.ms })); } }, 5); }, init);
  await p.goto(base + url, { waitUntil: 'commit' });
};
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return s ? { mode: s.mode, fade: s.flags >> 8 & 15, ctl: s.control, hp: s.health, level: s.level, pos: s.pos, shown: window.RN_PACE?.shown, seq: MPBorn.seq } : {}; }).catch(() => ({}));
const play = async () => { let s = {}; for (const e = Date.now() + 60000; Date.now() < e && !stop; await sleep(50)) { s = await st(); if (s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0) break; } return s; };
await open(`/?nolauncher&born_every=0.5${Q}`, `maxpayne_gamemode->gm_init(${LEVEL});|x_modeswitch->s_modeswitch(game);|!@skipcomic`); await play();
for (const e = Date.now() + 15000; Date.now() < e && !saves.length; await sleep(50)); await sleep(1500);
let last = saves[saves.length - 1]; const glass = []; if (!last) { console.log('FAIL nothing was kept in 15 s'); bad = true; }
for (let k = 1; k <= +KILLS && !bad; k++) {
  spawnSync('pkill', ['-9', '-f', `chrome-gate-${PORT}-kill`]); await b.close().catch(() => {}); await sleep(700);
  await open(`/?born_every=0.5${Q}`);
  for (const e = Date.now() + 15000; Date.now() < e && !await p.evaluate(() => !!window.MPBorn?.glassAt && !document.getElementById('borngate').hidden).catch(() => 0); await sleep(30));
  const g = await p.evaluate(() => ({ glass: MPBorn.glassAt, seq: MPBorn.seq, found: MPBorn.on })).catch(() => ({})), w = await st();
  let ok = g.glass > 0 && g.seq >= last.seq && w.hp > 0 && !stop, how = `seq ${g.seq} (last seen ${last.seq}), ${w.level} hp ${w.hp}, drawn ${g.glass?.toFixed(0)} ms`; glass.push(Math.round(g.glass));
  if (ok) {
    await p.click('#borngate .go'); await p.keyboard.down(k % 2 ? 'w' : 's'); await sleep(900); await p.keyboard.up(k % 2 ? 'w' : 's');
    const m = await st(); ok = m.shown > w.shown + 20 && !stop; how += `, plays (${m.shown - w.shown} pictures)`;
    if (k % 3 === 0) { const to = w.level === NEXT ? LEVEL : NEXT; p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 60000), to).catch(() => {}); for (const e = Date.now() + 60000; Date.now() < e && (await st()).level !== to; await sleep(50)); await play(); how += `, now in ${to}`; }
    const wait = Math.round(Math.random() * 1500); await sleep(wait); how += `, killed ${wait} ms later`;
    if (saves.length) last = saves[saves.length - 1]; else last = { seq: g.seq };
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} kill ${k}: ${how} ${stop}`); bad ||= !ok;
}
console.log(`${bad ? 'FAIL' : 'PASS'} ${glass.length} kills; first picture ${glass.join(' ')} ms`);
await b.close().catch(() => {}); srv.kill(); rmSync(prof, { recursive: true, force: true }); process.exit(bad ? 1 : 0);
