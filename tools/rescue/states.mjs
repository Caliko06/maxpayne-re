// What the engine says of itself while it starts, loads and shows a comic: one line per change of state.
// node tools/rescue/states.mjs <url base> <secs> <query> [RN_JUMP lines as the handed pick]
import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , base, secs = '40', Q = '', jump = ''] = process.argv, b = await launchGate(base, { profileTag: '-states' }), p = b.pages()[0];
if (jump) await p.addInitScript(j => { if (!sessionStorage.mpOnce) { sessionStorage.mpOnce = 1; sessionStorage.setItem('mp.pick', JSON.stringify({ env: { RN_JUMP: j }, opts: {} })); } }, jump);
await p.addInitScript(() => { const T = window.__st = []; let last = ''; setInterval(() => { const s = window.MPFF?.read?.(); const k = [typeof appFsm === 'object' ? appFsm.phase : '-', s?.mode, 'f' + s?.flags?.toString(16), 'c' + s?.control, 'hp' + Math.round(s?.health || 0), s?.level || '-', s?.next || '-'].join(' '); if (k !== last) { last = k; T.push((performance.now() / 1000).toFixed(2) + ' ' + k); } }, 30); });
await p.goto(`${base}/?nolauncher${Q}`, { waitUntil: 'commit' }); await sleep(+secs * 1000);
console.log((await p.evaluate(() => window.__st)).slice(0, 60).join('\n')); await b.close(); process.exit(0);
