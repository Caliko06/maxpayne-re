// Stairs on edges, still and while the camera turns: node tools/lab/aa_crawl.mjs <dir> <variant> ...   (<variant>_0.png .. _3.png, each a quarter pixel further)
// Every picture goes through the same soft filter first (1.5 px, about what an eye resolves on a 460 dpi phone at 30 cm), so blur alone wins nothing
// and stairs of a coarse picture stay. Counted only near polygon edges: where native with 1 and with 4 samples (n1, n4) differ, 4 px around.
// Controls that must lose: 'gray' (flat) and 'n1blur' (native, 1 sample, softened). If gray is not last the number means nothing.
// still = mean |variant - ref|, crawl = mean |step of variant - step of ref|, 0..255. The part is all of the picture, or X,Y,W,H in PART.
import { execFileSync } from 'node:child_process';
const [dir, ...vs] = process.argv.slice(2), [X, Y, W, H] = (process.env.PART || '0,0,2556,1179').split(',').map(Number), n = W * H;
const px = (f, pre) => execFileSync('ffmpeg', ['-loglevel', 'error', '-i', `${dir}/${f}.png`, '-vf', `crop=${W}:${H}:${X}:${Y},format=gray${pre},${'gblur=sigma=1.5'}`, '-f', 'rawvideo', '-'], { maxBuffer: 1e8 });
const raw = f => execFileSync('ffmpeg', ['-loglevel', 'error', '-i', `${dir}/${f}.png`, '-vf', `crop=${W}:${H}:${X}:${Y},format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1e8 });
const mask = new Uint8Array(n), I = [0, 1, 2, 3];
for (const i of I) { const a = raw('n1_' + i), b = raw('n4_' + i); for (let k = 0; k < n; k++) if (Math.abs(a[k] - b[k]) > 10) { const x = k % W, y = k / W | 0; for (let v = Math.max(0, y - 4); v <= Math.min(H - 1, y + 4); v++) mask.fill(1, v * W + Math.max(0, x - 4), v * W + Math.min(W, x + 5)); } }
const m = mask.reduce((a, b) => a + b, 0), R = I.map(i => px('ref_' + i, '')); const got = {}; console.log(dir, 'edge pixels', (100 * m / n).toFixed(1) + '%');
for (const v of [...vs, 'n1blur', 'gray']) {
  const A = I.map(i => v === 'gray' ? Buffer.alloc(n, 90) : v === 'n1blur' ? px('n1_' + i, ',gblur=sigma=1.2') : px(`${v}_${i}`, '')); let c = 0, s = 0;
  for (let k = 0; k < n; k++) if (mask[k]) { for (const i of I) s += Math.abs(A[i][k] - R[i][k]); for (let i = 0; i < 3; i++) c += Math.abs((A[i + 1][k] - A[i][k]) - (R[i + 1][k] - R[i][k])); }
  got[v] = +(s / m / 4).toFixed(2); console.log('  ' + v.padEnd(8), 'still', (s / m / 4).toFixed(2).padStart(6), ' crawl', (c / m / 3).toFixed(3));
}
console.log(JSON.stringify({ before: got[vs[0]], after: got[vs[1]] }));      // the first two, for tools/bitacora
