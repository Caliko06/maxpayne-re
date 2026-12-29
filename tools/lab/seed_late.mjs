// What a seed (tools/firstframe_seed.mjs) leaves out of gpu.bin, as one file in the order it should reach the screen, and the note that tells the
// renderer where each part is (web/gpu.js "A seed's textures"). lateOf(head, dumpDir, url): head = the world's head as JSON, dumpDir holds gpu.<s> and hd.<n>.
// Returns { late: Buffer for late.bin, tex: Map id -> { late, drop: levels of k.mips that become 0 } }.
import { readFileSync } from 'node:fs'; import { join } from 'node:path';
export function lateOf(head, dump, url) {
  const g = readFileSync(join(dump, `gpu.${head.slot}`)), far = head.gpu.tex.some(([, k]) => k.far?.some(Boolean)) ? readFileSync(join(dump, head.gpu.hd)) : null;
  const first = new Set(head.gpu.first?.tex), tex = new Map(), parts = []; let end = 0;
  const add = (from, at, n) => { const d = from.subarray(at, at + n); if (d.length !== n) throw new Error('the dump is cut'); parts.push(d); end += n; return [end - n, n]; };
  for (const [id, k] of [...head.gpu.tex].sort(([a, x], [b, y]) => first.has(b) - first.has(a) || y.w * y.h - x.w * x.h)) {
    if (k.target) continue;
    if (k.jpg && k.mips[2]) tex.set(id, { drop: [0, 1], late: { url, jpg: k.mips.slice(0, 2).filter(Boolean).map(m => add(g, m[2], m[3])) } });
    else if (k.far?.some(Boolean)) tex.set(id, { drop: [], late: { url, far: k.far.flatMap((f, l) => f ? [[l, f[0], f[1], ...add(far, f[2], f[3])]] : []) } });
  }
  return { tex, late: Buffer.concat(parts) };
}
