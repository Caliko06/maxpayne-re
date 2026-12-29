// What a visitor of one language really sees: the main menu, the opening story with its subtitles, the first control and the Esc menu, as pictures.
//   URL=https://maxpayne.cc/ LANG_=pl-PL OUT=build/lang/pl node tools/lab/lang_shots.mjs      (a clean profile, the browser's language only, as a first visit)
import { chromium } from 'playwright'; import { mkdirSync } from 'node:fs'; import { mute } from './mute.mjs';
const { URL: base, LANG_ = 'pl-PL', OUT = 'build/lang', RN_CHROME, SIZE = '1280x720' } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms)), [width, height] = SIZE.split('x').map(Number);
mkdirSync(OUT, { recursive: true });
const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(RN_CHROME ? { executablePath: RN_CHROME } : {}) });
const x = await b.newContext({ viewport: { width, height }, locale: LANG_ }); await mute(x); const p = await x.newPage(), said = [];
p.on('console', m => { const s = m.text(); if (/STOP|Error|subs|lang/i.test(s)) said.push(s.slice(0, 200)); }); p.on('pageerror', e => said.push('PE ' + e.message));
const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(); return s ? { mode: s.mode, fade: s.flags >> 8 & 15, level: s.level, control: s.control & 1, skip: !!document.getElementById('mp-skip')?.classList.contains('on'), lang: window.MP_LANG, sub: document.querySelector('#subs')?.textContent || '' } : { lang: window.MP_LANG }; }).catch(() => ({}));
const shot = n => p.screenshot({ path: `${OUT}/${n}.png` });
await p.goto(base + '?crash=0&seed=0', { waitUntil: 'commit' }); const t0 = Date.now(); let s = {};
while (Date.now() - t0 < 120000 && !(s.mode === 1 && s.fade === 1)) { s = await st(); await sleep(100); }
await sleep(1500); await shot('1_menu'); console.log('menu', JSON.stringify(s));
p.evaluate(() => MPFF.send(['maxpayne_gamemode->gm_init(startup_level);', 'x_modeswitch->s_modeswitch(game);'], 120000)).catch(() => {});
let story = 0, subs = [];
while (Date.now() - t0 < 200000 && !s.control) { s = await st(); if (s.sub && !subs.includes(s.sub)) subs.push(s.sub); if (s.skip && !story) { await sleep(6000); await shot('2_story'); story = 1; s = await st(); if (s.sub) subs.push(s.sub); } if (s.skip && story) await p.keyboard.press('Enter', { delay: 60 }); await sleep(250); }
await sleep(2500); await shot('3_control'); console.log('control', JSON.stringify(s));
await p.keyboard.press('Escape'); await sleep(2500); await shot('4_esc'); console.log('subtitle lines seen:', JSON.stringify(subs.slice(0, 6)));
for (const l of said.slice(0, 12)) console.log('  ' + l); await b.close();
