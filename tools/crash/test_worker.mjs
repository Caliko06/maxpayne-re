// Self-contained test of tools/crash/worker.js: a mock R2 bucket writes into a temp dir, then tools/analytics/pull.py
// --local-dir and --ndjson read that dir and must classify every crash and count every funnel ending.
// Usage: node tools/crash/test_worker.mjs   (no network, no Cloudflare)
// Speed: every subprocess runs side by side (gates from the first line, the analytics CLIs once the bucket is written);
// results are asserted in the same order and with the same messages as a serial run.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
// Never rejects: resolves {code, stdout, stderr}; code is the exit status, or the spawn error code (e.g. 'ENOENT').
const run = (bin, argv, opts = {}) => new Promise((resolve) => execFile(bin, argv, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts },
  (err, stdout, stderr) => resolve({ code: err ? err.code ?? err.signal : 0, stdout, stderr })));
const okRun = (label, r) => { assert.equal(r.code, 0, `${label}: exit ${r.code}\n${r.stderr}`); return r.stdout; };

// Mechanical owner-go gates on deploy.sh and upload_r2.py + pass validation must refuse with exit 2.
// They read nothing this test writes, so they start now and finish behind the worker checks.
const gates = [
  ['deploy no-go', path.join(ROOT, 'tools/crash/deploy.sh'), [], {}],
  ['deploy flag-only', path.join(ROOT, 'tools/crash/deploy.sh'), ['--owner-go'], {}],
  ['upload no-go', 'python3', [path.join(ROOT, 'tools/upload_r2.py'), 'maxpayne'], {}],
  ['upload env-only', 'python3', [path.join(ROOT, 'tools/upload_r2.py'), 'maxpayne'], { MP_OWNER_GO: '1' }],
  ['upload flag-only', 'python3', [path.join(ROOT, 'tools/upload_r2.py'), 'maxpayne', '--owner-go'], {}],
  ['upload bad-only', 'python3', [path.join(ROOT, 'tools/upload_r2.py'), 'maxpayne', '--only', 'page,engin', '--dry-run'], {}],
];
const gateRuns = gates.map(([, bin, argv, extraEnv]) => run(bin, argv, { env: { ...process.env, MP_OWNER_GO: '', ...extraEnv } }));
const { default: worker } = await import(pathToFileURL(path.join(HERE, 'worker.js')).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-crash-test-'));
const bucket = path.join(tmp, 'bucket');
const written = [];
const env = { CRASH: { async put(key, value) {
  const f = path.join(bucket, key);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, value);
  written.push(key);
} } };

let pass = 0;
const req = (body, { method = 'POST', country = 'MX', headers = {} } = {}) => {
  const r = new Request('https://maxpayne.cc/crash', { method, headers, body: method === 'POST' ? body : undefined });
  Object.defineProperty(r, 'cf', { value: { country } });
  return worker.fetch(r, env);
};
async function expect(name, body, status, opts) {
  const res = await req(typeof body === 'string' ? body : JSON.stringify(body), opts);
  assert.equal(res.status, status, `${name}: got ${res.status}, want ${status}`);
  pass++;
  console.log(`ok ${status} ${name}`);
}

// Refusals: nothing may reach the bucket.
await expect('GET', null, 405, { method: 'GET' });
await expect('bad JSON', '{"format":', 400);
await expect('unknown format', { format: 'other-1', ev: 'run' }, 400);
await expect('unknown ev', { format: 'mp-funnel-1', ev: 'boot', sid: 'x' }, 400);
await expect('funnel > 2048 bytes', { format: 'mp-funnel-1', ev: 'run', pad: 'x'.repeat(2100) }, 413);
await expect('crash > 32768 bytes', { format: 'mp-crash-1', stop: 'x'.repeat(33000) }, 413);
await expect('foreign Origin rejected', { format: 'mp-funnel-1', ev: 'open', sid: 'bad-origin' }, 403, { headers: { Origin: 'https://evil.example' } });
assert.equal(written.length, 0, 'a refused beacon was written');

// Funnel: desktop full reaches play (with site Origin), phone compact recovers after soft hidden left to reach play,
// phone ultralite stops, legacy rn-funnel-1 pagehide leaves, and total memory refusal keeps failed memtry distinct.
const base = { v: 'b1', framed: false, os: 'macOS', br: 'chrome', gpu: 'webgpu', opfs: 'ok', mem_mb: 1920, guest_mb: 1280, memtry: '',
  coi: true, n: 1, had: false, mem: 8, nomusic: false, kb_of: 792, kb: 792, ts: '1999-01-01T00:00:00Z', evil: 'dropped' };
