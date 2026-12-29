// Prints a comparative summary table and per-second waterfall from tools/firstframe_cdp.mjs JSON files.
// Usage: node tools/firstframe_waterfall.mjs <run1.json> [run2.json ...]
import { readFileSync } from 'node:fs';

const runs = process.argv.slice(2).map(f => ({ name: f.split('/').pop().replace(/\.json$/, ''), j: JSON.parse(readFileSync(f, 'utf8')) }));

const summarize = ({ name, j }) => {
  const m = j.marks || {};
  const end = m.control || m.steady || m.curtain || j.rows?.at(-1)?.[0] || 0;
  const menuT = m.menu || 0;
  const srv = (j.server || []).map(r => ({ ...r, s: r.t - j.origin, e: (r.end || r.t) - j.origin }));
  const mb = L => L.reduce((a, r) => a + r.bytes, 0) / 1e6;
  const before = t => srv.filter(r => r.s < t);
  const bCtl = before(end);
  const bMenu = menuT ? before(menuT) : [];
  const at = t => { let r = j.rows?.[0]; for (const x of j.rows || []) if (x[0] <= t) r = x; else break; return r; };
  const z = at(end) || [];
  const compiled = (j.cons || []).find(c => /wasm compiled at/.test(c[1]));
  const compiledS = compiled ? +/at (\d+)/.exec(compiled[1])[1] / 1000 : 0;
  return {
    name,
    net: `${j.mbit}M/${j.rtt}ms`,
    mode: j.mode,
    stop: j.stop ? 'STOP' : 'ok',
    engineS: (m.engine || 0) / 1000,
    compileS: compiledS,
    menuS: menuT / 1000,
    menuMB: menuT ? mb(bMenu) : 0,
    steadyS: (m.steady || 0) / 1000,
    controlS: end / 1000,
    ctlMB: mb(bCtl),
    ctlReqs: bCtl.length,
    mbEngine: mb(bCtl.filter(r => r.cls === 'engine')),
    mbImg: mb(bCtl.filter(r => r.cls === 'img')),
    mbBoot: mb(bCtl.filter(r => /packs\/boot-|\/boot-/.test(r.path))),
    mbLvlPack: mb(bCtl.filter(r => /packs\/part/.test(r.path))),
    mbMiss: mb(bCtl.filter(r => r.cls === 'gamez' || r.cls === 'game')),
    mbOther: mb(bCtl.filter(r => !['engine', 'img', 'gamez', 'game', 'packs'].includes(r.cls) && !/\/boot-/.test(r.path))),
    fileWaitS: (z[5] || 0) / 1000,
    jpegS: (z[6] || 0) / 1000,
    texCpuS: (z[7] || 0) / 1000,
    gpuWaitS: (z[9] || 0) / 1000,
    gameOtherS: (z[4] || 0) / 1000,
    renBusyS: (z[16] || 0) / 1000,
    renTexS: (z[17] || 0) / 1000,
    renPipeS: (z[18] || 0) / 1000,
    texN: z[10] || 0,
    texMB: z[11] || 0,
    pipesN: z[20] || 0,
  };
};

