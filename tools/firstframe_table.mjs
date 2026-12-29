// Phase table from tools/firstframe.mjs runs: node tools/firstframe_table.mjs <run.json>...
// The timeline is cut at moments the player or the engine can see; inside the engine's part the game thread's exclusive buckets say what it did.
import { readFileSync } from 'node:fs';
const cols = [];
for (const f of process.argv.slice(2)) {
  const j = JSON.parse(readFileSync(f, 'utf8')), o = {}, m = j.marks, end = m.curtain || m.steady || j.rows.at(-1)?.[0] || 0, S = ms => ms / 1000;
  const at = t => { let r = j.rows[0]; for (const x of j.rows) if (x[0] <= t) r = x; else break; return r; };
  const srv = j.server.map(r => ({ ...r, s: r.t - j.origin, e: (r.end || r.t) - j.origin })), by = re => srv.filter(r => re.test(r.path));
  const mb = L => L.reduce((a, r) => a + r.bytes, 0) / 1e6, last = L => Math.max(0, ...L.filter(r => r.s < end).map(r => r.e));
  const compiled = j.cons.find(c => /wasm compiled at/.test(c[1])), first = j.cons.find(c => /d3d8 Present 1:/.test(c[1]));
  const z = at(end), a = j.rows[0], loadAt = (j.cons.find(c => /RN_JUMP: '[^']*gm_init.*sent/.test(c[1]))?.[0] - j.origin) || 0;
  o['page scripts in'] = S(last(by(/^\/(index\.html|.*\.js)$/).filter(r => !/deferred/.test(r.path))));
  o['engine wasm in'] = S(last(by(/out\/maxpayne\.wasm$/)));
  o['wasm compiled'] = compiled ? +/at (\d+)/.exec(compiled[1])[1] / 1000 : 0;
  o['boot pack + bundles in'] = S(last(by(/packs\/boot-|\/boot-/)));
  o['game images in'] = S(last(by(/^\/img\//)));
  o['engine running'] = S(m.engine || 0);
  o['first Present'] = first ? S(first[0] - j.origin) : 0;
  o['level load starts (gm_init)'] = S(loadAt);
  o['level pack in'] = S(last(by(/packs\/part/)));
  o['FIRST PLAYABLE FRAME'] = S(end);
  o['control'] = S(m.control || 0);
  if (z && a) { const d = k => (z[k] - 0) / 1000;
    o['  game thread: waits/reads files'] = d(5); o['  JPEG decode'] = d(6); o['  texture CPU (scale, convert, mips)'] = d(7); o['  texture hand-off copy'] = d(8); o['  waits renderer (GPU)'] = d(9);
    o['  sleeps/waits + GIL (inside others)'] = d(13) + d(14); o['  everything else (game code, tables)'] = d(4) + (0);
    o['  renderer busy'] = d(16); o['  renderer: writeTexture'] = d(17); o['  renderer: pipelines'] = d(18); o['  textures n'] = z[10]; o['  texture MB'] = z[11]; o['  pipelines n'] = z[20]; }
  const before = srv.filter(r => r.s < end);
  o['MB on the wire before it'] = mb(before); o['requests before it'] = before.length; o['  MB engine'] = mb(before.filter(r => r.cls === 'engine')); o['  MB images'] = mb(before.filter(r => r.cls === 'img'));
  o['  MB boot data'] = mb(before.filter(r => /packs\/boot-|\/boot-/.test(r.path))); o['  MB level pack'] = mb(before.filter(r => /packs\/part/.test(r.path)));
  o['  MB pieces/ranges (pack misses)'] = mb(before.filter(r => r.cls === 'gamez' || r.cls === 'game')); o['  MB other'] = mb(before.filter(r => !['engine', 'img', 'gamez', 'game', 'packs'].includes(r.cls) && !/\/boot-/.test(r.path)));
  cols.push([f.split('/').pop().replace('.json', ''), o]);
}
const keys = [...new Set(cols.flatMap(c => Object.keys(c[1])))];
console.log(`| s (or as named) | ${cols.map(c => c[0]).join(' | ')} |\n|---|${cols.map(() => '---:|').join('')}`);
for (const k of keys) console.log(`| ${k.replace(/^ +/, '· ')} | ${cols.map(c => c[1][k] === undefined ? '-' : (+c[1][k]).toFixed(1)).join(' | ')} |`);
