#!/usr/bin/env python3
"""Lift every function of every guest image (census/images.json) to C in build/gen, then compile.

build/gen/<image>_NNN.c  lifted functions, in chunks
build/gen/funcs.h        prototypes
build/gen/table.c        sorted guest address -> function table for rn_call (all images in one table)
build/gen/image_tables.c loader tables (tools/recomp/images.py)
census/lift_report.json  counts per image: functions, traps by reason
Usage: [RN_JOBS=n] [RN_RELIFT=1] [RN_BR=11] .venv/bin/python tools/recomp/build.py [native|web|lift]   (default: native, 4 jobs; web needs emsdk). Run images.py and frontend.py first.
Web: host -O3, cold DLLs -Oz, hot guest images -O2 (RN_WEBHOT=-O3 to compare). RN_PROF=1 keeps function names for CPU profiles.
"""
import collections, glob, hashlib, inspect, json, multiprocessing as mp, os, re, shutil, subprocess, sys
sys.path.insert(0, os.path.dirname(__file__))
from lift import Lifter, Unsupported
import patches

CHUNK_INSNS = 60000         # lifted instructions per C file (compile parallelism)
GEN = "build/gen"
JOBS = int(os.environ.get("RN_JOBS", 4))   # 10 lift workers panicked a 16 GB Mac; 4 peaked at 964 MB of python RSS in all (2026-11-05, 60 s lift)
# Lift stamp: a build whose lift inputs are unchanged since the last lift reuses build/gen (RN_RELIFT=1 or `build.py lift` forces it).
STAMP = f"{GEN}/lift.stamp"
STAMP_IN = ["tools/recomp/lift.py", "tools/recomp/patches.py", "tools/recomp/frontend.py", "tools/recomp/images.py", "census/images.json"]
STAMP_ENV = ("RN_LIFT_PROBES", "RN_LIFT_TRACE")     # both change the lifted C
MAN = json.load(open("census/images.json"))
L = FUNCS = None


def functions(name):
    return {int(l.split()[0], 16): l.split()[1] for l in open(f"census/fn/{name}_functions.tsv")}


def init(name):
    global L, FUNCS
    FUNCS = functions(name)
    L = Lifter(MAN["images"][name]["image"], FUNCS)
    # RN_LIFT_TRACE=<image,...>: rn_trace_step before every instruction of these images (host/difftrace.c).
    L.trace = name in os.environ.get("RN_LIFT_TRACE", "").split(",")


def work(e):
    try:
        src = L.lift(e, set(FUNCS))
        cover = [(a, i.size) for a, i in L.body(e)[0].items()] if FUNCS[e] != "data" else []
        return e, src, L.info, cover, None
    except Unsupported as x:
        return e, None, None, [], str(x)


def write_if_changed(path, text):
    if os.path.exists(path) and open(path).read() == text:
        return
    open(path, "w").write(text)


def lift_image(name):
    funcs = functions(name)
    with mp.Pool(JOBS, initializer=init, initargs=(name,)) as pool:
        res = pool.map(work, sorted(funcs), chunksize=64)
    # A data pointer that lands inside an instruction of real code is not a code start.
    inside = set()
    for e, src, info, cover, err in res:
        for a, n in cover:
            inside.update(range(a + 1, a + n))
    traps, failed, dropped, out = collections.Counter(), {}, 0, []
    for e, src, info, cover, err in res:
        if err:
            failed[hex(e)] = err
            continue
        if funcs[e] == "data" and e in inside:
            dropped += 1
            continue
        out.append((e, src))
        for t in info["traps"]:
            traps[t.split(" 0x")[0]] += 1
    return out, dict(functions=len(out), data_seeds_inside_instructions=dropped, failed=failed,
                     trap_sites_by_reason=dict(traps.most_common()))


def lift_stamp():
    h = hashlib.sha256(repr((CHUNK_INSNS, [os.environ.get(k, "") for k in STAMP_ENV])).encode())
    for fn in (functions, init, lift_image, lift_all):      # the emitter (funcs.h, table.c, the split): changing it must reach build/gen; the rest of build.py need not
        h.update(inspect.getsource(fn).encode())
    for f in STAMP_IN + sorted(glob.glob("census/fn/*")) + sorted(glob.glob("build/img/*")):
        h.update(f.encode())
        h.update(open(f, "rb").read())
    return h.hexdigest()


def gen_sources():
    return sorted(f"{GEN}/{f}" for f in os.listdir(GEN) if re.search(r"_\d{3}\.c$", f))


