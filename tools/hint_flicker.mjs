// Stuck hint as a real player meets it (Reddit 2026-12-08: "flickering boxes with 6M"), a tools/webgate.mjs scenario:
// RN_GATE_SCRIPT=tools/hint_flicker.mjs node tools/webgate.mjs 'http://127.0.0.1:<port>/?level=part1_level1' 200 build/hint_fl.png
// Waits for the hint, then stands, looks around and walks while a per-frame sampler counts the marker's show/hide flips and
// MPHint state changes. A marker that flips more than twice in a phase without the milestone firing FAILs.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const st = page => page.evaluate(() => ({ state: window.MPHint?.state, idle: +(window.MPHint?.idle || 0).toFixed(1), target: window.MPHint?.target?.name }));
async function until(page, pred, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { const s = await st(page); if (pred(s)) return s; }
  throw new Error(`hint_flicker: timed out waiting for ${what}: ${JSON.stringify(await st(page))}`);
}
const sampler = () => {
  const r = { frames: 0, flips: 0, states: 0, labels: new Set(), why: {}, last: null, lastState: null };
  window.__fl = r;
  const f = () => {
    const m = document.querySelector('#coop-wp .cw-m.hint'), vis = !!m && m.style.display !== 'none';
    const s = window.MPHint?.state;
    if (r.last !== null && vis !== r.last) r.flips++;
    if (r.lastState !== null && s !== r.lastState) { r.states++; const k = `${r.lastState}->${s}`; r.why[k] = (r.why[k] || 0) + 1; }
    r.last = vis; r.lastState = s; r.frames++;
    if (vis) r.labels.add(m.textContent);
    requestAnimationFrame(f);
  };
  requestAnimationFrame(f);
};
const take = page => page.evaluate(() => { const r = window.__fl, o = { frames: r.frames, flips: r.flips, states: r.states, why: r.why, labels: [...r.labels].slice(0, 8) };
  r.frames = r.flips = r.states = 0; r.why = {}; r.labels = new Set(); return o; });

export default async function (page) {
  await sleep(1500);
  await page.mouse.click(640, 450);
  await until(page, s => s.state === 'counting', 150000, 'play (counting)');
  const s = await until(page, s => s.state === 'shown', 75000, 'the hint');
  const tgt = () => page.evaluate(() => { const h = window.MPHint, t = h?.target; return t && { name: t.name, i: t.i, done: h.done, en: t.enabled, fired: t.fired, r: +t.r.toFixed(2), room: t.room, pos: t.pos.map(v => +v.toFixed(1)), steps: h.steps.slice(0, 4).map(x => x.t) }; });
  console.log(`hint_flicker: shown, target ${JSON.stringify(await tgt())}`);
  await page.evaluate(sampler);
  await page.evaluate(() => { const c = document.getElementById('coop-cap'); window.__caps = 0;
    new MutationObserver(() => { if (c.hasAttribute('data-show')) window.__caps++; }).observe(c, { attributes: true, childList: true, subtree: true }); });
  await page.mouse.click(640, 450);   // the canvas takes the keys (web/input.js pointerdown -> focus)
  const me = () => page.evaluate(() => (window.MPHint?.view?.me || []).map(v => +v.toFixed(1)));
  let bad = 0;
  const phase = async (name, fn) => {
    await take(page);
    await fn();
    const o = await take(page);
    console.log(`hint_flicker: ${name}: ${JSON.stringify(o)} me ${JSON.stringify(await me())}`);
    o.caps = await page.evaluate(() => { const n = window.__caps || 0; window.__caps = 0; return n; });
    if (o.flips > 2) bad++;
  };
  await phase('stand 6s', () => sleep(6000));
  await page.screenshot({ path: 'build/hint_fl_stand.png' });
  await phase('look 6s', async () => {
    for (let k = 0; k < 60; k++) { await page.mouse.move(640 + (k % 20 < 10 ? 25 : -25) * (k % 10), 450); await sleep(100); }
  });
  await page.screenshot({ path: 'build/hint_fl_look.png' });
  await phase('weapon wheel 6s', async () => { for (let k = 0; k < 12; k++) { await page.mouse.wheel(0, k % 2 ? 120 : -120); await sleep(500); } });
  await phase('shoot 4s', async () => { for (let k = 0; k < 8; k++) { await page.mouse.down(); await sleep(120); await page.mouse.up(); await sleep(380); } });
  await phase('jump+dodge 4s', async () => { for (const k of ['Space', 'ShiftLeft', 'Space', 'ShiftLeft']) { await page.keyboard.down(k); await sleep(150); await page.keyboard.up(k); await sleep(850); } });
  for (const [k, ms] of [['KeyW', 2500], ['KeyS', 2500]])
    await phase(`walk ${k}`, async () => { await page.keyboard.down(k); await sleep(ms); await page.keyboard.up(k); await sleep(300); });
  await page.screenshot({ path: 'build/hint_fl_walk.png' });
  if (bad) throw new Error(`hint_flicker: FAIL, the marker flipped in ${bad} phase(s)`);
  console.log('hint_flicker: PASS');
}
