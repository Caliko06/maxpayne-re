// The way from one level to the next, as a player meets it: LEVEL is played for PLAY seconds, then the game is asked for NEXT (DEV=phone: an Android phone's page); seconds from there until NEXT is on screen.
import { chromium, devices } from 'playwright';
const { BASE, LEVEL = 'part1_level1', NEXT = 'part1_level1b', PLAY = '30', NAME = 'a' } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms));
const b = await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(process.env.RN_CHROME ? { executablePath: process.env.RN_CHROME } : {}) });
const p = await (await b.newContext(process.env.DEV === 'phone' ? devices['Pixel 7 landscape'] : { viewport: { width: 1280, height: 720 } })).newPage(), bad = []; p.on('console', m => { if (/STOP|Error/.test(m.text())) bad.push(m.text().slice(0, 140)); }); p.on('pageerror', e => bad.push('PE ' + e.message));
await p.goto(`${BASE}?crash=0&nolauncher=1&nomovies=1&level=${LEVEL}${process.env.Q || ""}`); const st = () => p.evaluate(() => { const s = MPFF?.read?.(); return s && { m: s.mode, f: s.flags & 3, l: s.level }; }).catch(() => 0);
const until = async (l, ms) => { const t = Date.now(); while (Date.now() - t < ms) { const s = await st(); if (s && s.m === 3 && s.f === 3 && s.l === l) return (Date.now() - t) / 1000; await sleep(50); } return -1; };
const first = await until(LEVEL, 60000); await sleep(+PLAY * 1000);
const t0 = Date.now(); p.evaluate(l => MPFF.send([`maxpayne_gamemode->gm_init(${l});`, 'x_modeswitch->s_modeswitch(game);', '!@skipcomic'], 60000), NEXT).catch(() => {}); const s = await until(NEXT, 60000);
console.log(NAME, LEVEL, first.toFixed(1), 's |', NEXT, s < 0 ? 'NOT UP' : s.toFixed(1) + ' s', '| errors', bad.length, bad.slice(0, 2)); await b.close();
