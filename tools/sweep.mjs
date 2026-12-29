// Usage: node tools/sweep.mjs [--levels a,b] [--jobs 2] [--secs 600]
//        [--gpu webgpu|webgl] [--device desktop|phone] [--baseline results.json] [--launcher] [--saveload]
//        [--query gpuworker=0,gl=webgl2]   (extra page parameters)
//        [--env RN_HEAPPEAK=1,RN_GPALOG=1]   (extra host env; every console line goes to <level>/console.txt, 4 MB cap)
import { fork, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const script = fileURLToPath(import.meta.url);
const round = n => +n.toFixed(2);
const games = join(homedir(), 'Games/maxpayne-cc');

async function browserRun({ port, level, gpu, device, dir, lastLevel, stopAt, launcher, saveload, profile, nomovies, nomusic, crash, env, query }) {
  const { gateStop, launchGate, blankPicture } = await import('./webgate.mjs');
  // Quiet the launcher soundtrack in headless Chrome. Game mixing stays on.
  const lobby = new URL(`http://127.0.0.1:${port}/?launcher=1&quiet=1&files=server&device=${device}&env=RN_SOUNDLOG=1${env ? ',' + env : ''}`);
  if (gpu === 'webgl') lobby.searchParams.set('gl', 'webgl2');
  if (profile) lobby.searchParams.set('profile', profile);
  if (nomovies) lobby.searchParams.set('nomovies', '1');
  if (nomusic) lobby.searchParams.set('nomusic', '1');
  if (crash) lobby.searchParams.set('crash', '1');
  for (const kv of query ? query.split(',') : []) lobby.searchParams.set(...kv.split('='));
  const url = new URL(lobby);
  if (!launcher) {
    url.searchParams.delete('launcher');
    url.searchParams.delete('quiet');
    url.searchParams.set('level', level);
  }
  const browser = await launchGate(url.href, { touch: device === 'phone' });
  const page = browser.pages()[0] || await browser.newPage();
  const update = patch => process.send({ patch });
  let fatal = '';
  const fail = line => { fatal ||= line; update({ stopLine: fatal }); };
  let soundLost = 0, audioMixed = null;
  const out = createWriteStream(join(dir, 'console.txt'));
  let outBytes = 0;
  page.on('console', m => {
    const line = m.text();
    if (outBytes < 4 << 20) { outBytes += line.length + 1; out.write(line + '\n'); }
    if (gateStop.test(line)) fail(line);
    if (line.startsWith('dsound cue lost: ')) update({ soundLost: ++soundLost });
    const mixed = /^audio running: mixed (\d+)/.exec(line);
    if (mixed) update({ audioMixed: audioMixed = Math.max(audioMixed ?? 0, Number(mixed[1])) });
  });
  page.on('pageerror', e => fail('pageerror: ' + e.message));
  page.on('crash', () => fail('page crashed'));
  const shot = async phase => {
    const name = phase + '.png';
    await page.screenshot({ path: join(dir, name), timeout: 2500 });
    process.send({ shot: [phase, name] });
  };
  const timeout = () => Math.max(1, stopAt - Date.now());
  const wait = (fn, arg) => page.waitForFunction(fn, arg, { timeout: timeout() });
  const row = id => page.locator(`.mpl-row[data-id="${id}"]`);
  const click = id => row(id).click({ timeout: timeout() });
  const openLauncher = async () => {
    await page.locator('.mpl-prompt[data-show="1"]').waitFor({ timeout: timeout() });
    await page.keyboard.press('Enter');
    await wait(() => window.MPLauncher?.ui?.mode === 'idle' && performance.now() >= MPLauncher.ui.eatClick);
  };
  const pick = async id => {
    await row(id).hover({ timeout: timeout() });
    await wait(id => MPLauncher.ui.active?.id === id, id);
    await page.keyboard.press('Enter');
  };
  let saved = false, ran = false, mid = false, exit = '';
  let previous = null, inControlMs = 0, nextComicTap = 0, comicTaps = 0, controlSince = null;
  try {
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: timeout() });
    if (launcher) {
      await openLauncher();
      await click('capitulos');
      await wait(() => MPLauncher.ui.screen === 'chapters' && MPLauncher.ui.mode === 'idle');
      const chapter = 'level:' + level;
      if (device === 'desktop') {
        await Promise.all([page.waitForEvent('domcontentloaded', { timeout: timeout() }), pick(chapter)]);
      } else {
        await pick(chapter);
      }
    }
    await page.evaluate(() => MPFF.ready);
    for (; !fatal && !exit && Date.now() < stopAt; await sleep(100)) {
      const s = await page.evaluate(level => {
        const state = MPFF.read();
        const { step, level: routeLevel } = MPFF.state;
        return { t: performance.now() - t0, mode: state?.mode, level: state?.level, next: state?.next,
          control: state?.level === level && !!MPFF.inControl(state),
          reached: routeLevel === level ? step + 1 : 0, total: MPFF.routeTotal(level),
          routeError: window.sweepRouteError, webgl: !!navigator.gpu_js, device: window.MP_DEVICE };
      }, level);
      if (previous?.control && s.control) inControlMs += s.t - previous.t;
      const patch = { routeReached: s.reached, routeTotal: s.total, inControlSeconds: round(inControlMs / 1000) };
      if (s.mode) patch.booted = true;
      if (saved && !ran && s.level) Object.assign(patch, { loadedLevel: s.level, loadedInControl: s.control });
      if (s.mode === 2 && !ran) patch.comicSeen = true;
      if (ran && s.next && s.next !== level) exit = s.next;
      if (ran && s.level && s.level !== level) exit ||= s.level;
      if (ran && lastLevel && s.mode === 1) exit ||= 'menu';
      if (exit) Object.assign(patch, { exit, exitSource: 'game', endMs: s.t });
      update(patch);
      previous = s;
      if ((!ran || lastLevel) && s.mode === 2) {
        // Same cadence as host/jump.c. Esc stops the page, then exits the comic. The last level also skips its ending novel (77 s), so the
        // 223 s credits fit the deadline.
        nextComicTap ||= s.t + 4000;
        if (s.t >= nextComicTap) {
          await page.focus('#screen');
          await page.keyboard.press('Escape', { delay: 100 });
          update({ comicTaps: ++comicTaps });
          nextComicTap = s.t + 4000;
        }
      } else nextComicTap = 0;
      controlSince = s.control ? (controlSince ?? s.t) : null;
      // Let the first controllable picture settle after the opening fade.
      if (!ran && controlSince !== null && s.t - controlSince >= 750) {
        if (saveload && !saved) {
          await page.focus('#screen');
          await page.keyboard.press('F5', { delay: 100 });
          await page.waitForFunction(async () => {
            const rsp = await fetch('/save-files.json', { cache: 'no-store' });
            return rsp.ok && (await rsp.json()).some(([path, size]) =>
              path === 'Max Payne Savegames/savegame001.mps' && size > 0);
          }, null, { polling: 250, timeout: Math.min(15000, timeout()) });
          update({ savedOk: true });
          // Drop the direct chapter URL so the reload opens the load menu.
          await page.evaluate(url => history.replaceState(null, '', url), lobby.href);
          await page.reload({ waitUntil: 'domcontentloaded', timeout: timeout() });
          await openLauncher();
          await wait(() => MPLauncher.ui.saves.some(s => s.id === '1'));
          if (await row('cargar').count()) {
            await click('cargar');
            await wait(() => MPLauncher.ui.screen === 'saves' && MPLauncher.ui.mode === 'idle');
            await pick('save:1');
          } else {
            await pick('continuar');
          }
          await wait(() => appFsm.phase === PHASE.PLAYING);
          saved = true;
          previous = controlSince = null;
          nextComicTap = inControlMs = 0;
          continue;
        }
        update({ reachedControl: true, startMs: controlSince, actualGpu: s.webgl ? 'webgl' : 'webgpu', actualDevice: s.device });
        await shot('control');
        const blank = await blankPicture(page);
        if (blank) fail(blank);
        if ((gpu === 'webgl') !== s.webgl) throw new Error('requested GPU backend unavailable');
        if (!s.total) throw new Error('level has no route');
        await page.evaluate(level => {
          if (MPFF.read()?.level !== level) return;
          MPFF.autoplay(level).catch(e => { window.sweepRouteError = String(e); });
        }, level);
        ran = true;
      }
      if (!mid && s.reached && s.reached >= Math.ceil(s.total / 2)) { await shot('mid'); mid = true; }
      if (s.routeError) throw new Error(s.routeError);
    }
    if (!fatal && !exit) throw new Error('deadline approaching without a game exit');
    if (exit) await shot('end');
    if (exit) await sleep(2100); // One periodic telemetry POST after the exit sample.
  } catch (e) {
    update({ error: e.message });
  } finally {
    if (!exit) await shot('end').catch(() => {});
    await browser.close();
  }
}

