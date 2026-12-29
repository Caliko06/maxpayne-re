// node tools/weak/texcmp.mjs a.json b.json : two TEX= dumps of tools/weak/play.mjs. Pairs the textures by what they show and prints how far they are apart, per mip level (0-255).
import { readFileSync } from 'node:fs';
const [A, B] = process.argv.slice(2, 4).map(f => JSON.parse(readFileSync(f))), used = new Set(), sum = {}; let lone = 0; const bad = [];
const diff = (x, y) => { let s = 0, m = 0; for (let i = 0; i < x.length; i++) { const d = Math.abs(x[i] - y[i]); s += d; if (d > m) m = d; } return [s / x.length, m]; };
for (const a of A) {
  let best = null, at = -1; B.forEach((b, i) => { if (used.has(i) || b.w !== a.w || b.h !== a.h || b.n !== a.n) return; const l = Object.keys(a.lv).at(-1), d = diff(a.lv[l], b.lv[l])[0] + diff(a.lv[0], b.lv[0])[0]; if (best === null || d < best) { best = d; at = i; } });
  if (at < 0 || best > 24) { lone++; continue; } used.add(at);
  for (const l in a.lv) { const [m, x] = diff(a.lv[l], B[at].lv[l]), s = sum[l] ||= { n: 0, mean: 0, worstMean: 0, max: 0, same: 0 }; s.n++; s.mean += m; s.same += x === 0; s.worstMean = Math.max(s.worstMean, m); s.max = Math.max(s.max, x); if (m > 2) bad.push(`${a.w}x${a.h} level ${l}: mean ${m.toFixed(1)} max ${x}`); }
}
console.log(`${A.length} and ${B.length} textures, ${used.size} pairs, ${lone} without one`); for (const l in sum) console.log(`level ${l}: ${sum[l].n} pairs, ${sum[l].same} identical, mean ${(sum[l].mean / sum[l].n).toFixed(3)}, worst texture ${sum[l].worstMean.toFixed(2)}, largest single ${sum[l].max}`);
console.log(bad.slice(0, 12).join('\n'));