def lift_all(force=False):
    os.makedirs(GEN, exist_ok=True)
    stamp = lift_stamp()
    if not force and os.environ.get("RN_RELIFT") in (None, "", "0") and os.path.exists(STAMP) and open(STAMP).read() == stamp \
            and os.path.exists(f"{GEN}/table.c") and gen_sources():
        print(f"lift inputs unchanged ({STAMP}): reusing {GEN}")
        return gen_sources()
    if os.path.exists(STAMP):
        os.remove(STAMP)
    allout, rep, files = [], {"patches": [f"{p['addr']:#x}" for p in patches.active()]}, []
    for name in MAN["images"]:
        out, r = lift_image(name)
        rep[name] = r
        allout += out
        stem = name.replace(".", "_")
        k, part, n = 0, [], 0
        for e, src in out:
            part.append(src)
            n += src.count(";")
            if n >= CHUNK_INSNS:
                files.append((f"{GEN}/{stem}_{k:03d}.c", part)); k, part, n = k + 1, [], 0
        if part:
            files.append((f"{GEN}/{stem}_{k:03d}.c", part))
        print(f"{name}: lifted {r['functions']}, dropped {r['data_seeds_inside_instructions']} false data seeds, "
              f"failed {len(r['failed'])}, trap sites {sum(r['trap_sites_by_reason'].values())}")
    allout.sort()
    write_if_changed(f"{GEN}/funcs.h", '#pragma once\n#define RN_LIFTED\n#include "rt.h"\n' + "".join(f"void f_{e:x}(Ctx *c);\n" for e, _ in allout))
    for path, part in files:
        write_if_changed(path, '#include "funcs.h"\n' + "\n".join(part))
    keep = {p for p, _ in files}
    for f in os.listdir(GEN):           # chunks of an older split
        if re.search(r"_\d{3}\.c$", f) and f"{GEN}/{f}" not in keep and f not in ("table.c", "image_tables.c"):
            os.remove(f"{GEN}/{f}")
    write_if_changed(f"{GEN}/table.c", '#include "funcs.h"\n'
                     f"const uint32_t rn_fn_count = {len(allout)};\n"
                     "const uint32_t rn_fn_addr[] = {" + ",".join(f"0x{e:x}" for e, _ in allout) + "};\n"
                     "void (*const rn_fn_ptr[])(Ctx *) = {" + ",".join(f"f_{e:x}" for e, _ in allout) + "};\n"
                     + patches.c_table())
    json.dump(rep, open("census/lift_report.json", "w"), indent=1)
    open(STAMP, "w").write(stamp)
    print(f"total lifted functions: {len(allout)} in {len(files)} files")
    return [p for p, _ in files]


# M0 host: loader, dispatch, kernel32/user32/threads, CPU identity, files, input. The D3D8, DirectSound and
# DirectInput layers come when a run reaches them.
HOST = ["host/window.c", "host/main.c", "host/dispatch.c", "host/win32.c", "host/user32.c", "host/threads.c", "host/cpu.c",
        "host/files.c", "host/input.c", "host/gpu.c", "host/images.c", "host/sm1.c", "host/dinput8.c", "host/dsound.c", "host/gdi32.c", "host/d3d8.c", "host/widescreen.c", "host/band.c", "host/ffp.c", "host/fast.c", "host/jcoef.c", "host/jtex.c", "host/gamestate.c", "host/coop.c", "host/coop_presence.c", "host/coop_revive.c", "host/coop_dmg.c", "host/jump.c", "host/moment.c", "host/cheats.c", "host/menulang.c"]

SILENT_MUSIC = f"{GEN}/silent_music.inc"
MENU_PATCH = f"{GEN}/menu_patch.inc"


def make_menu_patch():
    """Generate build/gen/menu_patch.inc from tools/ras.py (single source of truth for virtual data/menu/menu.txt + chapters)."""
    from tools.ras import menu_patch_inc
    write_if_changed(MENU_PATCH, menu_patch_inc())


