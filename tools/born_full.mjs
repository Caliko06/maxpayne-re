// The browser has no more room for this site while the player saves (F5): the save must be written, the kept world gives its room back, the
// game goes on. EARLY=1: before any world is kept, when only the renderer's texture file is there.
//   node tools/born_full.mjs [port] [dist] [level] [query]
import { spawn } from 'node:child_process'; import { rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const [, , PORT = '6188', DIST = 'build/public-cdn', LEVEL = 'part1_level1', Q = ''] = process.argv, EARLY = !!process.env.EARLY, prof = `build/chrome-gate-${PORT}-full`;
rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', ['tools/static_server.py', PORT, DIST], { stdio: 'ignore' }), base = `http://localhost:${PORT}`;
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
const b = await launchGate(base, { profileTag: '-full' }), p = await b.newPage(); let bad = 0, stop = '', full = '';
const check = (ok, s) => { console.log((ok ? 'PASS ' : 'FAIL ') + s); if (!ok) bad = 1; };
p.on('pageerror', e => { stop ||= e.message; }); p.on('console', m => { const s = m.text(); if (/^STOP|born: |quota|not written/.test(s)) console.log('  ' + s.slice(0, 220)); if (/^STOP/.test(s)) stop ||= s; if (/\[quota\]/.test(s)) full ||= s; });
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return { mode: s?.mode, fade: s?.flags >> 8 & 15, ctl: s?.control, hp: s?.health, level: s?.level, kept: window.MPBorn?.saves || 0, shown: window.RN_PACE?.shown }; }).catch(() => ({}));
const until = async (f, ms) => { for (const e = Date.now() + ms; Date.now() < e && !stop; await sleep(60)) { const s = await st(); if (f(s)) return s; } return null; };
// every file of this site: [path, bytes]
const files = () => p.evaluate(async () => { const o = []; const go = async (d, at) => { for await (const [n, h] of d.entries()) if (h.kind === 'directory') await go(h, at + n + '/'); else o.push([at + n, await h.getFile().then(f => f.size, () => -1)]); }; await go(await navigator.storage.getDirectory(), ''); return o; });
const mb = (l, a) => l.filter(x => x[0].startsWith(a)).reduce((s, x) => s + Math.max(0, x[1]), 0) / 1048576;
await p.addInitScript(l => { sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: `maxpayne_gamemode->gm_init(${l});|x_modeswitch->s_modeswitch(game);|!@skipcomic` } })); }, LEVEL);
await p.goto(base + `/?nolauncher&born_every=${EARLY ? 900 : 2}&${Q}`, { waitUntil: 'commit' });
check(await until(s => s.mode === 3 && s.fade === 1 && s.ctl & 1 && s.hp > 0 && (EARLY || s.kept > 0), 90000), `${LEVEL}: playing, ${EARLY ? 'no world yet' : 'the world is kept'}`); if (EARLY) await sleep(1500);
let l = await files(); console.log('  ' + l.filter(x => x[1] > 1 << 20).map(x => `${x[0]} ${(x[1] / 1048576).toFixed(0)} MB`).join(', ')); check(mb(l, 'born/') < 700, `the kept world takes ${mb(l, 'born/').toFixed(0)} MB of the disk (limit 700)`);
const c = await b.newCDPSession(p), u = await p.evaluate(() => navigator.storage.estimate().then(e => e.usage)); await c.send('Storage.overrideQuotaForOrigin', { origin: base, quotaSize: u + 4096 });
const had = l.filter(x => x[0].startsWith('save/')).length; await p.focus('#screen').catch(() => {}); await p.keyboard.press('F5', { delay: 100 }); await sleep(EARLY ? 7000 : 5000);
l = await files(); const saves = l.filter(x => /^save\/.*\.mps$/.test(x[0]) && x[1] > 1000);
check(saves.length > 0 && l.filter(x => x[0].startsWith('save/')).length > had && !full, `F5 on a full disk: ${saves.map(x => `${x[0]} ${(x[1] / 1024).toFixed(0)} KB`).join(', ') || 'NO save'}; the kept world now takes ${mb(l, 'born/').toFixed(0)} MB`);
const s0 = await st(); await sleep(1500); const s1 = await st(); check(s1.shown > s0.shown + 40 && !stop, `the game goes on (${s1.shown - s0.shown} pictures in 1.5 s) ${stop}`);
console.log(bad ? 'FAIL' : 'PASS all'); await b.close(); srv.kill(); rmSync(prof, { recursive: true, force: true }); process.exit(bad);