function telemetry(dir, row) {
  const file = join(dir, `webcheck${row.port < 5200 ? '' : '-' + row.port}.telemetry.ndjson`);     // tools/serve.py names it
  const messages = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
  const header = messages.find(m => m.kind === 'session');
  row.deaths = header ? messages.filter(m => m.kind === 'death' && m.level === row.level && m.t <= (row.endMs ?? Infinity)).length : null;
  row.comicSeen ||= messages.some(m => m.kind === 'mode' && m.mode === 'comic' && m.t < (row.startMs ?? Infinity));
  row.comicPassed = row.reachedControl ? (row.comicSeen ? (row.comicTaps ? 'yes (Esc)' : 'yes') : 'not observed') : 'unconfirmed';
  if (!header || !row.reachedControl) return;
  const [t, present, mode] = ['t', 'present', 'mode'].map(c => header.cols.indexOf(c));
  const gameMode = header.modes.indexOf('game');
  const frames = [];
  let last = null;
  for (const r of messages.flatMap(m => m.rows || []).sort((a, b) => a[t] - b[t])) {
    if (r[t] < row.startMs || r[t] > (row.endMs ?? Infinity)) continue;
    if (r[mode] !== gameMode) { last = null; continue; }
    if (!r[present]) continue;
    if (last !== null && r[t] > last) frames.push(r[t] - last);
    last = r[t];
  }
  frames.sort((a, b) => a - b);
  if (frames.length) {
    const fps = p => round(1000 / frames[Math.floor((frames.length - 1) * p)]);
    Object.assign(row, { fpsP50: fps(0.5), fpsP1: fps(0.99), worstFrameMs: round(frames.at(-1)), frameSamples: frames.length });
  }
}