def make_silent_music():
    """Make a local RAS for RN_NOMUSIC. The guest needs the catalog and resolves song names during script parsing."""
    import io
    import wave
    from tools.ras import write

    # Retail Music.txt keys, loaded by X_SharedDB (0x528dc0) and resolved by its music lookup (0x592a70).
    names = """max_payne max_payne_short just_forget whack_him mr_big men_in_blue fallen_angels byzantine
    ms_valkyr killer_suits graphic_novel cold_day_in_hell the_godfather closer_to_heaven nightmare
    city_ambience docks docks_loading_area drug_infused_nightmare eerie_junkie_atmosphere elevated_city_ambience
    garage inner_sanctum drug_trip old_building rumble_flames_explosions skyscraper_indoors_stormy
    skyscraper_rooftop_stormy steelmill_ambience subway_station underground_bunker valkyr_junkies
    fadeout1s fadeout2s fadeout4s none empty normal aesir tenement action menu graphicnovel""".split()
    names.extend(f"track_{i:02}" for i in range(1, 21))
    catalog = "".join(f'[{name}]\r\nFilename = "wavs\\silence.wav";\r\nFadeInTime = 0.0;\r\nLooping = true;\r\n'
                      for name in names).encode("ascii")
    silence = io.BytesIO()
    with wave.open(silence, "wb") as wav:
        wav.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
        wav.writeframes(bytes(22050 * 2))
    archive = write([(0, "music.txt", catalog), (1, "silence.wav", silence.getvalue())],
                    [b"\\data\\database\\Music\\", b"\\data\\database\\Music\\wavs\\"])
    prefix = archive.rstrip(b"\0")  # the C array fills the PCM payload with zeroes
    rows = ("    " + ", ".join(f"0x{b:02x}" for b in prefix[i:i+16]) for i in range(0, len(prefix), 16))
    write_if_changed(SILENT_MUSIC, f"static const uint8_t silent_music[{len(archive)}] = {{\n" + ",\n".join(rows) + "\n};\n")


# host/fast.c stands in for the hot guest loops: native builds optimize it separately. Keep x87-order
# float results, so no fused multiply-add on arm64.
FAST = "host/fast.c"
WEB_OPT = "-O2"
# Keep library scaffolding small; RN_WEBHOT=-O3 allows a measured hot-image comparison.
WEB_COLD = ("mfc42_dll_", "msvcp60_dll_", "msvcirt_dll_")
# out/a_prof/worker-*.cpuprofile: these four images dominate guest CPU samples.
WEB_HOT = ("maxpayne_exe_", "e2mfc_dll_", "msvcrt_dll_", "e2_d3d8_driver_mfc_dll_")
WEB_HOT_OPT = os.environ.get("RN_WEBHOT", WEB_OPT)
# Final link only (binaryen over the whole module): -Oz measured 145 -> 110 MB raw, 14.7 -> 14.0 MB br (out/research_wasm_1109.md,
# as Godot #97407). RN_WEBLINK=-O2 gives back the fast dev link.
WEB_LINK_OPT = os.environ.get("RN_WEBLINK", "-Oz")


def compile_fast(cc, out, *extra):
    subprocess.run([cc, "-O3", "-w", "-ffp-contract=off", "-fno-strict-aliasing", "-Ihost", f"-I{GEN}", *extra, "-c", FAST, "-o", out], check=True)
    return [h for h in HOST if h != FAST] + [out]


WGPU = "/opt/homebrew/opt/wgpu-native"


def compile_native(srcs):
    srcs = srcs + [f"{GEN}/table.c", f"{GEN}/image_tables.c"]
    os.makedirs("build/obj", exist_ok=True)
    flags = ["-O1", "-w", "-Ihost", f"-I{GEN}", "-I/opt/homebrew/include", "-fno-strict-aliasing"]
    hdr = max(os.path.getmtime(p) for p in ("host/rt.h", "host/host.h", "host/images.h", f"{GEN}/funcs.h") if os.path.exists(p))
    jobs = []
    for s in srcs:
        o = "build/obj/" + os.path.basename(s)[:-2] + ".o"
        src_mtime = os.path.getmtime(s)
        if s in ("host/files.c", "host/cheats.c"):         # both include the generated menu patch
            src_mtime = max(src_mtime, os.path.getmtime(MENU_PATCH))
        if not os.path.exists(o) or os.path.getmtime(o) < max(src_mtime, hdr):
            jobs.append(["clang", *(["-O3", *flags[1:]] if s in ("host/gpu.c", "host/sm1.c") else flags), "-c", s, "-o", o])
    run_jobs(jobs)
    objs = ["build/obj/" + os.path.basename(s)[:-2] + ".o" for s in srcs]
    # RN_GPU=wgpu backend (host/gpu_wgpu.c): built when wgpu-native is installed (brew install wgpu-native).
    wgpu, wgpu_flags = [], []
    if os.path.exists(f"{WGPU}/include/webgpu.h"):
        subprocess.run(["clang", "-O2", "-w", "-DRN_WGPU=1", "-Ihost", f"-I{WGPU}/include", "-c", "host/gpu_wgpu.c", "-o", "build/obj/gpu_wgpu.o"], check=True)
        wgpu = ["build/obj/gpu_wgpu.o", f"-L{WGPU}/lib", "-lwgpu_native", f"-Wl,-rpath,{WGPU}/lib"]
        wgpu_flags = ["-DRN_WGPU=1"]
    subprocess.run(["clang", "-O1", "-g", "-Wall", "-Wno-unused-function", *wgpu_flags, "-Ihost", f"-I{GEN}", "-I/opt/homebrew/include", *compile_fast("clang", "build/obj/host_fast.o", "-g"), *objs,
                    "-lm", "-lpthread", "-L/opt/homebrew/lib", "-lSDL3", *wgpu, "-o", "build/maxpayne"], check=True)
    print("built build/maxpayne")


