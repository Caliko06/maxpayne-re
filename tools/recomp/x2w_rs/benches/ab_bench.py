# A/B timing of x2w_rs builds on the Mafia II hotspots (FMOD SSE mixer 0x7899fd, x87 culler 0x16d3c60, FMOD getAudibility 0x771579).
# usage: PYTHONPATH=tools/recomp/x2w_rs/benches X2W_BENCH_TMP=<dir> RN_EXE=<mafia2.exe> python ab_bench.py label=x2w_rs_binary ...
# Each build emits with --superopt --fast-nan (override per label: FLAGS_<label>="..."); outputs are asserted against Unicorn;
# rounds alternate order (ROUNDS, ITERS). Report medians: a loaded machine moves single runs by 2x.
import sys, os, statistics, subprocess
from superopt_bench import *
TMP_DIR.mkdir(parents=True, exist_ok=True)
img = TMP_DIR/'img'; oracle = run_unicorn_oracle(map_pe(EXE_PATH, img), make_test_buffers())
runner = TMP_DIR/'runner.mjs'; runner.write_text(RUNNER_JS)
variants = []
for a in sys.argv[1:]:
    label, binary = a.split('=', 1)
    extra = os.environ.get('FLAGS_' + label, '--superopt --fast-nan').split()
    wp = TMP_DIR/(label + '.wasm')
    subprocess.run([binary, 'emit', '--exe', str(EXE_PATH), '--tsv', str(TSV_PATH), '--funcs', ','.join(hex(v) for v in HOT_FUNCS),
                    '--out', str(wp), '--jobs', '4', '--base', '0', '--guest-end', '60000000', *extra], check=True, stdout=subprocess.DEVNULL)
    variants.append((label, wp))
res = {l: [] for l, _ in variants}
for r in range(int(os.environ.get('ROUNDS', 9))):
    for l, wp in (variants if r % 2 == 0 else variants[::-1]):
        out = run_engine('v8', runner, wp, img, '0x0', int(os.environ.get('ITERS', 30000)))
        for k in ['sse_hash', 'cull_in_al', 'cull_out_al', 'aud_u32']:
            assert out[k] == oracle[k], (l, out, oracle)
        res[l].append(out)
for l, wp in variants:
    v = res[l]
    print(f"{l:10s} size={wp.stat().st_size:6d} sse med={statistics.median(x['ns_fmod_sse'] for x in v):7.1f} min={min(x['ns_fmod_sse'] for x in v):7.1f} | x87 med={statistics.median(x['ns_eng_x87'] for x in v):7.1f} | aud med={statistics.median(x['ns_fmod_aud'] for x in v):6.1f}")
