// Phone first-visit A/B harness: usual start (seed=0) vs shipped phone seed (seed=1) on the same package, alternating runs.
// Measures WebKit (iPhone 15 landscape, mute(ctx) mandatory, WebContent+GPU footprint peak) and/or Chrome (Android phone profile + CDP 4x CPU throttle).
//   URL=http://localhost:5420/ STATS=/tmp/s21_stats.txt OUT=build/s21/ab ENGINE=webkit|chrome|both RUNS=3 PLAY=10 node tools/lab/phone_seed_ab.mjs
import { chromium, webkit, devices } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { mute } from './mute.mjs';

const {
  URL: base,
  STATS = '',
  OUT = 'build/s21/ab',
  ENGINE = 'both',
  MODES = 'menu,seed',
  RUNS = '3',
  PLAY = '10',
  LANG_ = 'en-US',
  RN_CHROME,
  RN_WEBKIT,
  CPU_RATE = '4',
  QUERY = '',
} = process.env;

if (!base) { console.error('usage: URL=http://localhost:5420/ node tools/lab/phone_seed_ab.mjs'); process.exit(2); }
mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = () => STATS && existsSync(STATS) ? readFileSync(STATS, 'utf8').trim().split('\n').filter(Boolean).map(l => l.split(' ')) : [];
const sumMB = l => +(l.reduce((s, r) => s + (+r[1] || 0), 0) / 1e6).toFixed(2);