def precompress(path):
    """<path>.br next to the wasm (tools/serve.py sends it to browsers that accept br): 146 MB -> 15 MB at quality 11
    (q9 18 MB in 8 s, q10 15.7 MB in 90 s, q11 14.9 MB in 200 s). RN_BR=<q> picks the quality; dev builds skip it
    (default 0, q11 is 196 s of every build): the build the OWNER plays and Safari/download numbers come from runs with RN_BR=11."""
    q = os.environ.get("RN_BR", "0") or "0"
    if int(q) <= 0:
        if os.path.exists(path + ".br"):
            os.remove(path + ".br")     # an older wasm's .br must not outlive it (tools/serve.py would send it)
        print("brotli skipped (dev build; RN_BR=11 for the build the OWNER plays)")
        return
    if shutil.which("brotli"):
        subprocess.run(["brotli", "-q", q, "-w", "24", "-f", "-k", path], check=True)       # writes path.br
    else:
        try:
            import brotli
        except ImportError:
            sys.exit(f"RN_BR={q} requires brotli (CLI or python module)")
        open(path + ".br", "wb").write(brotli.compress(open(path, "rb").read(), quality=int(q), lgwin=24))
    os.utime(path + ".br")      # brotli copies the input's mtime truncated to seconds: older than the wasm, serve.py skips it
    print(f"{path}.br: {os.path.getsize(path + '.br') >> 10} KB from {os.path.getsize(path) >> 10} KB")


def compile_web(srcs):
    """emcc build of the same sources for Chrome: web/out/maxpayne.js + .wasm (RE-NFSU compile_web)."""
    srcs = srcs + [f"{GEN}/table.c", f"{GEN}/image_tables.c"] + HOST
    os.makedirs("build/wobj", exist_ok=True)
    flags = ["-w", "-Ihost", f"-I{GEN}", "-fno-strict-aliasing", "-pthread"]
    legacy = "build/wobj/flags.txt"
    legacy_flags = open(legacy).read() if os.path.exists(legacy) else ""
    hdr = max(os.path.getmtime(p) for p in glob.glob("host/*.h") + [f"{GEN}/funcs.h"] if os.path.exists(p))
    jobs = []
    for s in srcs:
        o = "build/wobj/" + os.path.basename(s)[:-2] + ".o"
        name = os.path.basename(s)
        opt = "-O3" if s in HOST else "-Oz" if name.startswith(WEB_COLD) else WEB_HOT_OPT if name.startswith(WEB_HOT) else WEB_OPT
        cflags = [opt, *flags]
        if s == FAST:
            cflags += ["-ffp-contract=off", "-msimd128"]
        stamp = o + ".flags"
        saved_flags = open(stamp).read() if os.path.exists(stamp) else legacy_flags if s not in HOST else ""
        same = saved_flags == " ".join(cflags)
        src_mtime = os.path.getmtime(s)
        if s == "host/files.c":
            src_mtime = max(src_mtime, os.path.getmtime(SILENT_MUSIC), os.path.getmtime(MENU_PATCH))
        elif s == "host/cheats.c":
            src_mtime = max(src_mtime, os.path.getmtime(MENU_PATCH))
        if not same or not os.path.exists(o) or os.path.getmtime(o) < max(src_mtime, hdr):
            write_if_changed(stamp, "")
            jobs.append(["emcc", *cflags, "-c", s, "-o", o])
    run_jobs(jobs)
    # Write only after every compile succeeds: interrupted builds cannot bless stale objects.
    for j in jobs:
        open(j[-1] + ".flags", "w").write(" ".join(j[1:j.index("-c")]))
    objs = ["build/wobj/" + os.path.basename(s)[:-2] + ".o" for s in srcs]
    os.makedirs("web/out", exist_ok=True)
    # main() runs in a worker (PROXY_TO_PTHREAD) so guest threads and waits may block; game files are read with
    # synchronous XHR from that worker (host/files.c): OPFS blob: URLs (web/opfs.js) or tools/serve.py.
    subprocess.run(["emcc", WEB_LINK_OPT, "-pthread", "-Ihost", f"-I{GEN}", *objs, "-o", "web/out/maxpayne.js",
                    # Names cost download/JIT bytes; opt in for Chrome CPU profiles only.
                    *(["--profiling-funcs"] if os.environ.get("RN_PROF") not in (None, "", "0") else []),
                    "-sINITIAL_MEMORY=64MB", "-sALLOW_MEMORY_GROWTH=1", "-sMEMORY_GROWTH_LINEAR_STEP=16MB", "-sMAXIMUM_MEMORY=1920MB",
                    # The page supplies fixed-size shared memory. These limits allow the same module to load in every profile.
                    "-sINCOMING_MODULE_JS_API=ENVIRONMENT,arguments,canvas,dynamicLibraries,elementPointerLock,instantiateWasm,locateFile,monitorRunDependencies,noExitRuntime,noInitialRun,onAbort,onExit,onRuntimeInitialized,postRun,preInit,preRun,print,printErr,setStatus,statusMessage,stderr,stdin,stdout,thisProgram,wasm,websocket,wasmMemory",
                    "-sSTACK_SIZE=4MB", "-sDEFAULT_PTHREAD_STACK_SIZE=2MB",
                    "-sPROXY_TO_PTHREAD=1", "-sPTHREAD_POOL_SIZE=Module.rnPool||8",   # per edition: web/index.html rnPool
                    "-sEXIT_RUNTIME=1",
                    "-sMODULARIZE=1", "-sEXPORT_NAME=MaxPayne", "-sEXPORTED_RUNTIME_METHODS=FS,ENV,HEAPU8,HEAP32,HEAPU32,HEAPF64",
                    "-sEXPORTED_FUNCTIONS=_main,_free,_rn_gpu_mailbox,_rn_input_ring,_rn_audio_ring,_rn_telem_addr,_rn_gamestate_addr,_rn_jump_box,_rn_moment_box,_rn_mid_band,_rn_files_slot,_rn_sound_report,_rn_coop_box,_rn_coop_cam,_rn_coop_hud_data,_rn_menu_bridge,_rn_snap_buf,_rn_snap_stage,_rn_prefetch_buf,_rn_prefetch_go",
                    "-sFORCE_FILESYSTEM=1", "-sENVIRONMENT=web,worker"], check=True)
    print("built web/out/maxpayne.js + maxpayne.wasm")
    precompress("web/out/maxpayne.wasm")
    stamp_web()


