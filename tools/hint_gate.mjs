// Stuck hint check (web/hint.js), a tools/webgate.mjs scenario: RN_GATE_SCRIPT=tools/hint_gate.mjs node tools/webgate.mjs
// 'http://127.0.0.1:<port>/?level=part1_level1' 200 build/hint_end.png. No input after the boot click: the hint must show once the
// player has stood 45 s without the next milestone, then go away when that milestone's trigger fires (sent through the RN_JUMP
// mailbox, web/ffwd.js MPFF.send: this proves the arrival path, not that a player can walk there). Shots: build/hint_{shown,gone}.png.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const state = page => page.evaluate(() => {
  const h = window.MPHint, m = document.querySelector('#coop-wp .cw-m.hint'), cap = document.getElementById('coop-cap');
  const r = m && m.style.display !== 'none' ? m.getBoundingClientRect() : null;
  return { state: h?.state, idle: +(h?.idle || 0).toFixed(1), done: h?.done, target: h?.target?.name || '', level: h?.level,
    marker: r ? { x: Math.round(r.x), y: Math.round(r.y), label: m.textContent, off: m.classList.contains('off') } : null,
    caption: cap?.hasAttribute('data-show') ? cap.textContent : '' };
});
async function until(page, pred, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { const s = await state(page); if (pred(s)) return s; }
  throw new Error(`hint_gate: timed out waiting for ${what}: ${JSON.stringify(await state(page))}`);
}
export default async function (page) {
  await sleep(1500);
  await page.mouse.click(640, 450);
  const c = await until(page, s => s.state === 'counting', 150000, 'play (counting)');
  console.log(`hint: counting at idle ${c.idle}s, done ${c.done}, target ${c.target}`);
  const t0 = Date.now();
  const s = await until(page, s => s.state === 'shown' && s.marker, 75000, 'the hint');
  console.log(`hint: shown after ${((Date.now() - t0) / 1000).toFixed(0)} s of counting: ${JSON.stringify(s)}`);
  await sleep(700);
  await page.screenshot({ path: 'build/hint_shown.png' });
  const fired = await page.evaluate(n => window.MPFF.send([`${n}->T_Activate();`], 20000), s.target);
  console.log(`hint: T_Activate ${s.target} -> ${fired}`);
  const g = await until(page, x => x.done > s.done && x.state !== 'shown' && !x.marker, 20000, 'the hint to go');
  console.log(`hint: gone: ${JSON.stringify(g)}`);
  await sleep(700);
  await page.screenshot({ path: 'build/hint_gone.png' });
  console.log('hint: PASS');
}
