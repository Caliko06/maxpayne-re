// One timed level entry, headless and muted (tools/level_pack.py record): every page line with ms since navigation, each
// game state change (mode, level up, player, fade, control, level), and the game/ and packs/ responses (RN_REQOUT, JSON rows
// [ms, status, content-length, url, range]). Usage: node tools/level_pack.mjs <url> <secs> [secs after control]
import { launchGate } from './webgate.mjs';
import fs from 'node:fs';
const url = process.argv[2], secs = +(process.argv[3] || 150), tail = +(process.argv[4] || 3);
const touch = !!process.env.RN_TOUCH && process.env.RN_TOUCH !== '0';
const browser = await launchGate(url, { touch, profileTag: process.env.RN_PTAG || '' });
const page = browser.pages()[0] || await browser.newPage();
const t0 = Date.now(), T = () => String(Date.now() - t0).padStart(7);
page.on('console', m => console.log(`${T()} | ${m.text().slice(0, 300)}`));
page.on('pageerror', e => console.log(`${T()} | pageerror: ${e.message}`));
const reqs = [];
browser.on('response', r => { try { const u = r.url(); if (!/\/(game|packs)\//.test(u)) return; const h = r.headers();
  reqs.push([Date.now() - t0, r.status(), +(h['content-length'] || 0), u.replace(/^https?:\/\/[^/]+/, ''), r.request().headers().range || '']); } catch {} });
await page.goto(url);
if (!touch) await page.mouse.click(640, 450);
let last = '', ctlAt = 0;
while (Date.now() - t0 < secs * 1000) {
  const s = await page.evaluate(() => {
    const M = window.RN_M; if (!M || !M._rn_gamestate_addr) return null;
    const b = M._rn_gamestate_addr() >>> 2; if (!b) return null;
    const u = M.HEAPU32, u8 = M.HEAPU8, str = at => { let s = ''; for (let k = 0; k < 32 && u8[at + k]; k++) s += String.fromCharCode(u8[at + k]); return s; };
    const boot = document.getElementById('boot');
    return `mode ${u[b + 3]} up ${u[b + 4] & 1} player ${(u[b + 4] >> 1) & 1} fade ${(u[b + 4] >> 8) & 15} ctl ${u[b + 351] & 1} level '${str((b + 32) * 4)}' curtain ${boot && boot.style.display !== 'none' ? 1 : 0}`;
  }).catch(() => null);
  if (s && s !== last) { last = s; console.log(`${T()} # ${s}`); }
  if (s && / mode 3 up 1 player 1 fade 1 ctl 1 /.test(' ' + s)) { if (!ctlAt && (!process.env.RN_CTLLEVEL || s.includes(`'${process.env.RN_CTLLEVEL}'`))) ctlAt = Date.now(); }
  if (ctlAt && Date.now() - ctlAt > tail * 1000) break;
  await new Promise(r => setTimeout(r, 50));
}
console.log(`${T()} # end ${ctlAt ? 'control at ' + (ctlAt - t0) + ' ms' : 'NO CONTROL'}`);
if (process.env.RN_REQOUT) fs.writeFileSync(process.env.RN_REQOUT, JSON.stringify(reqs));
await browser.close();