def stamp_web():
    """web/out/maxpayne.inputs.json: sha256 of every input of this build and of what it wrote. check_contracts.py
    --strict-fresh compares it with the files on disk by content (rsync and git keep or reset mtimes)."""
    sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
    globs = ["host/*.c", "host/*.h", "tools/recomp/build.py", "tools/recomp/x2w_build.py", "tools/recomp/x2w_rs/src/*.rs", "tools/ras.py", *STAMP_IN, "census/fn/*_functions.tsv", "build/img/*"]   # build.py: emcc flags; ras.py: x_music.ras writer
    stamp = {"globs": globs, "inputs": {f: sha(f) for g in globs for f in sorted(glob.glob(g))},
             "outputs": {f: sha(f) for f in ("web/out/maxpayne.js", "web/out/maxpayne.wasm", "web/out/maxpayne.wasm.br",
                                                 "web/out/maxpayne.deferred.wasm", "web/out/maxpayne.deferred.wasm.br") if os.path.exists(f)}}
    open("web/out/maxpayne.inputs.json", "w").write(json.dumps(stamp, indent=0, sort_keys=True) + "\n")


def run_jobs(jobs):
    running, bad = [], 0
    for j in jobs:
        while len(running) >= JOBS:
            bad += running.pop(0).wait() != 0
        running.append(subprocess.Popen(j))
    bad += sum(p.wait() != 0 for p in running)
    if bad:
        sys.exit("compile failed")
    if jobs:
        print(f"compiled {len(jobs)} files")


if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else "native"
    sys.path.insert(0, os.path.abspath("."))
    if what == "web" and os.environ.get("RN_PACK") not in (None, "", "0"):
        import pack
        pack.build(sys.argv[1:])
    if what == "web" and os.environ.get("RN_X2W", "1") != "0":
        import x2w_build
        x2w_build.build_web_x2w(HOST, FAST, precompress, stamp_web)
    else:
        srcs = lift_all(force=what == "lift")
        make_silent_music()
        make_menu_patch()
        if what == "native":
            compile_native(srcs)
        elif what == "web":
            compile_web(srcs)
