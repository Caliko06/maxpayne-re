// How fast can the engine's two halves be ready in a new browser? Every way on one sheet. node tools/wasm_lab.mjs [port]
import { spawn } from 'node:child_process'; import { homedir } from 'node:os'; import { rmSync } from 'node:fs'; import { setTimeout as sleep } from 'node:timers/promises';
import { launchGate } from './webgate.mjs';
const PORT = process.argv[2] || '6190', base = `http://localhost:${PORT}`, prof = `build/chrome-gate-${PORT}-lab`; rmSync(prof, { recursive: true, force: true });
const srv = spawn('python3', ['tools/serve.py', homedir() + '/Games/maxpayne-cc', PORT], { stdio: 'ignore' });
for (let k = 0; k < 60 && !await fetch(base).then(r => r.ok, () => 0); k++) await sleep(250);
const page = async (f, a) => { const b = await launchGate(base, { profileTag: '-lab' }), p = b.pages()[0]; await p.goto(base + '/robots.txt').catch(() => {}); const r = await p.evaluate(f, a).catch(e => 'ERR ' + e.message.slice(0, 200)); await b.close(); return r; };
const U = ['out/maxpayne.wasm', 'out/maxpayne.deferred.wasm'].map(u => '/' + u);
const WAYS = {
  'fetch both, bytes only': async U => { const t = performance.now(); await Promise.all(U.map(u => fetch(u).then(r => r.arrayBuffer()))); return performance.now() - t; },
  'compileStreaming both': async U => { const t = performance.now(); await Promise.all(U.map(u => WebAssembly.compileStreaming(fetch(u)))); return performance.now() - t; },
  'compileStreaming first half': async U => { const t = performance.now(); await WebAssembly.compileStreaming(fetch(U[0])); return performance.now() - t; },
  'compile from bytes, without the read': async U => { const b = await Promise.all(U.map(u => fetch(u).then(r => r.arrayBuffer()))), t = performance.now(); await Promise.all(b.map(x => WebAssembly.compile(x))); return performance.now() - t; },
  'OPFS read both in a worker': async () => new Promise(ok => { const w = new Worker(URL.createObjectURL(new Blob([`(async()=>{const d=await navigator.storage.getDirectory();const t=performance.now();await Promise.all(['e0','e1'].map(async n=>{const h=await(await d.getFileHandle(n)).createSyncAccessHandle();const b=new Uint8Array(h.getSize());h.read(b,{at:0});h.close();}));postMessage(performance.now()-t)})()`]))); w.onmessage = e => ok(e.data); }),
  'OPFS read + compile in a worker': async () => new Promise(ok => { const w = new Worker(URL.createObjectURL(new Blob([`(async()=>{const d=await navigator.storage.getDirectory();const t=performance.now();await Promise.all(['e0','e1'].map(async n=>{const h=await(await d.getFileHandle(n)).createSyncAccessHandle();const b=new Uint8Array(h.getSize());h.read(b,{at:0});h.close();return WebAssembly.compile(b)}));postMessage(performance.now()-t)})()`]))); w.onmessage = e => ok(e.data); }),
};
// A first visit fills the caches and OPFS.
console.log('setup', await page(async U => { const d = await navigator.storage.getDirectory(); for (const [k, u] of U.entries()) { const b = await (await fetch(u)).arrayBuffer(), w = await (await d.getFileHandle('e' + k, { create: true })).createWritable(); await w.write(b); await w.close(); await WebAssembly.compileStreaming(fetch(u)); } await new Promise(r => setTimeout(r, 3000)); return 'ok'; }, U));
for (const [n, f] of Object.entries(WAYS)) { const r = []; for (let k = 0; k < 3; k++) r.push(await page(f, U)); console.log(n.padEnd(40), r.map(x => typeof x === 'number' ? x.toFixed(0) : x).join('  ')); }
srv.kill(); rmSync(prof, { recursive: true, force: true }); process.exit(0);
