// The game's own Co-op menu, one picture per language, screen size and state, plus a 3x crop around the note beside "Co-op".
// Open games and the online count are made up here (the /ws/lobbies answer), so every run shows the same menu.
// Usage: node tools/menu_shot.mjs [--langs es,de,ru] [--game dir] [--dist build/public-cdn (the package)] [--port 5196] [--relay-port 5198]   (needs web/out; writes out/menu)
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { startRelay } from './coop_relay.mjs';
import { gateStop } from './webgate.mjs';
import { readMenu, menuPoint, pick, toPage } from './native_menu.mjs';
const require = createRequire(import.meta.url), HOME = process.env.HOME;
let pw; for (const p of ['playwright-core', `${HOME}/.npm-global/lib/node_modules/playwright-core`, '/opt/homebrew/lib/node_modules/playwright-core']) try { pw ||= require(p); } catch {}
const a = process.argv, arg = (k, d) => { const i = a.indexOf('--' + k); return i > 0 ? a[i + 1] : d; };
const PORT = +arg('port', 5196), RPORT = +arg('relay-port', 5198), CHROME = `${HOME}/.local/bin/chrome-bot`, OUT = arg('out', 'out/menu');
mkdirSync(OUT, { recursive: true });
const relay = await startRelay(RPORT, { quiet: true });
const srv = arg('dist') ? spawn('node', ['tools/startup_weight.mjs', arg('dist'), '--serve', '--port', String(PORT)], { stdio: 'ignore' }) : spawn('python3', ['tools/serve.py', arg('game', `${HOME}/Games/maxpayne-cc`), String(PORT)], { env: { ...process.env, RN_COOP_RELAY_PORT: String(RPORT) }, stdio: 'ignore' });
const tmp = mkdtempSync('/tmp/mp-menu-'), GAMES = ['part1_level3', 'part2_level1', ''].map((level, i) => ({ room: `TEST0${i}`, level, inGame: !!level, shareCheats: i === 1 }));
let bad = 0;

async function run(lang, phone) {
  const name = `${lang}_${phone ? 'phone' : 'desk'}`;
  const b = await pw.chromium.launchPersistentContext(`${tmp}/${name}`, { executablePath: existsSync(CHROME) ? CHROME : undefined, headless: true,
    viewport: phone ? { width: 844, height: 390 } : { width: 1280, height: 720 }, deviceScaleFactor: phone ? 2 : 1, hasTouch: phone, isMobile: phone,
    args: ['--mute-audio', '--use-gl=angle', '--use-angle=metal', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const p = b.pages()[0], opt = { tap: phone };
    let live = { ok: true, online: 14, lobbies: GAMES };
    p.on('console', m => { if (gateStop.test(m.text())) { bad++; console.log(name, m.text().slice(0, 200)); } });
    await p.route('**/ws/lobbies*', r => r.fulfill({ json: live }));
    await p.goto(`http://127.0.0.1:${PORT}/?nolauncher&nomovies=1&lang=${lang}&coop_ws=ws://127.0.0.1:${RPORT}${phone ? '&device=phone' : ''}`);
    for (const end = Date.now() + 120000; !(await readMenu(p).catch(() => null)); await sleep(300)) if (Date.now() > end) throw new Error('no menu');
    await sleep(5500);
    const sizes = phone ? [[844, 390], [667, 375]] : [[1280, 720]];
    const shot = async state => {
      for (const [width, height] of sizes) {
        if (phone) { await p.setViewportSize({ width, height }); await sleep(900); }
        await p.screenshot({ path: `${OUT}/${lang}_${width}_${state}.png` });
        const m = await readMenu(p), l = m.lines.find(x => x.kind === 'page' && x.id === 20), at = l ? await menuPoint(p, l.x, l.y) : await menuPoint(p, 176, m.lines[0].y - 48);
        const w = 210 * at.s, h = 64 * at.s;
        await p.screenshot({ path: `${OUT}/${lang}_${width}_${state}_crop.png`, clip: { x: at.x - w * 0.42, y: at.y - h / 2, width: w, height: h } });
      }
      if (phone) { await p.setViewportSize({ width: 844, height: 390 }); await sleep(900); }
    };
    await shot('root');
    await toPage(p, 20, opt); await sleep(400); await shot('coop');
    if (!phone) { const m = await readMenu(p); console.log(name, m.head, m.lines.map(x => `${x.text}@${x.y}`).join(' | ')); }
    await pick(p, { page: 21 }, opt); await shot('games'); await p.keyboard.press('Escape', { delay: 100 }); await sleep(400);
    await pick(p, { page: 26 }, opt); await shot('options'); await p.keyboard.press('Escape', { delay: 100 }); await sleep(400);
    live = { ok: true, online: 14, lobbies: [] };
    await pick(p, 101, opt); await sleep(1500); await shot('hosting');
    await pick(p, 101, opt); await sleep(400); await p.keyboard.press('Escape', { delay: 100 }); await sleep(5000); await shot('root_online');
  } catch (e) { bad++; console.log(name, 'FAIL', e.message); }
  await b.close();
}
try {
  await sleep(1500);
  const langs = arg('langs', 'es,de,ru').split(',');
  for (const phone of [false, true]) await Promise.all(langs.map(l => run(l, phone)));
} finally { srv.kill(); await new Promise(r => relay.close(r)); rmSync(tmp, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
