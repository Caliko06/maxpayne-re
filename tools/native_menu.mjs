// The game's own menu as a player sees it: the page on screen, its lines and where they are, read from guest memory (read only),
// and real clicks and taps on them. Not on engine=lite: its memory is in a worker (menuPoint still works). Offsets: host/cheats.c. Used by coop_menu_e2e, online_shot and bench_online.
import { setTimeout as sleep } from 'node:timers/promises';

const GUEST_MEM_WORD = 30;   // host.h Telem.guest_mem

// { id, head, lines: [{ i, id, kind: 'item' | 'page' | 'toggle', on, text, x, y, w }] } in the menu's 640x480 units; null outside a menu.
export const readMenu = page => page.evaluate(word => {
  const M = window.RN_M;
  if (!M?._rn_telem_addr) return null;
  const base = M.HEAPU32[(M._rn_telem_addr() >>> 2) + word];
  const u8 = a => M.HEAPU8[base + a], u32 = a => (u8(a) | u8(a + 1) << 8 | u8(a + 2) << 16 | u8(a + 3) << 24) >>> 0;
  const f32 = a => new Float32Array(new Uint32Array([u32(a)]).buffer)[0], ok = a => a >= 0x10000 && a < 0x50000000;
  if (!base) return null;
  const ms = u32(0x8a6338 + 0xc8), mm = ok(ms) ? u32(ms + 0x7c) : 0;
  if (!ok(mm) || u32(ms + 0x19) !== mm) return null;
  const pg = u32(mm + 0x8e), arr = ok(pg) ? u32(pg + 0x26) : 0;
  if (!ok(arr)) return null;
  const cp1252 = [0x20ac,0,0x201a,0x192,0x201e,0x2026,0x2020,0x2021,0x2c6,0x2030,0x160,0x2039,0x152,0,0x17d,0,0,0x2018,0x2019,0x201c,0x201d,0x2022,0x2013,0x2014,0x2dc,0x2122,0x161,0x203a,0x153,0,0x17e,0x178];
  const cp = new Map();
  for (let i = 0x80; i < 0xa0; i++) if (cp1252[i - 0x80]) cp.set(i, String.fromCharCode(cp1252[i - 0x80]));
  const rawCp = window.MP_MENU?._cp || '';
  for (let i = 0; i + 2 < rawCp.length;) { const slot = parseInt(rawCp.slice(i, i + 2), 16), ch = String.fromCodePoint(rawCp.codePointAt(i + 2)); cp.set(slot, ch); i += 2 + ch.length; }
  const text = t => {
    let s = '';
    for (let a = ok(t) ? u32(t + 0x15c) : 0, i = 0; ok(a) && i < 80 && u8(a + i); i++) {
      const c = u8(a + i);
      s += c < 0x80 ? String.fromCharCode(c) : (cp.get(c) || String.fromCharCode(c));
    }
    return s;
  };
  const lines = [];
  for (let i = 0; i < u32(pg + 0x22); i++) {
    const l = u32(arr + 4 * i), t = u32(l + 4), vt = u32(l);
    lines.push({ i, id: u32(l + 0xc), kind: vt === 0x7d4a64 ? 'page' : vt === 0x7d4c4c ? 'toggle' : 'item', on: !!u8(l + 0x10), text: text(t), x: f32(t + 0x16c), y: f32(t + 0x170) });
  }
  return { id: u32(pg + 0xc), head: text(u32(pg + 0x32)), tip: text(u32(mm + 0x15b)), lines };
}, GUEST_MEM_WORD);

// Menu units -> page pixels: the menu is a centred 4:3 box inside the fitted picture (web/input.js).
export const menuPoint = (page, x, y) => page.evaluate(([x, y]) => {
  const c = document.getElementById('screen'), r = c.getBoundingClientRect(), gw = c.gameW || c.width, gh = c.gameH || c.height;
  const s = Math.min(r.width / gw, r.height / gh), h = gh * s, w = Math.min(gw * s, h * 4 / 3);
  return { x: r.left + (r.width - w) / 2 + x / 640 * w, y: r.top + (r.height - h) / 2 + y / 480 * h, s: h / 480 };
}, [x, y]);

const is = want => l => typeof want === 'number' ? l.id === want && l.kind !== 'page' : want.text ? l.text === want.text : l.kind === 'page' && l.id === want.page;

// Clicks (or taps) a line of the page on screen: a number is an item or toggle id, { page: id } a line that opens that page,
// { text } its exact words.
export async function pick(page, want, { tap = false, ms = 8000 } = {}) {
  for (const end = Date.now() + ms; ; await sleep(150)) {
    const m = await readMenu(page), l = m?.lines.find(is(want));
    if (l) {
      const p = await menuPoint(page, l.x, l.y);
      if (tap) await page.touchscreen.tap(p.x, p.y);
      else { await page.mouse.move(p.x, p.y, { steps: 3 }); await sleep(120); await page.mouse.down(); await sleep(80); await page.mouse.up(); }
      await sleep(350);
      return l;
    }
    if (Date.now() > end) throw new Error(`no menu line ${JSON.stringify(want)} on page ${m?.id}: ${m?.lines.map(x => x.text).join(', ')}`);
  }
}

// Opens page `id` from its parent (nothing to do when it is on screen).
export async function toPage(page, id, opts) {
  const m = await readMenu(page);
  if (m?.id !== id) { await pick(page, { page: id }, opts); }
  for (const end = Date.now() + 5000; (await readMenu(page))?.id !== id; await sleep(100)) if (Date.now() > end) throw new Error(`menu page ${id} did not open`);
}