const S = runs.map(summarize);
const cols = [
  ['net', r => r.net],
  ['mode', r => r.mode],
  ['status', r => r.stop],
  ['wasm compiled (s)', r => r.compileS.toFixed(2)],
  ['engine up (s)', r => r.engineS.toFixed(2)],
  ['menu (s)', r => r.menuS ? r.menuS.toFixed(2) : '-'],
  ['MB to menu', r => r.menuS ? r.menuMB.toFixed(2) : '-'],
  ['level steady (s)', r => r.steadyS ? r.steadyS.toFixed(2) : '-'],
  ['control (s)', r => r.controlS.toFixed(2)],
  ['MB to control', r => r.ctlMB.toFixed(2)],
  ['reqs to control', r => String(r.ctlReqs)],
  ['  MB engine', r => r.mbEngine.toFixed(2)],
  ['  MB img', r => r.mbImg.toFixed(2)],
  ['  MB boot pack/bundle', r => r.mbBoot.toFixed(2)],
  ['  MB level pack', r => r.mbLvlPack.toFixed(2)],
  ['  MB gamez/game misses', r => r.mbMiss.toFixed(2)],
  ['  MB other (js/json/html)', r => r.mbOther.toFixed(2)],
  ['CPU file waits (s)', r => r.fileWaitS.toFixed(2)],
  ['CPU JPEG decode (s)', r => r.jpegS.toFixed(2)],
  ['CPU tex convert/mip (s)', r => r.texCpuS.toFixed(2)],
  ['CPU GPU wait (s)', r => r.gpuWaitS.toFixed(2)],
  ['CPU game code/tables (s)', r => r.gameOtherS.toFixed(2)],
  ['Renderer busy (s)', r => r.renBusyS.toFixed(2)],
  ['  writeTexture (s)', r => r.renTexS.toFixed(2)],
  ['  pipelines (s)', r => r.renPipeS.toFixed(2)],
  ['textures / MB / pipes', r => `${r.texN|0} / ${r.texMB.toFixed(0)}MB / ${r.pipesN|0}`],
];

console.log(`| Metric | ${S.map(r => r.name).join(' | ')} |`);
console.log(`|---|${S.map(() => '---:').join('|')}|`);
for (const [label, fn] of cols) {
  console.log(`| ${label} | ${S.map(fn).join(' | ')} |`);
}

// Per-second waterfall for each run
for (const { name, j } of runs) {
  const m = j.marks || {};
  const end = m.control || m.steady || j.rows?.at(-1)?.[0] || 0;
  const maxS = Math.min(90, Math.ceil(end / 1000));
  const srv = (j.server || []).map(r => ({ ...r, s: r.t - j.origin, e: Math.max(r.t + 1, r.end || r.t) - j.origin }));
  const rows = j.rows || [];
  const at = ms => { let r = rows[0]; for (const x of rows) if (x[0] <= ms) r = x; else break; return r; };
  console.log(`\n### Waterfall: ${name} (${j.mbit}M/${j.rtt}ms, ${j.mode}, control=${(end/1000).toFixed(2)}s)`);
  console.log('| sec | wire KB | active downloads | fileWait ms | jpeg ms | texCpu ms | gameCpu ms | ren ms | state |');
  console.log('|---:|---:|---|---:|---:|---:|---:|---:|---|');
  for (let sec = 0; sec < maxS; sec++) {
    const a = sec * 1000, b = (sec + 1) * 1000;
    let kb = 0;
    const cls = new Set();
    for (const r of srv) {
      const ov = Math.max(0, Math.min(r.e, b) - Math.max(r.s, a));
      if (ov > 0) {
        kb += (r.bytes * (ov / Math.max(1, r.e - r.s))) / 1024;
        const tag = /packs\/part/.test(r.path) ? 'lvlpack' : /packs\/boot|\/boot-/.test(r.path) ? 'boot' : (r.cls || 'other');
        cls.add(tag);
      }
    }
    const r0 = at(a), r1 = at(b);
    const d = idx => (r0 && r1 && r1[0] > a) ? Math.max(0, (r1[idx] || 0) - (r0[idx] || 0)) : 0;
    const st = r1 ? `m=${r1[1]} ${r1[22] || ''}${r1[23] ? ' CTL' : ''}` : (sec === 0 ? 'page/wasm' : 'boot/compile');
    console.log(`| ${sec}-${sec+1} | ${kb.toFixed(0)} | ${[...cls].join(',') || '-'} | ${d(5).toFixed(0)} | ${d(6).toFixed(0)} | ${d(7).toFixed(0)} | ${d(4).toFixed(0)} | ${d(16).toFixed(0)} | ${st} |`);
  }
}
