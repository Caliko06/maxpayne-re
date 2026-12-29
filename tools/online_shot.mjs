// The menu's online count and Quick Join with real pages: N pages on one relay, screenshots of the game's own menu.
// Usage: node tools/online_shot.mjs [--game dir] [--port 5196] [--relay-port 5198] [--lang es]   (needs web/out; shots in out/online)
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { startRelay } from './coop_relay.mjs';
const require = createRequire(import.meta.url), HOME = process.env.HOME;
let pw; for (const p of ['playwright-core', `${HOME}/.npm-global/lib/node_modules/playwright-core`, '/opt/homebrew/lib/node_modules/playwright-core']) try { pw ||= require(p); } catch {}
const a = process.argv, arg = (k, d) => { const i = a.indexOf('--' + k); return i > 0 ? a[i + 1] : d; };
const PORT = +arg('port', 5196), RPORT = +arg('relay-port', 5198), LANG = arg('lang', 'es'), CHROME = `${HOME}/.local/bin/chrome-bot`;
mkdirSync('out/online', { recursive: true });
const relay = await startRelay(RPORT, { quiet: true });
const srv = spawn('python3', ['tools/serve.py', arg('game', `${HOME}/Games/maxpayne-cc`), String(PORT)], { env: { ...process.env, RN_COOP_RELAY_PORT: String(RPORT) }, stdio: 'ignore' });
const tmp = mkdtempSync('/tmp/mp-online-'), open = [];
const st = p => p.evaluate(() => { const c = window.__mpCoop, m = window.RN_M, g = m?._rn_gamestate_addr?.() >>> 2; return { mode: g ? m.HEAPU32[g + 3] : 0, online: c.online, room: c.room, role: c.role, connected: c.connected }; });
const until = async (f, ms, what) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await f().catch(() => 0)) return true; console.log('TIMEOUT ' + what); return false; };
try {
  await sleep(1500);
  for (const n of ['a', 'b']) {
    const b = await pw.chromium.launchPersistentContext(`${tmp}/${n}`, { executablePath: existsSync(CHROME) ? CHROME : undefined, headless: true, viewport: { width: 1280, height: 720 },
      args: ['--mute-audio', '--use-gl=angle', '--use-angle=metal', '--autoplay-policy=no-user-gesture-required'] });
    const p = b.pages()[0]; open.push({ b, p });
    p.on('console', m => { if (/^STOP|menu:|PAGEERROR/.test(m.text())) console.log(n, m.text().slice(0, 200)); });
    await p.goto(`http://127.0.0.1:${PORT}/?nolauncher&lang=${LANG}&coop_ws=ws://127.0.0.1:${RPORT}`);
  }
  const [A, B] = open.map(o => o.p);
  for (const p of [A, B]) await until(async () => (await st(p)).mode === 1, 90000, 'menu');
  await until(async () => (await st(A)).online >= 2, 15000, 'online 2');
  await sleep(1500);
  console.log('A', JSON.stringify(await st(A))); await A.screenshot({ path: `out/online/menu_${LANG}.png` });
  const t = Date.now();
  await Promise.all([A, B].map(p => p.evaluate(() => window.__mpCoop.quickJoin())));
  console.log('both pressed Quick Join', (await st(A)).room, (await st(B)).room);
  await A.screenshot({ path: `out/online/quick_${LANG}.png` });
  const met = await until(async () => (await st(A)).connected && (await st(B)).connected, 30000, 'meet');
  console.log(met ? `MET in ${Date.now() - t} ms` : 'DID NOT MEET', JSON.stringify([await st(A), await st(B)]));
  process.exitCode = met ? 0 : 1;
} finally { for (const o of open) await o.b.close().catch(() => {}); srv.kill(); await new Promise(r => relay.close(r)); rmSync(tmp, { recursive: true, force: true }); }
process.exit();