const funnel = [
  { ...base, ev: 'open', sid: 's1', t: 1, profile: 'full', device: 'desktop', compact: false, nomovies: false, _opts: { headers: { Origin: 'https://maxpayne.cc' } } },
  { ...base, ev: 'run', sid: 's1', t: 2, tr: 9000, profile: 'full', device: 'desktop', compact: false, nomovies: false, load_ms: 9000, wasm_ms: 3000, img_ms: 2000, ff_ms: 100, fe_ms: 400, warm: false },
  { ...base, ev: 'open', sid: 's2', t: 1, profile: 'compact', device: 'phone', os: 'iOS', br: 'safari', coarse: true, compact: true, nomovies: true, mem: 4, mem_mb: 512, guest_mb: 352 },
  { ...base, ev: 'left', sid: 's2', t: 2, tr: 2500, profile: 'compact', device: 'phone', os: 'iOS', br: 'safari', coarse: true, compact: true, nomovies: true, mem: 4, mem_mb: 512, guest_mb: 352, reason: 'hidden' },
  { ...base, ev: 'run', sid: 's2', t: 3, tr: 15000, profile: 'compact', device: 'phone', os: 'iOS', br: 'safari', coarse: true, compact: true, nomovies: true, mem: 4, mem_mb: 512, guest_mb: 352, load_ms: 15000, wasm_ms: 6000, warm: true },
  { ...base, ev: 'open', sid: 's3', t: 1, profile: 'ultralite', device: 'phone', os: 'Android', gpu: 'webgl2', mem: 2, mem_mb: 384, guest_mb: 288, compact: true, nomovies: true, nomusic: true },
  { ...base, ev: 'stop', sid: 's3', t: 2, profile: 'ultralite', device: 'phone', os: 'Android', gpu: 'webgl2', mem: 2, mem_mb: 384, guest_mb: 288, compact: true, nomovies: true, nomusic: true, reason: 'no graphics adapter' },
  { ...base, format: 'rn-funnel-1', ev: 'open', sid: 's4', t: 1, profile: 'full', device: 'desktop' },
  { ...base, format: 'rn-funnel-1', ev: 'left', sid: 's4', t: 2, tr: 4000, profile: 'full', device: 'desktop', reason: 'pagehide' },
  { ...base, ev: 'open', sid: 's5', t: 1, profile: '', device: 'phone', mem_mb: 0, guest_mb: 0 },
  { ...base, ev: 'stop', sid: 's5', t: 2, profile: '', device: 'phone', mem_mb: 0, guest_mb: 0, reason: 'no memory size fits' },
  // s6: an app's built-in browser is refused and taps Open in Chrome; s7 is its arrival in Chrome.
  { ...base, ev: 'open', sid: 's6', t: 1, profile: '', device: 'phone', os: 'Android', br: 'webview', mem_mb: 0, guest_mb: 0 },
  { ...base, ev: 'stop', sid: 's6', t: 2, profile: '', device: 'phone', os: 'Android', br: 'webview', mem_mb: 0, guest_mb: 0, reason: 'not cross-origin isolated (framed=false)' },
  { ...base, ev: 'tap', sid: 's6', t: 3, profile: '', device: 'phone', os: 'Android', br: 'webview', mem_mb: 0, guest_mb: 0, reason: 'intent' },
  { ...base, ev: 'open', sid: 's7', t: 4, profile: 'medium', device: 'phone', os: 'Android', from: 'intent' },
  { ...base, ev: 'run', sid: 's7', t: 5, profile: 'medium', device: 'phone', os: 'Android', from: 'intent', load_ms: 8000 },
  { ...base, ev: 'perf', sid: 's1', t: 9, profile: 'full', device: 'desktop', gpu: 'webgpu', frames: 3600, target: 60, ft50: 16.7, ft95: 18.2, ft99: 25.1, cpu50: 2.4, cpu95: 4.1, cpu99: 7.9, hitch: 1, draws: 150, cores: 8 },
];
for (const { _opts, ...f } of funnel) await expect(`funnel ${f.format || 'mp-funnel-1'} ${f.ev} ${f.sid}`, { format: 'mp-funnel-1', ...f }, 204, _opts);

