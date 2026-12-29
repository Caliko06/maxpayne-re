// Every second download of the boot's game pieces breaks once: does the menu still come? argv: package port abort|404
import { spawn } from 'node:child_process'; import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , D, P, BAD = 'abort'] = process.argv; const srv = spawn('node', ['tools/startup_weight.mjs', D, '--serve', '--port', P], { stdio: 'ignore' }); await sleep(1500);
const b = await launchGate(`http://localhost:${P}`, { profileTag: '-cut' + BAD }), p = b.pages()[0], bad = [], L = []; let k = 0, menu = 0;
p.on('console', m => { const s = m.text(); if (/^STOP|^WARN/.test(s)) L.push(s.slice(0, 200)); });
await b.route(/bundle|packs\/.*\.br/, r => { const u = new URL(r.request().url()).pathname; if (k++ % 2 === 0 && !bad.includes(u)) { bad.push(u); return BAD === 'abort' ? r.abort() : r.fulfill({ status: 404 }); } return r.continue(); });
const t0 = Date.now(); await p.goto(`http://localhost:${P}/?nolauncher`, { waitUntil: 'commit' });
for (; Date.now() - t0 < 60000 && !menu; await sleep(100)) { const m = await p.evaluate(() => { const g = window.RN_M?._rn_gamestate_addr?.() >>> 2; return g ? window.RN_M.HEAPU32[g + 3] : 0; }).catch(() => 0); if (m === 1) menu = (Date.now() - t0) / 1000; }
await sleep(3000); console.log(`${BAD}: ${bad.length} broken (${bad.slice(0, 3).join(' ')}), menu ${menu ? 'at ' + menu + ' s' : 'NEVER'}`, L.join(' | ')); await b.close(); srv.kill(); process.exit(menu && !L.some(s => /^STOP/.test(s)) ? 0 : 1);
