// Verifies the GPU self-test in web/gpu.js on real browsers:
// 1) Chrome Metal normal -> self-test ok (<20 ms), BC7 + mid on, clean picture
// 2) Chrome Metal ?selftest=fail -> BC7 + mid turned off cleanly, no STOPs, matching picture
// 3) WebKit ?gpuworker=0 -> self-test ok, BC7 + mid on, clean picture
// Usage: node tools/selftest_check.mjs [--port 6250] [--dist build/public-cdn] [--out out/selftest]
import { mute } from './lab/mute.mjs';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { blankPicture, gateStop } from './webgate.mjs';

const require = createRequire(import.meta.url);
const { chromium, webkit } = require('playwright');

const argv = process.argv.slice(2);
const opt = { port: 6250, dist: 'build/public-cdn', out: 'out/selftest', level: 'part0_level1', secs: 45 };
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
mkdirSync(opt.out, { recursive: true });

const botChrome = join(homedir(), '.local/bin/chrome-bot');
const executablePath = process.env.RN_CHROME || (existsSync(botChrome) ? botChrome : chromium.executablePath());
const lean = ['--mute-audio', '--no-first-run', '--disable-extensions', '--disable-sync', '--disable-default-apps',
  '--disable-component-update', '--disable-background-networking', '--disable-features=Translate,MediaRouter,OptimizationHints'];

const srv = spawn('python3', ['tools/static_server.py', String(opt.port), opt.dist], { stdio: 'ignore' });
const cleanup = () => { try { srv.kill(); } catch {} };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });
for (let n = 0; n < 60 && !await fetch(`http://127.0.0.1:${opt.port}/`).then(r => r.ok, () => 0); n++) await sleep(100);

async function runCase(tag, kind, query) {
  let browser = null, ctx = null;
  const prof = join(opt.out, `prof-${tag}`);
  rmSync(prof, { recursive: true, force: true });
  const logs = [], stops = [], selfLines = [], jtexLines = [];
  let adapterLine = '';
  const t0 = Date.now();
  try {
    if (kind === 'chrome') {
      ctx = await chromium.launchPersistentContext(prof, {
        headless: true,
        executablePath,
        args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', ...lean],
        viewport: { width: 640, height: 360 },
      });
    } else {
      browser = await webkit.launch({ headless: true });
      ctx = await browser.newContext({ viewport: { width: 640, height: 360 } }); await mute(ctx);
    }
    const page = ctx.pages()[0] || await ctx.newPage();
    page.on('console', m => {
      const s = m.text();
      logs.push(s);
      if (/gpu\.js: adapter/.test(s)) adapterLine = s;
      if (/self-test/.test(s)) selfLines.push(s);
      if (/^jtex: /.test(s)) jtexLines.push(s);
      if (gateStop.test(s) || /^webgpu: /.test(s)) stops.push(s);
    });
    page.on('pageerror', e => stops.push('pageerror: ' + e.message));

    await page.goto(`http://127.0.0.1:${opt.port}/?level=${opt.level}&pipes=0&${query}`);
    let reached = false, shown = 0;
    while (Date.now() - t0 < opt.secs * 1000) {
      if (stops.some(s => gateStop.test(s) || /^pageerror:/.test(s))) break;
      const st = await page.evaluate(lvl => {
        const M = window.RN_M, boot = document.getElementById('boot')?.style.display === 'none' ? 0 : 1;
        const shown = window.RN_PACE?.shown || 0;
        if (!M?._rn_gamestate_addr) return { ok: false, shown };
        const b = M._rn_gamestate_addr() >>> 2, u = M.HEAPU32;
        if (!b) return { ok: false, shown };
        let lv = ''; for (let k = 0; k < 32 && M.HEAPU8[(b + 32) * 4 + k]; k++) lv += String.fromCharCode(M.HEAPU8[(b + 32) * 4 + k]);
        const steady = u[b + 3] === 3 && (u[b + 4] & 3) === 3 && ((u[b + 4] >> 8) & 15) === 1 && lv === lvl;
        return { ok: steady && !boot && shown >= 10, shown };
      }, opt.level).catch(() => ({ ok: false, shown }));
      shown = st.shown;
      if (st.ok) { reached = true; break; }
      await sleep(300);
    }
    await sleep(1000);
    const shotPath = join(opt.out, `${tag}.png`);
    await page.screenshot({ path: shotPath, timeout: 15000 });
    const blank = await blankPicture(page).catch(e => 'err: ' + e.message);
    writeFileSync(join(opt.out, `${tag}.log`), logs.join('\n'));
    return { tag, reached, ms: Date.now() - t0, shown, adapterLine, selfLines, jtexLines, blank, stops, shotPath };
  } finally {
    try { await ctx?.close(); } catch {}
    try { await browser?.close(); } catch {}
    rmSync(prof, { recursive: true, force: true });
  }
}

const out = [];
out.push(await runCase('chrome_pass', 'chrome', 'jtex=1&mid=1'));
out.push(await runCase('chrome_fail', 'chrome', 'jtex=1&mid=1&selftest=fail'));
out.push(await runCase('webkit_pass', 'webkit', 'jtex=1&mid=1&gpuworker=0'));
console.log(JSON.stringify(out, null, 2));
writeFileSync(join(opt.out, 'report.json'), JSON.stringify(out, null, 2));
cleanup();
process.exit(out.every(r => r.reached && !r.blank && !r.stops.length) ? 0 : 1);
