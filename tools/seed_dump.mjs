// The running game at the first control of a level, as the files of OPFS born/ (web/store.js), for tools/firstframe_seed.mjs.
//   URL=http://localhost:5352/ DUMP=build/seed-dump [LEVEL=part0_level1] [SIZE=1920x1080] [PHONE=1] [LANG_=en-US] node tools/seed_dump.mjs
// The usual start in a clean profile, the level as the menu's New Game asks for it, its comic and camera ride skipped as a player skips them; one save; then the page goes and the files are read out.
import { chromium } from 'playwright'; import { mkdirSync, openSync, writeSync, closeSync, rmSync } from 'node:fs'; import { mute } from './lab/mute.mjs';
const { URL: base, DUMP, LEVEL = 'part0_level1', PHONE = '0', LANG_ = 'en-US', SIZE = PHONE === '1' ? '1388x640' : '1920x1080', RN_CHROME } = process.env, [w, h] = SIZE.split('x').map(Number), sleep = ms => new Promise(r => setTimeout(r, ms));
const phone = PHONE === '1';
const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(RN_CHROME ? { executablePath: RN_CHROME } : {}) });
const x = await b.newContext({ viewport: { width: w, height: h }, screen: { width: w, height: h }, locale: LANG_ }); await mute(x);
const p = await x.newPage(), bad = []; p.on('console', m => { if (/STOP|born: not/.test(m.text())) bad.push(m.text().slice(0, 300)); }); p.on('pageerror', e => bad.push(e.message));
const state = () => p.evaluate(() => { const s = globalThis.MPFF?.read?.(); return s && { mode: s.mode, up: (s.flags & 3) === 3, fade: s.flags >> 8 & 15, ctl: s.control & 1, level: s.level, hp: s.health, skip: !!document.getElementById('mp-skip')?.classList.contains('on') }; }).catch(() => null);
const until = async (f, s, each) => { for (const e = Date.now() + s * 1000; Date.now() < e; await sleep(60)) { const v = await state(); if (v && f(v)) return v; if (v) await each?.(v); if (bad.length) break; } console.error('seed_dump: gave up', await state(), bad); await b.close(); process.exit(1); };
const t0 = Date.now(), at = () => ((Date.now() - t0) / 1000).toFixed(1);
// Phone seed: 384 MB wasm / 288 MB guest (fits both ultralite 384 MB and compact 512 MB), compact quality (RN_QUALITY=1, no HD, 512px maxtex),
// plain RGBA/BGRA textures (jtex=0 -> works on both iPhone WebGL 2 and Android WebGPU/WebGL 2), no cursor + auto-aim.
const phoneQ = phone ? `&device=phone&profile=ultralite&grow=0&jtex=0&env=RN_QUALITY=1,RN_FILECACHE_MB=16,RN_NOCURSOR=1,RN_AUTOAIM=auto,RN_SCREEN=${w}x${h}` : '';
await p.goto(base + (base.includes('?') ? '&' : '?') + 'crash=0&seed=0&born_every=9999' + phoneQ); await until(v => v.mode === 1 && v.fade === 1, 60); console.log('menu', at());
p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);'], 120000), LEVEL).catch(() => {});
let last = 0; const s = await until(v => v.level === LEVEL && v.mode === 3 && v.up && v.fade === 1 && v.ctl && v.hp > 0, 150, async v => { if (v.skip && Date.now() - last > 1500) { last = Date.now(); await p.keyboard.press('Enter', { delay: 80 }); } });
console.log('control', at());
await p.evaluate(() => window.RN_M && 0); await sleep(+(process.env.SETTLE || 600));      // the fades and the packing of the last textures end
const r = await p.evaluate(async i => { const save = MPBorn.save; const r = await save({ level: i.level, hp: i.hp }); MPBorn.save = () => Promise.reject(new Error('one save')); return r; }, s);
console.log('kept', JSON.stringify(r)); await p.screenshot({ path: DUMP.replace(/\/$/, '') + '.png' });
await p.goto(new URL('robots.txt', base).href); await sleep(500);
rmSync(DUMP, { recursive: true, force: true }); mkdirSync(DUMP, { recursive: true });
const names = await p.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'), o = []; for await (const [n, f] of d) if (!/^engine/.test(n)) o.push([n, (await f.getFile()).size]); return o; });
for (const [n, size] of names) {
  const f = openSync(`${DUMP}/${n}`, 'w'), STEP = 6 << 20;
  for (let o = 0; o < size; o += STEP) writeSync(f, Buffer.from(await p.evaluate(async ([n, a, b]) => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('born'), u = new Uint8Array(await (await (await d.getFileHandle(n)).getFile()).slice(a, b).arrayBuffer()); let s = ''; for (let k = 0; k < u.length; k += 32768) s += String.fromCharCode(...u.subarray(k, k + 32768)); return btoa(s); }, [n, o, o + STEP]), 'base64'));
  closeSync(f);
}
console.log('dump', DUMP, names.map(([n, s]) => `${n} ${(s / 1e6).toFixed(1)}`).join(', '), 'MB', at() + ' s'); await b.close();