// WebKit WebContent + GPU footprint sampling (macOS footprint(1), matches tools/iphone.mjs).
const wkTree = root => {
  const rows = execFileSync('ps', ['-Ao', 'pid=,command='], { maxBuffer: 1e8 }).toString().split('\n');
  const out = [];
  for (const r of rows) {
    const m = r.trim().match(/^(\d+)\s+(.*)$/);
    if (!m || root.has(m[1])) continue;
    if (/webkit-\d+/.test(m[2]) && /WebContent|GPU/.test(m[2]))
      out.push([m[1], /WebContent/.test(m[2]) ? 'web' : 'gpu']);
  }
  return out;
};
const footMB = pid => {
  try {
    const s = execFileSync('footprint', ['-p', pid, '-f', 'bytes', '--noCategories'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const m = s.match(/Footprint:\s*(\d+)/i) || s.match(/phys_footprint:\s*(\d+)/);
    return m ? +m[1] / 1048576 : 0;
  } catch { return 0; }
};

async function oneRun(eng, mode, run) {
  const isWk = eng === 'webkit';
  const before = isWk ? new Set(wkTree(new Set()).map(x => x[0])) : null;
  const br = isWk
    ? await webkit.launch({ headless: true, ...(RN_WEBKIT ? { executablePath: RN_WEBKIT } : {}) })
    : await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(RN_CHROME ? { executablePath: RN_CHROME } : {}) });
  const ctxOpts = isWk
    ? { ...devices['iPhone 15 landscape'], locale: LANG_ }
    : { viewport: { width: 852, height: 393 }, screen: { width: 852, height: 393 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: LANG_, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' };
  const ctx = await br.newContext(ctxOpts);
  await mute(ctx);
  const page = await ctx.newPage();
  let cdp = null;
  if (!isWk && +CPU_RATE > 1) {
    cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: +CPU_RATE });
  }
  const said = [], n0 = lines().length;
  page.on('console', m => {
    const s = m.text();
    if (/STOP|born: |born, |a seed's|Error|left|gpu\.js: adapter|memory: /.test(s)) said.push(s.slice(0, 400));
  });
  page.on('pageerror', e => said.push('PE ' + e.message));

  await ctx.addInitScript(() => {
    if (top !== window) return;
    const T = window.__T = {}, mark = k => { T[k] ??= Math.round(performance.now()); };
    setInterval(() => {
      const g = document.getElementById('borngate');
      if (g && !g.hidden) mark('gate');
      if (window.MPBorn?.glassAt) T.picture ??= Math.round(MPBorn.glassAt);
      const s = window.RN_M && window.MPFF?.read?.();
      if (!s) return;
      const fade = (s.flags >> 8) & 15;
      if (s.mode === 1 && fade === 1) mark('menu');
      T.skip = !!document.getElementById('mp-skip')?.classList.contains('on');
      T.level = s.level;
      if (s.mode === 3 && (s.flags & 3) === 3 && fade === 1 && (s.control & 1) && s.health > 0 && !(window.MPBorn?.held)) {
        mark('control');
        T.at ??= s.pos;
      }
    }, 25);
  });

  let peakWeb = 0, peakGpu = 0, peakSum = 0, mine = [];
  let sampling = isWk;
  const sampleFoot = () => {
    if (!sampling) return;
    if (mine.length < 2) mine = wkTree(before);
    let web = 0, gpu = 0;
    for (const [pid, k] of mine) { const mb = footMB(pid); if (k === 'web') web += mb; else gpu += mb; }
    if (web > peakWeb) peakWeb = web;
    if (gpu > peakGpu) peakGpu = gpu;
    if (web + gpu > peakSum) peakSum = web + gpu;
  };
  const memTimer = isWk ? setInterval(sampleFoot, 400) : 0;

  const load0 = os.loadavg()[0].toFixed(1);
  const url = base + `?crash=0&device=phone&seed=${mode === 'seed' ? 1 : 0}${QUERY}`;
  await page.goto(url, { waitUntil: 'commit' });
  let t = {}, asked = 0, lastSkip = 0, tapped = 0, tapAt = null;
  const e0 = Date.now(), deadline = 240000;
  const keepBtn = page.getByText('Keep playing here');

  while (Date.now() - e0 < deadline && !t.control) {
    t = await page.evaluate(() => window.__T).catch(() => 0) || t;
    if (isWk && await keepBtn.isVisible().catch(() => false)) await keepBtn.tap({ timeout: 1000 }).catch(() => {});
    if (mode === 'seed' && t.gate && !tapped) {
      tapped = 1;
      tapAt = await page.evaluate(() => Math.round(performance.now())).catch(() => t.gate);
      await page.locator('#borngate .go').tap({ timeout: 5000 }).catch(() => page.keyboard.press('Enter').catch(() => {}));
    }
    if (mode === 'menu' && t.menu && !asked) {
      asked = 1;
      tapAt = await page.evaluate(() => Math.round(performance.now())).catch(() => t.menu);
      page.evaluate(() => MPFF.send(['maxpayne_gamemode->gm_init(startup_level);', 'x_modeswitch->s_modeswitch(game);'], 180000)).catch(() => {});
    }
    if (mode === 'menu' && asked && t.skip && Date.now() - lastSkip > 1200) {
      lastSkip = Date.now();
      await page.keyboard.press('Enter', { delay: 60 }).catch(() => {});
    }
    await sleep(50);
  }

  // Move Max right at control so "moving Max" is measured honestly (physical displacement > 0.3 m).
  let moveAt = null, moved = 0;
  if (t.control) {
    await page.keyboard.down('KeyW').catch(() => {});
    const mvStart = Date.now();
    while (Date.now() - mvStart < 4000) {
      const cur = await page.evaluate(() => {
        const s = window.MPFF?.read?.();
        return s ? { pos: s.pos, now: Math.round(performance.now()) } : null;
      }).catch(() => null);
      if (cur && t.at) {
        moved = Math.hypot(cur.pos[0] - t.at[0], cur.pos[1] - t.at[1], cur.pos[2] - t.at[2]);
        if (moved > 0.3) { moveAt = cur.now; break; }
      }
      await sleep(50);
    }
    await sleep(1200);
    await page.keyboard.up('KeyW').catch(() => {});
  }

  const n1 = lines().length;
  // Play remaining seconds out to PLAY s, sampling fps/gaps/memory, then take the visual comparison screenshot.
  let playStats = null;
  if (+PLAY > 0 && t.control) {
    playStats = await page.evaluate(async secs => {
      const a = RN_PACE?.shown || 0, t0 = performance.now();
      let was = a, at = t0, gap = 0, over = 0;
      while (performance.now() - t0 < secs * 1000) {
        await new Promise(r => setTimeout(r, 12));
        const n = performance.now(), sh = RN_PACE?.shown || 0;
        if (sh !== was) { const d = n - at; if (d > gap) gap = d; if (d > 100) over++; was = sh; at = n; }
      }
      const pos = MPFF?.read?.()?.pos;
      return { fps: +(((RN_PACE?.shown || 0) - a) / ((performance.now() - t0) / 1000)).toFixed(1), gap: +gap.toFixed(0), over100: over, pos };
    }, +PLAY).catch(e => ({ err: e.message }));
    if (playStats?.pos && t.at) moved = Math.max(moved, Math.hypot(playStats.pos[0] - t.at[0], playStats.pos[1] - t.at[1], playStats.pos[2] - t.at[2]));
    await page.screenshot({ path: `${OUT}/${eng}_${mode}_${run}_10s.png` });
  }
  const n2 = lines().length;
  sampling = false;
  if (memTimer) clearInterval(memTimer);
  const stopLines = said.filter(s => /STOP|PE /.test(s));
  const res = {
    eng, mode, run, load: +load0,
    gate_ms: t.gate ?? null, picture_ms: t.picture ?? null, menu_ms: t.menu ?? null,
    tap_ms: tapAt, control_ms: t.control ?? null, move_ms: moveAt,
    tap_to_move_ms: (moveAt != null && tapAt != null) ? moveAt - tapAt : null,
    level: t.level || null, moved_m: +moved.toFixed(2),
    mb_to_move: STATS ? sumMB(lines().slice(n0, n1)) : null,
    mb_total: STATS ? sumMB(lines().slice(n0, n2)) : null,
    play: playStats,
    mem_peak_mb: isWk ? { web: Math.round(peakWeb), gpu: Math.round(peakGpu), sum: Math.round(peakSum) } : null,
    stops: stopLines,
  };
  console.log(`${eng} ${mode}#${run} (load ${load0}): nav->move=${res.move_ms ?? '-'}ms tap->move=${res.tap_to_move_ms ?? '-'}ms pic=${res.picture_ms ?? '-'}ms menu=${res.menu_ms ?? '-'}ms moved=${res.moved_m}m mb=${res.mb_to_move ?? '-'} fps=${playStats?.fps ?? '-'} gap=${playStats?.gap ?? '-'}ms${isWk ? ` peakMB=${res.mem_peak_mb.sum}(w${res.mem_peak_mb.web}+g${res.mem_peak_mb.gpu})` : ''}${stopLines.length ? ' STOPS=' + stopLines.join('; ') : ''}`);
  await br.close();
  return res;
}

const engines = ENGINE === 'both' ? ['webkit', 'chrome'] : [ENGINE];
const modes = MODES.split(',');
const all = [];
for (const eng of engines) {
  for (let r = 1; r <= +RUNS; r++) {
    for (const m of modes) all.push(await oneRun(eng, m, r));
  }
}
writeFileSync(`${OUT}/results.json`, JSON.stringify(all, null, 2));
const med = a => { const s = a.filter(v => v != null).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
console.log('\n=== SUMMARY ===');
for (const eng of engines) {
  for (const m of modes) {
    const sub = all.filter(x => x.eng === eng && x.mode === m);
    console.log(`${eng} ${m}: nav->move med=${med(sub.map(x => x.move_ms))}ms [${sub.map(x => x.move_ms).join(',')}] | tap->move med=${med(sub.map(x => x.tap_to_move_ms))}ms [${sub.map(x => x.tap_to_move_ms).join(',')}] | mb med=${med(sub.map(x => x.mb_to_move))}${eng === 'webkit' ? ` | peakMB med=${med(sub.map(x => x.mem_peak_mb?.sum))} [${sub.map(x => x.mem_peak_mb?.sum).join(',')}]` : ''}`);
  }
}