const active = new Set();
function runLevel(level, options, output) {
  return new Promise(done => {
    const dir = join(output, level);
    mkdirSync(dir);
    const row = { level, booted: false, comicSeen: false, reachedControl: false, inControlSeconds: 0,
      routeReached: 0, routeTotal: null, exit: null, exitSource: null, deaths: null, stopLine: null,
      fpsP50: null, fpsP1: null, worstFrameMs: null, screenshots: {} };
    row.soundLost = 0;
    row.audioMixed = null;
    if (options.saveload) Object.assign(row, { savedOk: false, loadedLevel: null, loadedInControl: false });
    // serve.py derives the save directory from the game path's parent.
    const gamePath = options.saveload ? join(dir, 'game') : games;
    if (options.saveload) symlinkSync(games, gamePath);
    let server, worker, chromePid, finished = false, stderr = '';
    const finish = reason => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      active.delete(finish);
      // Playwright launches Chrome as its own process group on Unix.
      if (chromePid) try { process.kill(-chromePid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
      worker?.kill('SIGKILL');
      server?.kill('SIGKILL');
      try { telemetry(dir, row); } catch (e) { row.error ||= 'telemetry: ' + e.message; }
      row.reason = reason || row.stopLine || row.error || (!row.reachedControl ? 'level never reached control'
        : !row.exit ? 'game exit unconfirmed' : row.deaths ? 'player died' : !row.frameSamples ? 'no gameplay telemetry'
        : Object.keys(row.screenshots).length !== 3 ? 'missing phase screenshot' : '');
      row.status = row.reason ? 'FAIL' : 'PASS';
      console.log(`${row.status} ${level} ${row.routeReached}/${row.routeTotal ?? '?'} ${row.reason || row.exit}`);
      done(row);
    };
    const stopAt = Date.now() + options.secs * 1000 - (options.secs >= 10 ? 3000 : 0);
    const deadline = setTimeout(() => finish(row.stopLine || row.error || `deadline (${options.secs}s): ${row.reachedControl ? 'route or exit' : 'boot or opening'}`), options.secs * 1000);
    active.add(finish);
    const portBase = options.portBase;
    const serve = port => {
      if (port > portBase + 9) return finish(`no free port in ${portBase}-${portBase + 9}`);
      stderr = '';
      server = spawn('python3', ['tools/serve.py', gamePath, port], { env: { ...process.env, RN_SWEEP_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      server.stderr.on('data', b => { stderr = (stderr + b).slice(-8192); });
      server.once('error', e => finish(e.message));
      server.once('close', () => {
        if (finished) return;
        if (!worker && /Address already in use|EADDRINUSE/.test(stderr)) serve(port + 1);
        else finish('server exited: ' + stderr.trim().split('\n').at(-1));
      });
      server.stdout.setEncoding('utf8');
      let ready = '';
      server.stdout.on('data', b => {
        if (finished || worker || !(ready += b).includes('sweep ready\n')) return;
        row.port = port;
        worker = fork(script, ['--worker'], { env: { ...process.env, DEBUG: 'pw:browser', DEBUG_COLORS: '0' }, silent: true });
        worker.stdout.resume();
        createInterface({ input: worker.stderr }).on('line', line => {
          const pid = /pw:browser <launched> pid=(\d+)$/.exec(line);
          if (pid) chromePid = Number(pid[1]);
          if (line.includes(`[pid=${chromePid}] <process did exit:`)) chromePid = undefined;
        });
        worker.on('message', ({ patch, shot }) => {
          if (finished) return;
          if (patch) Object.assign(row, patch);
          if (shot) row.screenshots[shot[0]] = `${level}/${shot[1]}`;
        });
        worker.once('error', e => finish(e.message));
        worker.once('close', code => finish(code ? 'browser worker exited: ' + code : ''));
        worker.send({ port, level, gpu: options.gpu, device: options.device, dir, lastLevel: level === order.at(-1), stopAt,
          launcher: options.launcher, saveload: options.saveload, profile: options.profile, nomovies: options.nomovies,
          nomusic: options.nomusic, crash: options.crash, env: options.env, query: options.query });
      });
    };
    serve(options.portBase);
  });
}

const esc = value => String(value ?? '—').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function report(rows, options) {
  const headings = ['Level', 'Result', 'Reason / STOP', 'Boot', 'Comic passed', 'Control (s)', 'Route', 'Exit / source',
    'Deaths', 'Lost sound cues', 'Mixed frames', ...(options.saveload ? ['Saved', 'Loaded level', 'Loaded in control'] : []), 'FPS p50', 'FPS p1', 'Worst frame (ms)', 'Control', 'Mid-route', 'End'];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Gameplay sweep</title>
<style>body{font:14px system-ui;margin:24px}table{border-collapse:collapse}th,td{text-align:left;padding:8px;border:1px solid #ccc}
img{width:140px;height:auto}.PASS{color:#17652a}.FAIL{color:#a31919}</style><h1>Gameplay sweep</h1>
<p>${esc(options.device)} · ${esc(options.gpu)} · ${options.jobs} parallel · ${options.secs}s deadline</p>
<table><thead><tr>${headings.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>
${rows.map(r => `<tr class="${r.status}">${[r.level, r.status, [r.reason, r.stopLine === r.reason ? '' : r.stopLine].filter(Boolean).join(' | ') || '—',
    r.booted ? 'yes' : 'no', r.comicPassed, r.inControlSeconds, `${r.routeReached}/${r.routeTotal ?? '?'}`,
    r.exit && `${r.exit} / ${r.exitSource}`, r.deaths, r.soundLost, r.audioMixed,
    ...(options.saveload ? [r.savedOk, r.loadedLevel, r.loadedInControl] : []), r.fpsP50, r.fpsP1, r.worstFrameMs].map(v => `<td>${esc(v)}</td>`).join('')}
${['control', 'mid', 'end'].map(k => { const p = esc(r.screenshots[k]); return r.screenshots[k] ? `<td><a href="${p}"><img src="${p}" alt="${k}"></a></td>` : '<td>—</td>'; }).join('')}</tr>`).join('\n')}
</tbody></table></html>\n`;
}

function baseline(rows, old) {
  for (const row of rows) {
    const prev = old.find(r => r.level === row.level);
    if (!prev) continue;
    // Runs are not deterministic (AGENTS.md): two runs on 2026-12-03 (builds differing only in host/jump.c line handling) moved p50 by up to 3 fps, p1 by half and the
    // worst frame by 4x. Events count exactly; frame times only past that noise.
    const worse = ['routeReached'].filter(k => prev[k] != null && (row[k] == null || row[k] < prev[k]));
    if (prev.fpsP50 != null && (row.fpsP50 == null || row.fpsP50 < prev.fpsP50 - 5)) worse.push('fpsP50');
    if (prev.fpsP1 != null && (row.fpsP1 == null || row.fpsP1 < prev.fpsP1 * 0.4)) worse.push('fpsP1');
    if (prev.worstFrameMs != null && row.worstFrameMs > Math.max(100, prev.worstFrameMs * 4)) worse.push('worstFrameMs');
    if (prev.deaths != null && (row.deaths == null || row.deaths > prev.deaths)) worse.push('deaths');
    worse.push(...['booted', 'reachedControl', 'comicSeen'].filter(k => prev[k] && !row[k]));
    if (prev.exit && prev.exit !== row.exit) worse.push('exit');
    if (prev.status === 'PASS' && row.status === 'FAIL') worse.push('status');
    if (worse.length) console.log(`REGRESSION ${row.level} ${worse.map(k => `${k} ${prev[k]} → ${row[k]}`).join(', ')}`);
  }
}

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
let order;
if (process.argv[2] === '--worker') {
  process.once('message', async work => {
    try { await browserRun(work); }
    catch (e) { process.send({ patch: { error: e.message } }); }
    finally { process.disconnect(); }
  });
} else {
  try {
    const { values: options } = parseArgs({ options: {
      launcher: { type: 'boolean' }, saveload: { type: 'boolean' },
      nomovies: { type: 'boolean' }, nomusic: { type: 'boolean' }, crash: { type: 'boolean' },
      profile: { type: 'string' }, env: { type: 'string' }, query: { type: 'string' }, 'port-base': { type: 'string', default: '5190' },
      levels: { type: 'string' }, jobs: { type: 'string', default: '2' }, secs: { type: 'string', default: '600' },
      gpu: { type: 'string', default: 'webgpu' }, device: { type: 'string', default: 'desktop' }, baseline: { type: 'string' }
    } });
    options.jobs = Number(options.jobs);
    options.secs = Number(options.secs);
    options.portBase = Number(options['port-base']);
    if (!Number.isInteger(options.jobs) || options.jobs < 1 || options.jobs > 10 || !Number.isFinite(options.secs)
        || options.secs <= 0 || options.secs * 1000 > 2147483647 || !['webgpu', 'webgl'].includes(options.gpu)
        || !['desktop', 'phone'].includes(options.device)
        || !Number.isInteger(options.portBase) || options.portBase < 1024 || options.portBase > 60000)
      throw new Error('invalid jobs, secs, gpu, device, or port-base');
    // The browser script defines its order synchronously. Leave its asset fetch pending.
    const sandbox = { window: {}, fetch: () => new Promise(() => {}) };
    runInNewContext(readFileSync('web/ffwd.js', 'utf8'), sandbox);
    order = sandbox.window.MPFF.ORDER;
    const ids = new Set(readFileSync('web/level_hint.tsv', 'utf8').trim().split('\n').map(l => l.split('\t')[0]));
    if (ids.size !== order.length || order.some(l => !ids.has(l))) throw new Error('level_hint.tsv and MPFF.ORDER disagree');
    const requested = options.levels?.split(',') ?? order;
    if (requested.some(l => !ids.has(l))) throw new Error('unknown level in --levels');
    const levels = order.filter(l => requested.includes(l));
    const old = options.baseline && JSON.parse(readFileSync(options.baseline, 'utf8')).results;
    if (!existsSync(games) || !existsSync('web/out/maxpayne.wasm')) throw new Error('expected ~/Games/maxpayne-cc and a web build in web/out');
    const output = resolve('out/sweep', new Date().toISOString().replaceAll(':', '-') + '-' + process.pid);
    mkdirSync(output, { recursive: true });
    console.log(output);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      for (const stop of active) stop(signal);
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
    const results = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(options.jobs, levels.length) }, async () => {
      while (next < levels.length) {
        const i = next++;
        results[i] = await runLevel(levels[i], options, output);
      }
    }));
    writeFileSync(join(output, 'results.json'), JSON.stringify({ options, results }, null, 2) + '\n');
    writeFileSync(join(output, 'report.html'), report(results, options));
    if (old) baseline(results, old);
    process.exitCode = results.filter(r => r.status === 'FAIL').length;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
