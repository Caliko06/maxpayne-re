// Jump to Chapter from the game's own Root menu, Solo, a tools/webgate.mjs scenario:
//   RN_GATE_SCRIPT=tools/chapter_gate.mjs node tools/webgate.mjs 'http://127.0.0.1:<port>/?nomovies=1&env=RN_JUMPLOG=1' 150 build/chapter.png
// Keys only, as a player: Root (no focus yet) Down x3 = Jump to Chapter, Down x2 = Part II, Down x2 = Chapter Two (part2_level2).
// The game starts the chapter itself (host/cheats.c -> host/jump.c jump_chapter), so no web/coop.js or MPFF.send line is involved.
// Prints the click -> opening comic and click -> control times; the log shows the 4 resets, gm_init and the '@inv' loadout.
// Shots: build/chapter_{page,part,comic,play}.png.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LEVEL = process.env.RN_CHAPTER_LEVEL || 'part2_level2';
const state = page => page.evaluate(() => {
  const m = window.RN_M; if (!m?._rn_gamestate_addr) return null;
  const b = m._rn_gamestate_addr() >>> 2, u = m.HEAPU32, u8 = m.HEAPU8;
  let level = ''; for (let k = 0; k < 32 && u8[(b + 32) * 4 + k]; k++) level += String.fromCharCode(u8[(b + 32) * 4 + k]);
  const box = m._rn_jump_box() >>> 2;
  return { mode: u[b + 3], flags: u[b + 4], control: u[b + 351], level, box: [u[box], u[box + 1], u[box + 2], u[box + 3]] };
});
async function until(page, pred, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const s = await state(page); if (s && pred(s)) return s; }
  throw new Error(`chapter_gate: timed out waiting for ${what}: ${JSON.stringify(await state(page))}`);
}
async function key(page, k, n = 1) { for (let i = 0; i < n; i++) { await page.keyboard.down(k); await sleep(90); await page.keyboard.up(k); await sleep(260); } }
export default async function (page) {
  await until(page, s => s.mode === 1, 120000, 'the main menu');
  await sleep(2500);
  await page.mouse.click(8, 8);                        // focus the page away from any menu line
  await key(page, 'ArrowDown', 3); await key(page, 'Enter'); await sleep(600);   // Root has no focus until the first key
  await page.screenshot({ path: 'build/chapter_page.png' });
  await key(page, 'ArrowDown', 2); await key(page, 'Enter'); await sleep(600);
  await page.screenshot({ path: 'build/chapter_part.png' });
  await key(page, 'ArrowDown', 2);
  const before = await state(page);
  const t0 = Date.now();
  await key(page, 'Enter');
  let comic = 0, esc = 0;
  for (const end = t0 + 120000; ; await sleep(100)) {      // a player skips the opening comic with Esc, 3 s after it shows
    if (Date.now() > end) throw new Error(`chapter_gate: ${LEVEL} not up: ${JSON.stringify(await state(page))}`);
    const x = await state(page);
    if (x?.mode === 2 && !comic) { comic = Date.now() - t0; await sleep(1200); await page.screenshot({ path: 'build/chapter_comic.png' }); }
    if (x?.mode === 2 && comic && Date.now() - t0 - comic > 3000 && Date.now() - esc > 1500) { esc = Date.now(); await key(page, 'Escape'); }
    if (x?.mode === 3 && x.level === LEVEL && (x.flags & 2) && ((x.flags >> 8) & 15) === 1) break;
  }
  const up = Date.now() - t0;
  if (comic) console.log(`chapter_gate: opening comic after ${comic} ms, Esc to skip it`);
  const c = await until(page, x => x.control & 1, 120000, 'player control');
  const ctl = Date.now() - t0;
  await sleep(1500);
  await page.screenshot({ path: 'build/chapter_play.png' });
  const after = await state(page);
  console.log(`chapter_gate: ${LEVEL} level up ${up} ms, control ${ctl} ms after Enter; jump box ${JSON.stringify(before.box)} -> ${JSON.stringify(after.box)}`);
  console.log(after.box[0] === after.box[1] && after.box[0] === before.box[0] + 1 && after.box[3] === before.box[3] ? 'chapter_gate: PASS' : 'chapter_gate: FAIL batch');
}
