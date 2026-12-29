// Capture menu pages across languages via launchGate (headless & muted) and delete build/chrome-gate-* after each run.
// Usage: node tools/lang_shots.mjs [--langs tr,uk,fr,it,cs,nl,pl] [--game dir] [--port 6092] [--relay-port 6093] [--out out/lang]
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { startRelay } from './coop_relay.mjs';
import { launchGate, gateStop } from './webgate.mjs';
import { readMenu, pick, toPage } from './native_menu.mjs';

const a = process.argv, arg = (k, d) => { const i = a.indexOf('--' + k); return i > 0 ? a[i + 1] : d; };
const PORT = +arg('port', 6092), RPORT = +arg('relay-port', 6093), OUT = arg('out', 'out/lang');
const GAME = arg('game', `${process.env.HOME}/mp/game`);
mkdirSync(OUT, { recursive: true });
const relay = await startRelay(RPORT, { quiet: true });
const srv = spawn('python3', ['tools/serve.py', GAME, String(PORT)], { env: { ...process.env, RN_COOP_RELAY_PORT: String(RPORT) }, stdio: 'ignore' });
const GAMES = ['part1_level3', 'part2_level1'].map((level, i) => ({ room: `TEST0${i}`, level, inGame: i === 0, shareCheats: i === 1 }));
let bad = 0;

async function esc(p) { await p.keyboard.press('Escape', { delay: 80 }); await sleep(300); }

async function runLang(lang) {
  const tag = `-${lang}`;
  const url = `http://127.0.0.1:${PORT}/?nolauncher&nomovies=1&lang=${lang}&coop_ws=ws://127.0.0.1:${RPORT}`;
  const b = await launchGate(url, { profileTag: tag });
  const profile = `build/chrome-gate-${PORT}${tag}`;
  try {
    const p = b.pages()[0] || await b.newPage();
    await p.setViewportSize({ width: 960, height: 600 });
    p.on('console', m => { if (gateStop.test(m.text())) { bad++; console.log(lang, m.text().slice(0, 180)); } });
    await p.route('**/ws/lobbies*', r => r.fulfill({ json: { ok: true, online: 14, lobbies: GAMES } }));
    await p.goto(url);
    for (const end = Date.now() + 90000; !(await readMenu(p).catch(() => null)); await sleep(250))
      if (Date.now() > end) throw new Error('no menu');
    await sleep(1800);
    const snap = async name => { await sleep(250); await p.screenshot({ path: `${OUT}/${lang}_${name}.png` }); };
    const m0 = await readMenu(p);
    console.log(lang, 'root:', m0.lines.map(x => x.text).join(' | '));
    await snap('01_root');
    // New Game (Difficulty)
    const ng = m0.lines.find(x => x.kind === 'page' && x.i <= 2 && x.id === 0);
    if (ng) { await pick(p, { text: ng.text }); await snap('02_newgame'); await esc(p); }
    // Jump to Chapter (page 23)
    await toPage(p, 23); await snap('03_chapters'); await esc(p);
    // Options (find page with Controls/Game/Video/Audio/Language)
    const opts = (await readMenu(p)).lines.find(x => x.kind === 'page' && x.id === 0 && x.i >= 3 && x.i <= 6);
    if (opts) {
      await pick(p, { text: opts.text }); await snap('04_options');
      const mo = await readMenu(p);
      console.log(lang, 'options:', mo.lines.map(x => x.text).join(' | '));
      // Sound submenu (4th line of Options: Controls, Game, Video, Sound)
      if (mo.lines[3]?.kind === 'page') { await pick(p, { text: mo.lines[3].text }); await snap('05_sound'); await esc(p); }
      // Language picker (id 124)
      await pick(p, 124); await sleep(350); await snap('06_langpicker');
      await p.keyboard.press('Escape', { delay: 80 }); await sleep(250);
      await esc(p);
    }
    // Co-op (page 20) + Open Games (page 21)
    await toPage(p, 20); await snap('07_coop');
    await pick(p, { page: 21 }); await snap('08_opengames'); await esc(p);
    await esc(p);
    // Cheats (id 122 -> warning -> id 123 -> cheats)
    await pick(p, 122); await sleep(300);
    await pick(p, 123); await snap('09_cheats'); await esc(p);
    // Quit (last line of Root)
    const mr = await readMenu(p);
    const ql = mr.lines[mr.lines.length - 1];
    if (ql) { await pick(p, { text: ql.text }); await snap('10_quit'); await esc(p); }
  } catch (e) {
    bad++; console.log(lang, 'FAIL', e.message);
  } finally {
    await b.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true });
  }
}

try {
  await sleep(1200);
  const langs = arg('langs', 'tr,uk,fr,it,cs,nl,pl').split(',');
  for (const l of langs) await runLang(l);
} finally {
  srv.kill();
  await new Promise(r => relay.close(r));
}
process.exit(bad ? 1 : 0);
