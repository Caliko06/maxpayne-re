// A recording of tools/soft_capture.mjs in memory, and a PNG writer. For tools/mid/offline.mjs and tools/mid/holes.mjs.
import { openSync, readSync, fstatSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
export function png(path, rgba, w, h) {
  const raw = Buffer.alloc((4 * w + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(rgba.buffer, rgba.byteOffset + 4 * w * y, 4 * w).copy(raw, (4 * w + 1) * y + 1);
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const hd = Buffer.alloc(13); hd.writeUInt32BE(w); hd.writeUInt32BE(h, 4); hd[8] = 8; hd[9] = 6;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', hd), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
// res: the packets before the first frame (resources); frames: lists of packets, one list per Present. A packet is the argument of Soft.packet.
export function load(file) {
  const fd = openSync(file), size = fstatSync(fd).size, buf = new ArrayBuffer(size + 8 & ~7), heap = new Uint8Array(buf);
  for (let at = 0; at < size;) at += readSync(fd, heap, at, Math.min(1 << 30, size - at), at);
  const h = new Uint32Array(buf, 0, buf.byteLength >> 2), fh = new Float32Array(buf, 0, buf.byteLength >> 2), res = [], frames = []; let cur = [];
  for (let p = 0; p < size >> 2;) {
    const [, full, n, v, x, u, b, pr] = h.subarray(p, p + 8), cmd = 4 * (p + 8), vtx = cmd + 4 * n, idx = vtx + v, uni = idx + x, blob = uni + u, k = [cmd, n, vtx, v, idx, x, uni, u, blob, b];
    if (full) { cur.push(k); if (pr) { frames.push(cur); cur = []; } } else if (!frames.length) res.push(k);
    p = (blob + b) >> 2;
  }
  return { heap, h, fh, res, frames };
}
