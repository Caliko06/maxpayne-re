// The engine for browsers without wasm SIMD, forced in a current one: does it boot? URL=<page> node tools/lab/scalar_boot.mjs [webkit|chromium] [secs]
import { mute } from './mute.mjs';
import * as pw from 'playwright';
const [name = 'webkit', secs = '60'] = process.argv.slice(2), t0 = Date.now();
const b = await pw[name].launch({ headless: true, executablePath: process.env.EXE || undefined, args: name === 'chromium' ? ['--mute-audio', '--enable-unsafe-swiftshader'] : [] });
const c = await b.newContext({ viewport: { width: 1280, height: 720 } });
await mute(c);
await c.addInitScript(() => { const v = WebAssembly.validate; WebAssembly.validate = x => { const u = new Uint8Array(x.buffer || x); return u.includes(0x7b) && u.includes(0xfd) ? false : v.call(WebAssembly, x); }; });
const p = await c.newPage(), log = [], wasm = [];
p.on('console', m => log.push(((Date.now() - t0) / 1000).toFixed(1) + ' ' + m.text()));
p.on('pageerror', e => log.push('pageerror ' + e.message));
p.on('request', r => /\.wasm/.test(r.url()) && wasm.push(new URL(r.url()).pathname));
await p.goto(process.env.URL || 'http://127.0.0.1:5514/?nolauncher&level=tutorial');
let s = {};
while (Date.now() - t0 < secs * 1000 && !log.some(l => /STOP/.test(l))) {
  s = await p.evaluate(() => { const r = window.MPFF?.read?.(); return { simd: MP_SIMD, mode: r?.mode, ctl: r?.control, level: r?.level, shown: window.RN_PACE?.shown }; }).catch(() => ({}));
  if (s.mode === 3 && (s.ctl & 1)) break;
  await new Promise(r => setTimeout(r, 250));
}
const ok = s.mode === 3 && !!(s.ctl & 1) && !log.some(l => /STOP/.test(l));
console.log(ok ? 'PASS' : 'FAIL', name, ((Date.now() - t0) / 1000).toFixed(1) + ' s', JSON.stringify(s), wasm.join(' '));
console.log(log.filter(l => /STOP|DllMain|error|wasm/i.test(l)).slice(0, 14).join('\n') + '\n--\n' + log.slice(-6).join('\n'));
await b.close(); process.exit(ok ? 0 : 1);
