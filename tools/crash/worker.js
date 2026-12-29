// maxpayne.cc/crash: crash beacon (mp-crash-1) and anonymous funnel beacon (mp-funnel-1) -> private R2 bucket maxpayne-crash.
// rn-crash-1 / rn-funnel-1 are accepted too (same shape as the RE-NFSU client the page code was ported from).
// Anonymous: no IP and no headers are kept; only the country Cloudflare gives. The server sets `ts` (UTC ISO), the client's
// clock never names the stored row. Deploy: tools/crash/deploy.sh (OWNER go only). Test: node tools/crash/test_worker.mjs.
const CRASH_MAX = 32768;
// 2048, not 1024: JSON.stringify writes a control char of `reason` as 6 bytes (\u00xx), so a 120-char reason plus the fixed
// fields can pass 1024 and a 413 would turn a real stop into a silent session (seen on nfsu.cc).
const FUNNEL_MAX = 2048;
const EVS = ['open', 'run', 'stop', 'left', 'tap', 'perf', 'perf2'];
const FUNNEL = ['mp-funnel-1', 'rn-funnel-1'];
const CRASH = ['mp-crash-1', 'rn-crash-1'];

const str = (x, n) => String(x ?? '').slice(0, n);
const num = (x) => Number(x) || 0;
const bool = (x) => !!x;
const lines = (x) => (Array.isArray(x) ? x.slice(0, 64).map((s) => str(s, 400)) : []);
const nnum = (x) => (x === undefined || x === null ? null : Number(x) || 0);   // null stays null (deviceMemory undefined, no audio ring)
const nbool = (x) => (x === undefined || x === null ? null : !!x);
const any = (x) => (x === undefined ? null : x);   // small objects (mem, perf): the 32 KB body cap already bounds them

// Funnel row: every field typed and capped, nothing else kept.
const FUNNEL_FIELDS = {
  v: (x) => str(x, 20), sid: (x) => str(x, 40), t: num, tr: num, framed: bool,
  profile: (x) => str(x, 16), compact: bool, nomovies: bool, nomusic: bool, device: (x) => str(x, 16), coarse: bool,
  os: (x) => str(x, 16), br: (x) => str(x, 16), gpu: (x) => str(x, 16), opfs: (x) => str(x, 16),
  mem: num, mem_mb: num, guest_mb: num, memtry: (x) => str(x, 40),
  load_ms: num, wasm_ms: num, img_ms: num, ff_ms: num, fe_ms: num, kb_of: num, kb: num,
  warm: bool, up: bool, n: num, had: bool, coi: bool, reason: (x) => str(x, 120),
  from: (x) => str(x, 8),
  // 'perf' (web/index.html perfSample): one per visit after 60 s of play. ms at 0.1, counts per minute.
  frames: num, target: num, ft50: num, ft95: num, ft99: num, cpu50: num, cpu95: num, cpu99: num, hitch: num, draws: num, cores: num,
  // 'perf2' = the same fields for a second 60 s window after 10 min of visible play. Extras on perf and perf2:
  ft_std: num, audio_silence: nnum, audio_resyncs: nnum, persisted: nbool, est_usage_mb: nnum, est_quota_mb: nnum,
  // Engine facts (open, run, and the crash row) and GPU loss facts (stop, crash row, perf).
  cross_iso: nbool, jspi: nbool, engine: (x) => str(x, 8), dev_mem: nnum, hw_conc: num,
  lost_reason: (x) => str(x, 120), rebuilds: nnum, keep_over: nbool, keep_mb: nnum, gpu_path: (x) => str(x, 16),
};

// Crash row: the fields a crash report carries; unknown keys are dropped.
const CRASH_FIELDS = {
  v: (x) => str(x, 20), sid: (x) => str(x, 40), t: num, tr: num, framed: bool, opaque: bool,
  stop: (x) => str(x, 2000), at: (x) => str(x, 200), phase: (x) => str(x, 32),
  profile: (x) => str(x, 16), compact: bool, nomovies: bool, nomusic: bool, device: (x) => str(x, 16),
  coarse: bool, os: (x) => str(x, 16), br: (x) => str(x, 16), gpu: (x) => str(x, 16), opfs: (x) => str(x, 16),
  mem_mb: num, guest_mb: num, memtry: (x) => str(x, 40),
  wasm_ms: num, img_ms: num, ff_ms: num, fe_ms: num, kb_of: num, kb: num,
  warm: bool, up: bool, n: num, had: bool, coi: bool, from: (x) => str(x, 8),
  filename: (x) => str(x, 300), lineno: num, ua: (x) => str(x, 300), screen: (x) => str(x, 40),
  mem: any, perf: any, cores: num, head: lines, tail: lines,
  cross_iso: nbool, jspi: nbool, engine: (x) => str(x, 8), dev_mem: nnum, hw_conc: num,
  lost_reason: (x) => str(x, 120), rebuilds: nnum, keep_over: nbool, keep_mb: nnum, gpu_path: (x) => str(x, 16),
};

function pick(j, fields) {
  const out = {};
  for (const [k, f] of Object.entries(fields)) out[k] = f(j[k]);
  return out;
}

export default {
  async fetch(req, env) {
    if (req.method !== 'POST') return new Response(null, { status: 405 });
    const origin = req.headers.get('origin');
    if (origin && origin !== 'https://maxpayne.cc' && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      return new Response(null, { status: 403 });
    }
    const body = await req.text();
    const bytes = new TextEncoder().encode(body).length;
    if (bytes > CRASH_MAX) return new Response(null, { status: 413 });
    let j;
    try { j = JSON.parse(body); } catch { return new Response(null, { status: 400 }); }
    if (!j || typeof j !== 'object') return new Response(null, { status: 400 });
    const funnel = FUNNEL.includes(j.format);
    if (!funnel && !CRASH.includes(j.format)) return new Response(null, { status: 400 });
    if (funnel && bytes > FUNNEL_MAX) return new Response(null, { status: 413 });
    // The only ev values the client sends (open, run, stop, left, tap, perf, perf2). Anything else would be counted as a failure: refuse it.
    if (funnel && !EVS.includes(j.ev)) return new Response(null, { status: 400 });

    const d = new Date().toISOString();
    const key = `${d.slice(0, 10)}/${d.slice(11, 19).replace(/:/g, '')}-${crypto.randomUUID().slice(0, 8)}.json`;
    const out = { format: j.format, ...pick(j, funnel ? FUNNEL_FIELDS : CRASH_FIELDS), ts: d, country: req.cf?.country || '' };
    if (funnel) out.ev = j.ev;
    await env.CRASH.put(funnel ? `funnel/${key}` : key, JSON.stringify(out) + '\n');
    return new Response(null, { status: 204 });
  },
};
