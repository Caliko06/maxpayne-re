// How far the player runs in 2 s of a held key, measured in the page every 20 ms: node tools/mid/speed.mjs <port> <level> name=<package>[?query] ...
// Prints for every key the metres of each run and the time from the key to the first move; packages one after another in one level each.
import { spawn } from 'node:child_process'; import { rmSync } from 'node:fs'; import { launchGate } from '../webgate.mjs'; import { setTimeout as sleep } from 'node:timers/promises';
const [, , P, LEVEL, ...L] = process.argv;
await Promise.all(L.map(async (one, k) => {
  const name = one.slice(0, one.indexOf('=')), [dist, q = ''] = one.slice(one.indexOf('=') + 1).split('?'), port = +P + k, base = `http://localhost:${port}`;
  const srv = spawn('python3', ['tools/static_server.py', String(port), dist], { stdio: 'ignore' }); for (let n = 0; n < 60 && !await fetch(base).then(r => r.ok, () => 0); n++) await sleep(100);
  const b = await launchGate(base, { profileTag: '-speed' }), p = b.pages()[0] || await b.newPage(); await p.goto(`${base}/?nolauncher&level=${LEVEL}&step=1&born=0&${q}`, { waitUntil: 'commit' });
  const ok = () => p.evaluate(() => { const s = window.MPFF?.read?.(); return s?.mode === 3 && (s.flags >> 8 & 15) === 1 && s.control & 1; }).catch(() => 0);
  for (const e = Date.now() + 90000; Date.now() < e && !await ok(); await sleep(200)); await sleep(4000);
  const out = [];
  for (let n = 0; n < 4; n++) for (const key of ['KeyS', 'KeyW']) {
    const run = p.evaluate(() => new Promise(done => { const t0 = performance.now(), at = () => window.MPFF.read().pos.slice(); let a = at(), first = 0, sum = 0; const s = a; const t = setInterval(() => { const c = at(), d = Math.hypot(...c.map((x, i) => x - a[i])); if (d < 3) sum += d; if (!first && Math.hypot(...c.map((x, i) => x - s[i])) > .02) first = performance.now() - t0; a = c; if (performance.now() - t0 > 2000) { clearInterval(t); done([+sum.toFixed(2), Math.round(first)]); } }, 20); }));
    await p.keyboard.down(key); const r = await run; await p.keyboard.up(key); await sleep(500); out.push(`${key.at(-1)} ${r.join('m/')}ms`);
  }
  console.log(`${name}: ${out.join('  ')} ${await ok() ? '' : 'NOT IN PLAY AT THE END'}`); await b.close(); srv.kill(); rmSync(`build/chrome-gate-${port}-speed`, { recursive: true, force: true });
}));
process.exit(0);
