// Runs one difftest case per request read from stdin (tools/recomp/dt_wasm.py writes them), in V8, on the linked module.
import fs from 'fs';
import { createRequire } from 'module';
const M = await createRequire(import.meta.url)(process.argv[2])();
const rd = n => { const b = Buffer.allocUnsafe(n); for (let o = 0; o < n;) { const k = fs.readSync(0, b, o, n - o, null); if (!k) process.exit(0); o += k; } return b; };
const wr = b => { for (let o = 0; o < b.length;) { try { o += fs.writeSync(1, b, o); } catch (e) { if (e.code !== 'EAGAIN') throw e; } } };
const u8 = () => M.HEAPU8;
const [msz, nr] = new Uint32Array(new Uint8Array(rd(8)).buffer);
const mem = M._dt_init(msz), regs = [];
for (let k = 0; k < nr; k++) {
  const [b, s] = new Uint32Array(new Uint8Array(rd(8)).buffer), p = M._dt_region(b, s);
  u8().set(rd(s), p);
  regs.push([b, s, p]);
}
const ctx = M._dt_ctx(), CTX = 256;
wr(Buffer.from([1]));
for (;;) {
  const [e, nd] = new Uint32Array(new Uint8Array(rd(8)).buffer);          // entry; the last nd regions come with the case
  u8().set(rd(CTX), ctx);
  for (const [, s, p] of regs.slice(regs.length - nd)) u8().set(rd(s), p);
  M._dt_reset();
  let trap = '';
  try { M._dt_run(e); } catch (x) { if (x.message !== 'dt-stop') trap = String(x.message || x).slice(0, 80); }
  const n = M._dt_diff(), d = new Uint32Array(u8().buffer.slice(M._dt_dirty(), M._dt_dirty() + 4 * n));
  let why = trap ? 'trap ' + trap : '';
  if (!why) for (let p = M._dt_why(); u8()[p]; p++) why += String.fromCharCode(u8()[p]);
  const w = Buffer.from(why), head = Buffer.alloc(8);
  head.writeUInt32LE(w.length, 0); head.writeUInt32LE(n, 4);
  const out = [head, w, Buffer.from(u8().slice(ctx, ctx + CTX)), Buffer.from(d.buffer)];
  for (const a of d) out.push(Buffer.from(u8().slice(mem + a, mem + a + 4096)));
  wr(Buffer.concat(out));
}