// Crash: one report per class of tools/analytics/pull.py klass(), plus old/new STOP with last_file="save\slot1.mps" + OOM.
const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const crashes = [
  ['B', { stop: 'sin aislamiento: crossOriginIsolated is false', os: 'Android', br: 'webview', coi: false, mem: 2, nomusic: true }],
  ['C', { stop: 'RangeError: WebAssembly.Memory(): could not allocate memory' }],
  ['C_ctx_old', { stop: 'STOP in thread 1a4 at 0041a2b3: context {"guest_mb":288,"heap_used_mb":240.00,"heap_peak_mb":245.00,"last_file":"save\\\\slot1.mps"} out of memory' }],
  ['C_ctx_new', { stop: 'STOP out of memory (at 0041beef tid 2b0) context {"guest_mb":288,"heap_used_mb":242.50,"heap_peak_mb":246.00,"last_file":"save\\\\slot1.mps"}' }],
  ['S', { stop: 'QuotaExceededError: opfs write failed', filename: 'https://maxpayne.cc/opfs.js' }],
  ['D', { stop: 'no graphics adapter (WebGPU and WebGL 2 missing)' }],
  ['F', { stop: 'TypeError: Failed to fetch (wasm load)' }],
  ['E', { stop: 'TypeError: x is undefined', filename: 'chrome-extension://abc/inpage.js' }],
  ['I', { stop: 'Script error.', opaque: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' }],
  ['H', { stop: 'STOP: ExitProcess(3) from the guest' }],
  ['A', { stop: 'AudioWorklet addModule failed', filename: 'https://maxpayne.cc/audio.js' }],
];
for (const [cls, c] of crashes) {
  await expect(`crash ${cls}`, { format: 'mp-crash-1', v: 'b1', sid: `c${cls}`, phase: 'boot', ua, os: 'macOS', br: 'chrome', coi: true, mem: 8, nomusic: false, head: ['boot', 'WebGPU ok'], tail: ['end'], ts: 'client', ...c }, 204);
}
await expect('crash rn-crash-1', { format: 'rn-crash-1', v: 'b1', sid: 'cR', stop: 'RuntimeError: unreachable', ua }, 204);

// Stored rows: server ts and country injected, client ts and unknown keys dropped, client metadata preserved.
const rows = written.map((k) => [k, JSON.parse(fs.readFileSync(path.join(bucket, k), 'utf8'))]);
assert.equal(rows.length, funnel.length + crashes.length + 1);
for (const [k, r] of rows) {
  assert.match(k, /^(funnel\/)?\d{4}-\d\d-\d\d\/\d{6}-[0-9a-f]{8}\.json$/, `key ${k}`);
  assert.ok(Math.abs(Date.parse(r.ts) - Date.now()) < 60000 && r.ts.endsWith('Z'), `server ts on ${k}: ${r.ts}`);
  assert.equal(r.country, 'MX', `country on ${k}`);
  assert.equal(r.evil, undefined, `unknown key kept on ${k}`);
}
const s2 = rows.find(([k, r]) => k.startsWith('funnel/') && r.sid === 's2' && r.ev === 'run')[1];
assert.deepEqual([s2.profile, s2.device, s2.compact, s2.nomovies, s2.nomusic, s2.coarse, s2.load_ms, s2.wasm_ms, s2.mem, s2.mem_mb, s2.guest_mb, s2.os, s2.br, s2.coi],
  ['compact', 'phone', true, true, false, true, 15000, 6000, 4, 512, 352, 'iOS', 'safari', true]);
const s3 = rows.find(([k, r]) => k.startsWith('funnel/') && r.sid === 's3' && r.ev === 'stop')[1];
assert.deepEqual([s3.profile, s3.nomusic, s3.mem, s3.mem_mb, s3.guest_mb], ['ultralite', true, 2, 384, 288]);
const cB = rows.find(([k, r]) => !k.startsWith('funnel/') && r.sid === 'cB')[1];
assert.deepEqual([cB.os, cB.br, cB.coi, cB.mem, cB.nomusic], ['Android', 'webview', false, 2, true]);
pass++;
console.log(`ok stored ${rows.length} rows: server ts + country, typed fields, unknown keys dropped`);

// End to end: pull.py reads the bucket tree and ndjson, overriding s2's soft hidden left with run.
const nd = path.join(tmp, 'capture.ndjson');
fs.writeFileSync(nd, rows.map(([, r]) => JSON.stringify(r)).join('\n') + '\n');
const srcs = [['--local-dir', bucket], ['--ndjson', nd]];
const pullRuns = srcs.map((src) => run('python3', [path.join(ROOT, 'tools/analytics/pull.py'), ...src, '--out', path.join(tmp, 'out' + src[0])]));
const phRun = run('python3', [path.join(ROOT, 'tools/analytics/phases.py'), '--local-dir', bucket, '--min', '1']);
const cmpDir = path.join(tmp, 'out-cmp');
const cmpRun = run('python3', [path.join(ROOT, 'tools/analytics/compare.py'), '--local-dir', bucket, '--out', cmpDir]);
// Offline unit check for pull.py cred() auto-loading credentials.env.
const fakeHome = path.join(tmp, 'home');
fs.mkdirSync(path.join(fakeHome, '.config/cloudflare'), { recursive: true });
fs.writeFileSync(path.join(fakeHome, '.config/cloudflare/credentials.env'), 'CLOUDFLARE_API_TOKEN="tok_test"\nCLOUDFLARE_ACCOUNT_ID=acct_test\n');
const cleanEnv = { ...process.env, HOME: fakeHome };
delete cleanEnv.CLOUDFLARE_API_TOKEN;
delete cleanEnv.CLOUDFLARE_ACCOUNT_ID;
const credRun = run('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'tools/analytics'))}); import pull, json; print(json.dumps(pull.cred()))`], { env: cleanEnv });

for (const [i, src] of srcs.entries()) {
  const out = okRun(`pull.py ${src[0]}`, await pullRuns[i]);
  console.log(`--- pull.py ${src[0]}\n${out.trim()}`);
  assert.match(out, /endings 6 run 3 stop 3/);   // run/stop endings; the soft hidden left was overridden by s2 run
  assert.match(out, /opens 7: run 3 \(42\.9%\) stop 3 left 1 silent 0/);
  assert.match(out, /perf desktop\/webgpu: 1 visits, frame p95 18\.2 ms, game CPU p50 2\.4 p95 4\.1 ms, hitches\/min 1, smooth 100\.0%/);
  assert.match(out, /in-app stop: refused 1 \(Android 1\) \| Open in Chrome: tapped 1 arrived 1 played 1 \| Copy link: tapped 0 arrived 0 played 0/);
  assert.match(out, /by profile .*full: 1\/1 \(100\.0%\)/);
  assert.match(out, /by profile .*compact: 1\/1 \(100\.0%\)/);
  assert.match(out, /by profile .*ultralite: 0\/1 \(0\.0%\)/);
  assert.match(out, /crash: 12 reports/);
  for (const cls of ['B', 'D', 'F', 'E', 'I', 'A', 'S']) assert.match(out, new RegExp(`\\s1  ${cls} `), `class ${cls} in pull.py output`);
  assert.match(out, /\s3  C WASM out of memory/);
  assert.match(out, /\s2  H guest halt/);   // STOP + the rn-crash-1 RuntimeError
  const data = fs.readFileSync(path.join(tmp, 'out' + src[0], 'data.js'), 'utf8');
  assert.ok(data.startsWith('window.MP_DATA = ') && fs.existsSync(path.join(tmp, 'out' + src[0], 'index.html')));
  const parsed = JSON.parse(data.slice('window.MP_DATA = '.length, -2));
  const mt = Object.fromEntries(parsed.tel.memtry.map((x) => [x.k, x]));
  assert.equal(mt['first fit']?.run, 3, 'first fit must only include real successful fits');
  assert.equal(mt['failed/unknown']?.stop, 2, 's5 and s6 without a memory size must group as failed/unknown');
  const stopOom = parsed.crash.top.find(([[_cls, msg]]) => msg === 'STOP out of memory');
  assert.equal(stopOom?.[0]?.[0], 'C WASM out of memory', 'context last_file="save" must not misclassify OOM as class S');
  assert.equal(stopOom?.[1], 2, 'old and new STOP OOM formats must group together');
  pass++;
}

// phases.py and compare.py offline verification.
const phOut = okRun('phases.py', await phRun);
assert.match(phOut, /compact\s+warm\s+1/);
assert.match(phOut, /left: 1;/);   // s2 soft hidden does not count as leaver
pass++;
console.log('ok phases.py excluded soft-hidden session from left');

okRun('compare.py', await cmpRun);
assert.ok(fs.existsSync(path.join(cmpDir, 'compare_data.js')) && fs.existsSync(path.join(cmpDir, 'compare.html')));
pass++;
console.log('ok compare.py generated offline bundle');

const credOut = okRun('pull.cred()', await credRun);
assert.deepEqual(JSON.parse(credOut), { token: 'tok_test', acct: 'acct_test' });
pass++;
console.log('ok pull.cred() autoloads credentials.env');

// Owner-go gates (started at the top).
for (const [i, [label]] of gates.entries()) {
  const { code } = await gateRuns[i];
  assert.equal(code, 2, `${label}: expected exit 2, got ${code}`);
  pass++;
}
console.log(`ok owner-go + pass validation gates (${gates.length}/${gates.length} refused with exit 2)`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`PASS ${pass} checks`);
