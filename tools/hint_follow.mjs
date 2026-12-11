// A player who follows the stuck hint (web/hint.js) and nothing else, a tools/webgate.mjs scenario:
// RN_GATE_SCRIPT=tools/hint_follow.mjs node tools/webgate.mjs 'http://127.0.0.1:<port>/?level=part1_level1' 240 build/hint_follow.png
// Waits for the marker, then turns the mouse toward it and holds W (USE when it says USE) until the milestone fires.
// FAILs when following the marker never fires it: the hint led the player somewhere the game does not answer.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const look = page => page.evaluate(() => {
  const h = window.MPHint, t = h?.target, m = document.querySelector('#coop-wp .cw-m.hint');
  const r = m && m.style.display !== 'none' ? m.getBoundingClientRect() : null;
  return { state: h?.state, done: h?.done, name: t?.name, r: t?.r, me: (h?.view?.me || []).map(v => +v.toFixed(2)), pos: t?.pos?.map(v => +v.toFixed(2)),
    label: m?.textContent, mx: r ? r.x + r.width / 2 : null, off: !!m?.classList.contains('off'), w: innerWidth };
});
export default async function (page) {
  await sleep(1500);
  await page.mouse.click(640, 450);
  for (const end = Date.now() + 240000; Date.now() < end; await sleep(500)) if ((await look(page)).state === 'shown') break;
  const s0 = await look(page);
  if (s0.state !== 'shown') throw new Error(`hint_follow: no hint: ${JSON.stringify(s0)}`);
  console.log(`hint_follow: shown ${JSON.stringify(s0)}`);
  await page.mouse.click(640, 450);
  let x = 640, best = 1e9, w = false, s = s0;
  for (const end = Date.now() + 40000; Date.now() < end; await sleep(80)) {
    s = await look(page);
    if (s.done > s0.done) break;
    if (s.me.length && s.pos) best = Math.min(best, Math.hypot(s.me[0] - s.pos[0], s.me[2] - s.pos[2]));
    if (s.mx == null) continue;
    const dx = s.mx - s.w / 2, turn = Math.max(-40, Math.min(40, dx * 0.15));
    if (Math.abs(turn) >= 1) { x += turn; await page.mouse.move(x, 450); }
    const go = !s.off && Math.abs(dx) < s.w * 0.2;
    if (go !== w) { w = go; await (go ? page.keyboard.down('KeyW') : page.keyboard.up('KeyW')); }
    if (s.label === 'USE') { await page.keyboard.press('KeyE'); }
  }
  if (w) await page.keyboard.up('KeyW');
  await page.screenshot({ path: 'build/hint_follow.png' });
  console.log(`hint_follow: end ${JSON.stringify(s)} closest ${best.toFixed(2)} m`);
  if (!(s.done > s0.done)) throw new Error(`hint_follow: FAIL, following the marker never fired ${s0.name} (closest ${best.toFixed(2)} m, r ${s0.r})`);
  console.log('hint_follow: PASS');
}
