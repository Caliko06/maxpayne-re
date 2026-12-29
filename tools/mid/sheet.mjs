// Pictures one under the other on one sheet: node tools/mid/sheet.mjs <out.png> <a.png> <b.png> ...   (macOS sips reads them; all must be as wide)
import { execFileSync } from 'node:child_process'; import { readFileSync, unlinkSync } from 'node:fs'; import { png } from './pkt.mjs';
const [out, ...files] = process.argv.slice(2), all = files.map((f, i) => { const t = `${out}.${i}.bmp`; execFileSync('sips', ['-s', 'format', 'bmp', '--resampleWidth', process.env.W || '1100', f, '--out', t], { stdio: 'ignore' }); const b = readFileSync(t); unlinkSync(t);
  const at = b.readUInt32LE(10), w = b.readInt32LE(18), H = b.readInt32LE(22), h = Math.abs(H), n = b.readUInt16LE(28) >> 3, pitch = w * n + 3 & ~3, o = new Uint8ClampedArray(4 * w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = at + pitch * (H > 0 ? h - 1 - y : y) + n * x, q = 4 * (w * y + x); o[q] = b[p + 2]; o[q + 1] = b[p + 1]; o[q + 2] = b[p]; o[q + 3] = 255; } return { w, h, o }; });
const w = Math.max(...all.map(a => a.w)), h = all.reduce((s, a) => s + a.h, 0), o = new Uint8ClampedArray(4 * w * h); let y = 0;
for (const a of all) { for (let r = 0; r < a.h; r++) o.set(a.o.subarray(4 * a.w * r, 4 * a.w * (r + 1)), 4 * w * (y + r)); y += a.h; } png(out, o, w, h);
