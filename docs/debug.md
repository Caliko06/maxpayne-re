# Debug mode and the RN_* knobs

For community forks. The engine and the original game code are unchanged: the panel is one page file (web/debug.js) and
every RN_* value is read by host code at boot.

## Open the panel
    python3 tools/serve.py <your game dir> 5181
    open http://127.0.0.1:5181/?debug=1

- Level picker: the 25 ids of web/level_hint.tsv; it reloads the page as `?level=<id>`.
- god / all weapons / noclip: a tap of Backquote, Minus, Equal on the canvas, which input.js maps to the DIK the
  cheat menu answers (F3, F4, F6; host/cheats.c).
- RN_* box + Reload: reopens the page as `?env=RN_A=1,RN_B=x` (comma-separated, each pair starts with RN_).
- Live log: the last 60 lines of the page log, plus the page fps (the game's own fps is in F7).
- Page keys, never game keys (web/telemetry.js): F7 live numbers over the game, F8 marks this moment, F10 downloads the
  session to Downloads. `?telemetry=0` turns the numbers off.

## Serve and build

You need your own copy of Max Payne (PC v1.05); no game data ships here. serve.py serves web/ plus your game folder
(/game/, Range requests) and keeps saves in save-<port>/ next to it. Chrome needs the COOP/COEP headers it sends.

    .venv/bin/python tools/recomp/images.py <game dir>   # rebase the guest images into build/img
    .venv/bin/python tools/recomp/build.py native        # bench
    .venv/bin/python tools/recomp/build.py web           # product; needs emsdk, RN_BR=11 brotli, RN_JOBS

build.py reads census/fn/<image>_functions.tsv, so run frontend.py once per image listed in census/images.json:

    .venv/bin/python - <<'PY'
    import json, subprocess
    for n, i in json.load(open('census/images.json'))['images'].items():
        subprocess.run(['.venv/bin/python','tools/recomp/frontend.py', i['image'], f'census/fn/{n}.json'], check=True)
    PY

## RN_* variables the host reads

The host reads about 45 RN_* names (the grep below is the list); these are the ones a fork needs (`RN_API` and similar take a value, the rest are flags unless noted):

- `RN_JUMP` console lines at level select, e.g. `gm_init(part1_level3)`; the page picks the level through it.
- `RN_KEYS` (`ms:KEY,ms:KEY`) and `RN_MOUSE` (`ms:dx:dy:click`) scripted input.
- `RN_SECS` watchdog seconds before a native run ends (default 60); `RN_GUEST_MB` web guest arena in MB (phone 448).
- `RN_SCREEN` boot resolution `WxH` (the page passes the viewport); `RN_TEXDETAIL` detail 0..2 (0 halves map textures);
  `RN_MAXTEX` texture size cap (default 4096, phone 1024); `RN_LOWMEM` low-memory profile, also 4 MB thread stacks.
- `RN_FILECACHE_MB` file cache budget in MB; `RN_FILES` root URL of the game tree (the page sets it);
  `RN_LEVELHINT` level whose .ras pieces get prefetched while booting.
- `RN_CHEATS` log each cheat menu page walked, with its ids.
- `RN_JUMPLOG` log each RN_JUMP gate change (mode, fade, level up, control) and each Esc that skips a comic.
- `RN_NODRAW`, `RN_DRAW_FROM=<frame>`, `RN_DRAW_AT=<secs>`: no rasterizing, or start it late; `RN_SHOT_FRAMES=a-b`
  keeps every frame a..b as `<shot>.<frame>.png`.
- `RN_SAMPLE=<secs>` guest return addresses over time; `RN_PROF=<file>` sampling profile of the native run.
- `RN_DUMPCALL=<at>:<pa>:<la>` dump guest memory around one call (address, arg slot of ptr, slot of length).
- `RN_TRACE` every host API call, `RN_API=A,B` only names containing those words; `RN_VS` / `RN_FFP` disassemble the
  vertex and pixel shaders.
- `RN_SOUNDLOG=1|2` DSound calls (2 = no 60-line cap); `RN_FILELOG` / `RN_FILETRACE` every guest file read.
- `RN_HEAPPEAK` heap peak report; `RN_BIGALLOC=<bytes>` log every larger allocation; `RN_HOLD=<ms>` who ended a long
  main-thread hold; `RN_EH` SEH frames; `RN_SAVE` the screenshot capture split; `RN_NOCURSOR` phone: no menu cursor.
- `RN_FASTCHECK` compare the fast paths against the generic ones; `RN_NOASYNC` no worker thread; `RN_SYS`, `RN_SYS_EN`,
  `RN_GHOST` periodic state dumps.

Complete list: `grep -oh 'getenv("RN_[A-Z0-9_]*")' host/*.c | sort -u`.
