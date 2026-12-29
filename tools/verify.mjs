// The product played for real, side by side: the automatic player (tools/ghost/ghost.mjs: walks, aims, shoots, can die; no level jump, no
// god mode) starts New Game on each package at the same time, so both feel the same load. It fails on any engine or page error.
//   node tools/verify.mjs new=build/public-cdn live=<package> [--secs 400] [--from part1_level3] [--out out/verify] [--port 6310] [--args "--hands 1"]
// A package may carry a page query: fast=build/public-cdn?mid=1.
// --from starts at a level (a quick look at one map); without it the run is the player's own: menu, New Game, intro, comics, play.
// <out>/index.html: numbers and pictures of the same second side by side; <out>/verdict.json; <out>/<name>/ (page.log, state.tsv, pictures every 10 s).
import { spawn, execFileSync } from 'node:child_process'; import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { gateStop } from './webgate.mjs';
const A = process.argv.slice(2), opt = { secs: 400, out: 'out/verify', port: 6310, args: '' }, pkgs = [];
for (let i = 0; i < A.length; i++) if (A[i].startsWith('--')) opt[A[i].slice(2)] = A[++i]; else pkgs.push([A[i].slice(0, A[i].indexOf('=')), ...A[i].slice(A[i].indexOf('=') + 1).split('?')]);
const kids = [], end = () => { for (const k of kids) k.kill(); }; for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { end(); process.exit(1); });
// CPU seconds and memory of one browser: the process with our profile directory and its children.
function usage(tag) {
  const ps = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,time=,rss=,command='], { maxBuffer: 1 << 26 }).toString().split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+([\d:.]+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean);
  const mine = new Set(ps.filter(p => p[5].includes(tag) && /--headless/.test(p[5])).map(p => p[1])); for (let k = 0; k < 3; k++) for (const p of ps) if (mine.has(p[2])) mine.add(p[1]);
  let cpu = 0, rss = 0; for (const p of ps) if (mine.has(p[1])) { cpu += p[3].split(':').reduce((a, b) => a * 60 + +b, 0); rss += +p[4]; } return { cpu, rss: rss / 1024, pids: mine };
}
// macOS: what the processes really hold, the graphics card's memory with it (ps does not count that).
const footprint = pids => { try { let mb = 0; for (const l of execFileSync('top', ['-l', '1', '-stats', 'pid,mem'], { maxBuffer: 1 << 24 }).toString().split('\n')) { const m = /^\s*(\d+)\s+(\d+)([KMGB])/.exec(l); if (m && pids.has(m[1])) mb += +m[2] * { B: 0, K: 1 / 1024, M: 1, G: 1024 }[m[3]]; } return mb; } catch { return 0; } };
async function run([name, dist, query = ''], k) {
  const port = +opt.port + k, out = `${opt.out}/${name}`, prof = `build/chrome-gate-${port}-verify`, use = []; rmSync(out, { recursive: true, force: true }); rmSync(prof, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
  const srv = spawn('python3', ['tools/static_server.py', String(port), dist], { stdio: 'ignore' }); kids.push(srv);
  for (let n = 0; n < 60 && !await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok, () => 0); n++) await sleep(100);
  const t0 = Date.now(), g = spawn('node', ['tools/ghost/ghost.mjs', '--port', port, '--secs', opt.secs, '--profile', prof, '--shots', 'jpg', '--shotevery', '10', '--out', out,
    ...(opt.from ? ['--plan', 'play', '--from', opt.from] : ['--plan', 'newgame']), ...opt.args.split(' ').filter(Boolean)].map(String), { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RN_PAGE_QUERY: `${query ? query + '&' : ''}capture=1` } }); kids.push(g);
  g.stdout.on('data', d => { for (const l of String(d).split('\n')) if (/phase |death|STOP|pageerror|driver error|reached|report:/.test(l)) console.log(`${name.padEnd(5)} ${l.slice(0, 170)}`); });
  const timer = setInterval(() => { try { const u = usage(prof); use.push({ t: (Date.now() - t0) / 1000, ...u, real: use.length % 8 === 7 ? footprint(u.pids) : 0 }); } catch { /* gone */ } }, 2000);
  await new Promise(r => g.on('exit', r)); clearInterval(timer); srv.kill(); rmSync(prof, { recursive: true, force: true });
  return verdict(name, out, use);
}
function verdict(name, out, use) {
  const log = readFileSync(`${out}/page.log`, 'utf8').split('\n'), rep = (() => { try { return JSON.parse(readFileSync(`${out}/report.json`, 'utf8')); } catch { return {}; } })();
  const [head, ...rows] = readFileSync(`${out}/state.tsv`, 'utf8').trim().split('\n').map(l => l.split('\t')), C = Object.fromEntries(head.map((n, i) => [n, i])), v = (r, n) => +r[C[n]];
  const errors = log.filter(l => gateStop.test(l.replace(/^[\d.]+ (page |pageerror: )?/, m => m.includes('pageerror') ? 'STOP ' : '')) || / pageerror: |worker trap|driver error/.test(l));
  // Play = the game mode with the player's own controls, two rows in a row, alive.
  let secs = 0, drawn = 0, shown = 0, g25 = 0, g50 = 0, gmax = 0, cpu = 0, metres = 0; const at = t => { let a = use[0]; for (const u of use) if (u.t <= t) a = u; return a?.cpu || 0; }; const ok = r => r[C.mode] === 'game' && v(r, 'control') & 1 && !(v(r, 'flags') & 4);
  const slow = []; for (let i = 1; i < rows.length; i++) { const a = rows[i - 1], b = rows[i], dt = v(b, 't') - v(a, 't'); if (!ok(a) || !ok(b) || a[C.level] !== b[C.level] || dt <= 0 || v(b, 'shown') < v(a, 'shown')) continue;
    secs += dt; drawn += v(b, 'frame') - v(a, 'frame'); shown += v(b, 'shown') - v(a, 'shown'); g25 += v(b, 'g25') - v(a, 'g25'); g50 += v(b, 'g50') - v(a, 'g50'); gmax = Math.max(gmax, v(b, 'gmax')); cpu += at(v(b, 't')) - at(v(a, 't')); const d = Math.hypot(...['x', 'y', 'z'].map(n => v(b, n) - v(a, n))); if (d < 15) metres += d; slow.push((v(b, 'shown') - v(a, 'shown')) / dt); }
  const first = rows.find(ok), menu = rows.find(r => r[C.mode] === 'menu'); slow.sort((a, b) => a - b); const kills = rows.reduce((n, r, i) => n + (i && r[C.level] === rows[i - 1][C.level] ? Math.max(0, v(rows[i - 1], 'alive') - v(r, 'alive')) : 0), 0), r1 = x => +x.toFixed(1);
  const snd = log.filter(l => /dsound report/.test(l)).pop() || '', m = /Play calls (\d+) \(started \d+, audible (\d+).*not mixed (\d+), held (\d+).*never filled (\d+)/.exec(snd);
  return { name, pass: !errors.length && secs > 20 && shown / secs > 50, errors: errors.length, error: errors[0]?.slice(0, 200) || '', menu: menu && r1(v(menu, 't')), control: first && r1(v(first, 't')), levels: rep.levels, played: r1(secs), metres: Math.round(metres), kills, deaths: rep.deaths,
    pictures: r1(shown / secs), gameSteps: r1(drawn / secs), worstSecond: r1(slow[0] || 0), over25per1000: r1(1000 * g25 / Math.max(1, shown)), over50: g50, longestMs: r1(gmax), cpuCores: +(cpu / secs).toFixed(2), rssMB: Math.round(Math.max(...use.map(u => u.rss))), realMB: Math.round(Math.max(...use.map(u => u.real))), realAll: use.filter(u => u.real).map(u => Math.round(u.real)).join(' '), sounds: m && { played: +m[1], audible: +m[2], lost: +m[3] + +m[4] + +m[5] }, end: rep.end };
}
const all = await Promise.all(pkgs.map(run)); writeFileSync(`${opt.out}/verdict.json`, JSON.stringify(all, null, 1));
const pics = pkgs.map(([n]) => readdirSync(`${opt.out}/${n}`).filter(f => /_t\d+\.jpg$/.test(f))), keys = Object.keys(all[0]).filter(k => !['name', 'end', 'levels'].includes(k)), text = x => String(typeof x === 'object' && x ? JSON.stringify(x) : x ?? '').replace(/</g, '&lt;');
writeFileSync(`${opt.out}/index.html`, `<!doctype html><meta charset=utf-8><title>verify</title><style>body{background:#111;color:#ddd;font:14px system-ui;margin:20px}td,th{padding:3px 14px;text-align:left}img{width:100%;display:block}.g{display:grid;grid-template-columns:repeat(${pkgs.length},1fr);gap:4px}</style>
<table><tr><th>${all.map(r => `<th>${r.name}: ${r.pass ? 'PASS' : 'FAIL'}`).join('')}${keys.map(k => `<tr><td>${k}${all.map(r => `<td>${text(r[k])}`).join('')}`).join('')}</table><div class=g>${pics[0].map((_, i) => pkgs.map(([n], k) => pics[k][i] ? `<img loading=lazy src="${n}/${pics[k][i]}" title="${pics[k][i]}">` : '<i></i>').join('')).join('')}</div>`);
for (const r of all) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${JSON.stringify(r)}`);
end(); process.exit(all.every(r => r.pass) ? 0 : 1);
