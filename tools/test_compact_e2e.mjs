// Headless E2E verification for crash/funnel beacons, favicon/icons, compact/ultralite no-movies/no-music asset filtering,
// simulated OPFS-blocked Safari Private Mode survival, and analytics ingestion via tools/analytics/pull.py.
// Usage: node tools/test_compact_e2e.mjs [--port 5196] [--game ~/mp/game]
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop, launchGate } from './webgate.mjs';

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '5196' },
    game: { type: 'string', default: join(homedir(), 'Games/maxpayne-cc') },
  },
});

const port = Number(args.port);
const gameDir = args.game;
assert(Number.isInteger(port) && port > 1024, 'invalid port');
assert(existsSync(gameDir), `missing game dir: ${gameDir}`);

const tmpDir = mkdtempSync('/tmp/mp-compact-e2e-');
const pyBin = existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3';
let server;

async function startServer() {
  return new Promise((resolve, reject) => {
    let buf = '', err = '';
    server = spawn('python3', ['tools/serve.py', gameDir, String(port)], {
      env: { ...process.env, RN_SWEEP_DIR: tmpDir, RN_LOG_CRASH: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.setEncoding('utf8');
    server.stderr.setEncoding('utf8');
    server.stderr.on('data', d => { err += d; });
    server.stdout.on('data', d => {
      buf += d;
      if (buf.includes('sweep ready\n')) resolve();
    });
    server.once('exit', code => reject(new Error(`serve.py exited ${code}: ${err}`)));
  });
}

async function runScenario(name, url, { touch = false, privateOpfs = false, waitLevel = '', timeoutMs = 90000 } = {}) {
  const browser = await launchGate(url, { touch });
  const page = browser.pages()[0] || await browser.newPage();
  const seenUrls = [];
  const stops = [];
  const gpuErrs = [], swizzled = [];   // web/gpu.js reports WebGPU validation errors as 'webgpu: ...' (not a STOP)
  if (privateOpfs) {
    await page.addInitScript(() => {
      window.RN_PUBLIC = 1;
      try {
        Object.defineProperty(navigator, 'storage', {
          configurable: true,
          value: {
            getDirectory: () => Promise.reject(new DOMException('Simulated Private Mode OPFS rejection', 'SecurityError')),
          },
        });
      } catch {
        navigator.storage.getDirectory = () => Promise.reject(new DOMException('Simulated Private Mode OPFS rejection', 'SecurityError'));
      }
    });
  }
  page.on('request', req => seenUrls.push(new URL(req.url()).pathname));
  page.on('console', m => {
    const s = m.text();
    if (gateStop.test(s)) stops.push(s);
    if (s.startsWith('webgpu: ')) gpuErrs.push(s);
    if (s.startsWith('gpu.js: vertex colors read as unorm8x4')) swizzled.push(s);
  });
  page.on('pageerror', e => stops.push(`pageerror: ${e.message}`));
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    if (waitLevel) {
      await page.waitForFunction(lv => {
        const s = window.MPFF?.read?.();
        return s && s.level === lv && s.mode === 3 && (s.flags & 3) === 3 && window.MPCrash?.done;
      }, waitLevel, { timeout: timeoutMs });
      await sleep(1500);
    } else {
      await page.waitForFunction(() => {
        const s = window.MPFF?.read?.();
        return s && s.mode >= 1 && window.MPCrash?.done && !!window.RN_M;
      }, null, { timeout: timeoutMs });
      await sleep(1500);
    }
    const info = await page.evaluate(() => ({
      profile: window.MP_PROFILE || '',
      opfs: window.MPFiles?.mode || '',
      sid: window.MPCrash?.sid || '',
      hasM: !!window.RN_M,
      video: window.MP_VIDEO || null,
    }));
    assert.equal(stops.length, 0, `${name} hit STOP/error: ${stops.join(' | ')}`);
    console.log(`PASS ${name}: profile=${info.profile} opfs=${info.opfs} sid=${info.sid.slice(0, 8)} reqs=${seenUrls.length}`);
    return { info, seenUrls, gpuErrs, swizzled };
  } finally {
    await browser.close();
  }
}

try {
  await startServer();
  const fav = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
  assert.equal(fav.status, 200, `favicon.ico HTTP ${fav.status}`);
  const favBuf = new Uint8Array(await fav.arrayBuffer());
  assert(favBuf.length > 100, `favicon.ico too small: ${favBuf.length}`);
  console.log(`PASS favicon.ico: HTTP 200 (${favBuf.length} bytes)`);

  await runScenario('desktop-full-menu', `http://127.0.0.1:${port}/?crash=1&files=server`);

  const compactRes = await runScenario(
    'phone-compact-nomovies',
    `http://127.0.0.1:${port}/?device=phone&profile=compact&nomovies=1&crash=1&files=server&level=part1_level1`,
    { touch: true, waitLevel: 'part1_level1' }
  );
  assert.equal(compactRes.info.profile, 'compact');
  assert(!compactRes.seenUrls.some(p => /^\/game\/(movies|data\/database)\//i.test(p)), 'compact requested omitted HD/movie');

  const ultraRes = await runScenario(
    'phone-ultralite-nomovies-nomusic',
    `http://127.0.0.1:${port}/?device=phone&profile=ultralite&nomovies=1&nomusic=1&crash=1&files=server&level=part1_level1`,
    { touch: true, waitLevel: 'part1_level1' }
  );
  assert.equal(ultraRes.info.profile, 'ultralite');
  assert(!ultraRes.seenUrls.some(p => /^\/game\/(movies|data\/database|x_music\.ras)/i.test(p)), 'ultralite requested omitted HD/movie/music');

  // ?profile=lite is the public name of the 512 MB edition (web/index.html PROFILE_ALIAS).
  const liteRes = await runScenario(
    'phone-lite-alias',
    `http://127.0.0.1:${port}/?device=phone&profile=lite&nomovies=1&crash=1&files=server`,
    { touch: true }
  );
  assert.equal(liteRes.info.profile, 'compact');

  // ?nobgra=1 forces the unorm8x4 + WGSL .bgra swizzle path (web/gpu.js:62) that Chrome < 131 and iOS 26.0.1 take.
  const nobgraRes = await runScenario(
    'desktop-nobgra-level',
    `http://127.0.0.1:${port}/?nobgra=1&nomovies=1&crash=1&files=server&level=part1_level1`,
    { waitLevel: 'part1_level1' }
  );
  assert.equal(nobgraRes.gpuErrs.length, 0, `nobgra WebGPU errors: ${nobgraRes.gpuErrs.slice(0, 3).join(' | ')}`);
  assert(nobgraRes.swizzled.length > 0, 'nobgra: no draw took the WGSL .bgra swizzle path');

  const privRes = await runScenario(
    'safari-private-opfs-ephemeral',
    `http://127.0.0.1:${port}/?device=phone&profile=ultralite&nomovies=1&crash=1`,
    { touch: true, privateOpfs: true }
  );
  assert.equal(privRes.info.profile, 'ultralite');
  assert.equal(privRes.info.opfs, 'ephemeral');
  // No launcher pick here: the Ultra Lite cut comes from the edition that boots (web/launcher-options.js MPLaunch.video).
  assert(privRes.info.video && privRes.info.video.up === 'bilinear' && privRes.info.video.hidpi === false && privRes.info.video.fps === 30,
    `ultralite video cut missing: ${JSON.stringify(privRes.info.video)}`);
  assert(!privRes.seenUrls.some(p => /^\/game\/(movies|data\/database)\//i.test(p)), 'ephemeral ultralite requested omitted HD/movie');

  const ndjsonPath = join(tmpDir, 'crash_test.ndjson');
  assert(existsSync(ndjsonPath), `missing ${ndjsonPath}`);
  const rows = readFileSync(ndjsonPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const runs = rows.filter(r => r.format === 'mp-funnel-1' && r.ev === 'run');
  const opens = rows.filter(r => r.format === 'mp-funnel-1' && r.ev === 'open');
  assert(opens.length >= 6, `expected >=6 open beacons, got ${opens.length}`);
  assert(runs.length >= 6, `expected >=6 run beacons, got ${runs.length}`);
  assert(runs.some(r => r.profile === 'compact' && r.mem_mb === 512 && r.guest_mb === 352 && r.nomovies === true), 'missing compact run beacon');
  assert(runs.some(r => r.profile === 'ultralite' && r.mem_mb === 384 && r.guest_mb === 288 && r.nomovies === true), 'missing ultralite run beacon');
  assert(runs.some(r => r.opfs === 'ephemeral' && r.profile === 'ultralite'), 'missing ephemeral OPFS run beacon');
  console.log(`PASS beacons: ${opens.length} opens, ${runs.length} runs, 0 crash reports`);

  const analyticsOut = join(tmpDir, 'analytics');
  mkdirSync(analyticsOut, { recursive: true });
  const pull = spawnSync(pyBin, ['tools/analytics/pull.py', '--ndjson', ndjsonPath, '--out', analyticsOut], { encoding: 'utf8' });
  assert.equal(pull.status, 0, `pull.py failed: ${pull.stderr}\n${pull.stdout}`);
  console.log('PASS pull.py --ndjson:\n' + pull.stdout.trim());
} finally {
  server?.kill('SIGKILL');
  rmSync(tmpDir, { recursive: true, force: true });
}
