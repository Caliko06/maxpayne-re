# Debug mode and `RN_*` knobs

Useful when debugging locally, profiling a level, or poking around a fork. The game binaries stay untouched: the panel lives in `web/debug.js`, and every `RN_*` switch is read by `host/` at boot.

## Open the panel
```bash
python3 tools/serve.py <your game dir> 5181
open http://127.0.0.1:5181/?debug=1
```

- Level picker: the 25 ids of `web/level_hint.tsv`; reloads the page as `?level=<id>`.
- god / all weapons / noclip: no keys. From the page, `window.__mpCoop.setCheat(i, true)` (0 god, 1 weapons, 2 ammo, 3 bullet time, 4 noclip); in a RN_JUMP list, `@cheats:<mask>` (`host/cheats.c`).
- `RN_*` box + Reload: reopens the page as `?env=RN_A=1,RN_B=x` (comma-separated, each pair starts with `RN_`).
- Other handy query flags: `?profile=full|medium|low|compact|ultralite` overrides the memory tier, `?nolauncher` skips the pre-game launcher, `?coop_p2p=0` forces WebSocket relay over WebRTC P2P, and `?telemetry=0` turns off the F7 overlay.
- `?onepass=1` (default off, `web/gpu.js`): the shortest present chain with the same pixels. A present queues the render target's own
  texture and gives the target a spare one. The game draws over its old picture, so the target takes that texture back once it was shown;
  only a frame that starts before the last one was shown (or while it is held for a resize redraw) costs the old full-screen copy.
  At a steady 60 fps that is every play frame; below the refresh rate most frames skip it (Air, 34 fps: 26 copies in 89 frames). A 1:1 bilinear or nearest output also skips its intermediate pass. FSR and RCAS keep their passes. WebGL 2 ignores it.
- `?pipes=0`: do not compile the game's pipelines ahead. On a desktop with WebGPU all of them (490) are compiled right after the first picture, from
  `web/pipes.json` (not in git: shader text made from the game; the package build warns when it is missing). Without it a mesh of a new kind holds its packet 6 ms
  and the fast mode misses a refresh. Make it again after a change to the shader text (`host/sm1.c`, `host/ffp.c`): `tools/campaign3.sh <package> <out> pipelist=1`, then
  `tools/pipelist.py <out>/?/chain/console.log --out web/pipes.json`. An old list does no harm, it only stops helping.
- `?fast=1|0`: fast mode, BC7 textures and pipelines ahead, all on or all off. Without it Apple devices have them and 25 of 100 others (`FAST_SHARE` in web/index.html); a visit's beacon says which in `gpu_path` (`tools/crash/fast_share.py` compares them).
- `?mid=auto`: 55 of 100 PCs that are not Apple's. They start plain; web/index.html `deskWatch` measures 5 s of play and turns the pictures between steps on where the CPU cannot hold 60 (WebGL 2 too), and off for good (`mp.slow` = `gpu`) if the steps then take over 40 ms and less than half of that is game CPU (the GPU is short). A slow CPU alone never turns it off. `gpu_path` says `auto`, `auto-on` or `auto-off`; `localStorage['mp.slow']` keeps it. 20 of 100 stay plain. Decisions: `node tools/desk_watch_test.mjs`.
- The fast mode (`?mid=0` turns it off; the default with WebGPU, phones too; off on WebGL 2, where `?mid=1` turns it on; `web/midframe.js`, `web/gpu.js` midPicture): the game steps 30 times a second and every screen refresh gets a picture between
  its two newest steps, built from their draw lists. Still meshes only take the camera of the moment, moving ones and streamed vertices are blended,
  the HUD stays as the game drew it, and the newest mouse counts are added to the view as the picture is made. A packet is uploaded once and its draws recorded in
  bundles that later packets use again; a picture costs one small write and two compute passes (`&midgpu=0`: the same on the CPU, as WebGL 2 does).
  Menus, comics, cuts and packets it cannot use show the game's own pictures. Threaded engine only (lite ignores it). The launcher's frame cap holds: 60 by default on a desktop, so a 120 or 144 Hz screen
  needs "Display" for more; a cap of 30 turns it off. A phone gets 60 at most on any screen (`&midcap=<n>`, 0 = none) and only a 30 the player picked turns it off.
  Phone profile, 2026-12-25, `mid=0` against the default at the same moment (`RN_TOUCH=1 tools/mid/eye.mjs`): 29.9 / 59.8 pictures a second; instructions +14% (part2_level2b), +20% (part1_level1), energy +14%, +21% (CPU only: the GPU's is not in it).
  4 times slower (`SLOW=4`): 21 / 35 pictures, game steps 11% fewer. WebKit as an iPhone (`WEBKIT=1`), WebGL 2: 27.7 / 48.9, instructions +10%. No real phone was measured. `&midhz=<n>` steps a second (30).
  `&midlog=1` traces pictures and look for `tools/mid/live.sh`, the live test: delay, evenness, instructions and energy per thread, mode against mode in one session
  (`AB=16`). What the eye gets, by the drawing thread's clock, package against package, and what each skipped refresh waited for: `tools/mid/eye.mjs`. Without a browser: `tools/mid/offline.mjs`, the built picture against the real one of a recorded run.
- `?jtex=0` turns off the BC7 textures (default on since 2026-12-25; threaded engine on WebGPU with BC textures only, ignored elsewhere): textures are BC7 on the GPU, 1 byte per texel, not 4. The level's
  JPEG textures (with their alpha picture) are never decoded to pixels on the CPU: `host/jcoef.c` takes a file apart into coefficients on two helper threads,
  `web/jtex.js` makes the picture, its mips and blocks on the GPU; `host/jtex.c` holds the contract. Textures that came as pixels are packed between packets once whole.
  The GPU sums its own error; under 38 dB (`&packdb=<n>`) a texture stays pixels.
  Kept for a GPU loss and in the kept world: the JPEG file and the blocks of the levels up to 256 px, not the large blocks. A new device draws with the small levels
  at once, the browser decodes the files on its threads and each full texture is swapped in between two packets; the picture at the gate of a woken world is drawn again with them. WebGL 2 after a hang: pixels from the same files.
  `&texlog=1` texture MB on the GPU, `2` by size too, `3` error of each texture; `&hdfile=0` a browser without the OPFS file (test).
  Measure: `tools/lc.sh <port> part1_level1 part1_level1b,part1_level2 jtex=1` (stages of a level change); `tools/jtex_bench.mjs` (time and PSNR per texture);
  `tools/jtex_lose.mjs` (a loss in the middle of a level load, WebGL 2, no file); `tools/born_wake.mjs` (first picture after a wake, size of `born/`, query against query; `LOSE=kill` or `LOSE=1`: every long wait after a loss in play).
  State 2026-12-25 (M4 Air, HD, against `jtex=0`): texture MB part1_level4 352 / 1154, part3_level3 335 / 1183, part1_level1 546 / 2040; GPU process 726 / 1482, 733 / 1531, 982 / 2426 MB;
  part1_level1 to part1_level4 in 2.4 s / 3.7 s; first picture after a wake 175 / 166 ms; `born/` 293 / 600 MB. Median 49.5 dB. It has never run on a GPU that is not Apple's.
  Guard band (`host/band.c`, hooks in `tools/recomp/patches.py`): a picture may look up to 20 degrees sideways and 12 up or down from a step, so the game culls
  rooms, portals and meshes for all of those views; the projection does not change. The page never goes past the band: the rest of a faster turn comes with the next step.
  On a machine whose steps take longer than 33 ms the band grows with the step, up to 40 degrees sideways (`&midwide=<n>`): at 130 ms a step a hand turns more than 20.
  The motion of a step is then spread over the time steps really take (at most 200 ms), not over 33 ms and a stop (`&midpace=0`: as before, both off).
  2026-12-25, page 8 times slower, part2_level2b, old / new: WebGPU 41.9 / 58.5 pictures a second, later than 25 ms 30.5 / 8.5%; WebGL 2 36.8 / 57.6, 36.5 / 8.5%; phone profile
  48.0 / 57.8, 17.5 / 9.7%. Evenness of a turn (change of its speed from picture to picture) 95% with 20 degrees, 31% with 40; 60 is no better. No change at full speed. Game steps up to 14% fewer.
  Holes at 40 degrees: 0 of 604 pictures (`record_set.sh` with `"&mid=1&midband=40,12&jtex=0"`, then `MAX=40 SPAN=8 holes_table.sh`; with `midband=0` it finds 34 of 292). Seen once and not again
  in 40 more pictures: a 45 degree jump beside a wall (part1_level3) with the whole wall gone, INFERENCE: the predicted camera went through it.
  `&midband=<yaw>,<pitch>` in degrees, `&midband=0` = off (holes come back). Without `?mid=1` the hooks return at once.
  Checks: `tools/mid/record_set.sh` then `tools/mid/holes_table.sh` (holes and moved HUD draws, no browser needed after the recording), `tools/mid/gone.mjs` (which meshes are missing),
  (the recordings need `&jtex=0`: `web/soft.js` does not know the texture command),
  `LIVE=tools/mid/spin.mjs tools/mid/live.sh` (pictures of the real page at 200, 600, 1200 degrees a second and 45 degree jumps; look at them),
  `tools/mid/dots.mjs` on those pictures (where the crosshair is; a second one means that part of it went with the world). Record with `"&mid=1"` as record_set.sh's query, or the band is off.
- GPU loss: recovery is on by default (`?resume=0` = the old stop). In place, the usual case: the game stays in memory and only the device is rebuilt, at once and then at growing waits (`RETRY_MS`), a new adapter each time, on a
  fresh canvas, on every engine and on WebGL 2. The copies kept for it stay under 128 MB: over that the largest mip levels are not kept, and those textures are drawn from the next level down until the game sends them again
  (part1_level1 HD: 263 of 440 textures, up to 256 px, 121 MB). After DEVICE_HUNG the same game goes on in WebGL 2 (`&gpuhang=1` makes a test loss count as one). The 3-rebuild cap counts 10 minutes.
  Test: `tools/rescue/immortal_all.sh`, online `INPLACE=1 tools/rescue/coop.mjs`.
  `?resume=1` adds the case where no rebuild worked: autosave, page reload, same place (`web/resume.js`); the second loss
  in 10 minutes resumes on WebGL 2, the third stops. `?resume=gl` goes to WebGL 2 on the first. A comic or the pause menu is
  closed and a scene runs at x4, then it saves; while a level loads or the engine starts, the page starts that level again, one size lighter after an
  out-of-memory or a WebGL 2 loss (test: `tools/rescue/early_all.sh`). Online co-op comes back into its room and does not pause (docs/coop.md, GPU loss; test: `tools/rescue/coop_all.sh`). The resumed level waits on the
  game's pause for the first input. While Chrome refuses graphics after repeated GPU process deaths, the save stays in
  sessionStorage and the page retries for up to 10 minutes. `?gpulose=1` adds `window.MPGpuLose()` (`device.destroy()`) to test them; killing Chrome's GPU process is
  the stronger test, since `destroy()` leaves the worker's canvas alive.
- `?jpg=0`: on a PC with WebGL 2 the game's own JPEG decoder again. Without it the browser decodes a level's textures and the graphics card makes the mips
  (web/gpu.js `glPicture`, host/jtex.c). Compare the textures of both: `TEX=<prefix>` with tools/weak/play.mjs, then `node tools/weak/texcmp.mjs a.json b.json`.
- A PC with 2 slow cores, on this Mac: `GIPS=1.2 node tools/weak/play.mjs <port> <level> old=<package>?<query> new=<package>?<query>` (GIPS = thousand million
  instructions a second of a core: 3 usual, 2 slow, 1.2 the slowest tenth of the field). Counted in instructions, so the Mac's own load changes little.
  `EARLY=1`: slow from the first byte (boot and level load); `PROF=<prefix>`: profiles; `FULL=1`: not slowed.
  Compare boots by G instructions: with the Mac busy, six runs of the same code took 36 to 64 s but 101 to 110 G.
  A level loaded against the same level woken from the kept world: `node tools/weak/wake.mjs <port> <level> <package>` (2026-12-27, WebGL 2: 101 G against 21 G; the world gzips to 80 MB, `SIZE=1`).
  A package with this tree's page and another package's engine: `python3 tools/weak/pagedist.py <package> <new folder>`.
- `?gpu=soft`: the CPU renderer (`web/soft.js`) instead of WebGPU / WebGL 2, for browsers that offer neither. Threaded engine only;
  without `?profile=` a desktop uses `low` (no HD textures). `?softres=<rows>` drawn height (default 480, 0 = the game's),
  `?softthreads=<n>` helper workers (default cores - 3, at most 3), `?softtex=<px>` largest texture level kept (1024),
  `?softfps=<n>` frame cap (60, 0 = none). Offline: `tools/soft_capture.mjs` records packets, `tools/soft_replay.mjs` draws and times
  them, `tools/soft_ref.mjs` makes the WebGPU reference, `tools/soft_run.mjs` plays it with the GPU off.
- Live log: the last 60 lines of the page log, plus the page fps (the game's own fps is in `F7`).
- Page keys, never game keys (`web/telemetry.js`): `F7` toggles live counters over the game, `F8` marks the current moment, `F10` downloads the session log.

## Serve and build

README.md "Build it yourself" has the steps. serve.py sends the COOP/COEP headers and keeps saves in
save-<port>/ next to your game folder.

On a browser without Wasm SIMD, the page loads the scalar twins under `web/out/scalar/`.
After a local engine build, generate them with `node tools/recomp/scalar_wasm.mjs web/out`.
Public packaging does this automatically from its own engine files. Run
`node tools/recomp/test_scalar_wasm.mjs` to compare the lowered instructions against native Wasm SIMD.

## RN_* variables the host reads

The host reads about 45 RN_* names (the grep below is the list); these are the ones a fork needs (`RN_API` and similar take a value, the rest are flags unless noted):

- `RN_JUMP` console lines at level select, e.g. `gm_init(part1_level3)`; the page picks the level through it.
- `RN_KEYS` (`ms:KEY,ms:KEY`) and `RN_MOUSE` (`ms:dx:dy:click`) scripted input.
- `RN_SECS` watchdog seconds before a native run ends (default 60); `RN_GUEST_MB` web guest arena in MB (phone 448).
- `RN_SCREEN` boot resolution `WxH` (the page passes the viewport); `RN_TEXDETAIL` detail 0..2 (0 halves map textures);
  `RN_MAXTEX` texture size cap (default 4096, phone 1024); `RN_LOWMEM` low-memory profile, also 4 MB thread stacks.
- `RN_FILECACHE_MB` file cache budget in MB; `RN_FILES` root URL of the game tree (the page sets it);
  `RN_LEVELHINT` level whose .ras pieces get prefetched while booting.
- `?lang=en|es|pt|de|ru|pl` (page) language of the game's own menu, else the browser's; es, pt, de, ru load a JSON (`web/menu_ru.json` and so on) and
  pass it as `RN_MENU` (`key<TAB>text` lines, host/menulang.c). Check: `python3 tools/menu_lang.py [game dir]`; letters: tools/menu_font.py.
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
- `?grow=1` (page; sets `RN_GROW=<MB>`): the wasm memory starts at 64 MB and grows with use. The guest heap is a list of 4 MB
  segments from the host's malloc (host/win32.c `seg_grow`), not one block reserved at boot. Off by default. If the browser
  refuses a growth before the game is on screen, Auto starts again one size down (web/index.html `growStepDown`).
- Public package scripts are minified. A crash's `b/<hash>/coop.js:1:5000` reads back with `node tools/minify.mjs --where build/maps/b/<hash>/coop.js.map 1:5000` (the engine's glue: `build/maps/<v>/`); maps stay on the machine that packaged.
- `node tools/startup_weight.mjs <dist>`: bytes and errors to the menu and a level for a phone, an in-app browser and a desktop, from a local `--cdn` package.
- `RN_PACK=1 build.py web` (build time): the DLLs right after the exe, without the 247 MB hole; built in `build/pack/`
  (tools/recomp/pack.py), where every DLL address differs from the sources and docs (census/pack.json maps them).
- `node tools/memmap.mjs <port> <profile> <level> <secs> [query]` which pages are touched, memory size over time, frame times.
- `RN_SPEEDLOG` run rlmfc determineProcessorSpeed (0x10025500) with the original 0.5 s window and the patched one, log both.
- `RN_FASTCHECK` compare the fast paths against the generic ones; `RN_NOASYNC` no worker thread; `RN_SYS`, `RN_SYS_EN`,
  `RN_GHOST` periodic state dumps.

Complete list: `grep -oh 'getenv("RN_[A-Z0-9_]*")' host/*.c | sort -u`.

## First frame: where the time before play goes

`?bootprof=1` publishes the renderer's running totals as `window.MP_BP`; the game thread's are always counted (`host/host.h` `BP_*`, `_rn_bootprof_addr`): exclusive milliseconds in file reads, JPEG decode, texture CPU work, upload copy and renderer waits.

- `node tools/r2sim.mjs <dist> <port>` serves a package from tools/build_public.py like the bucket does: HTTP/2, the upload's cache headers, ETag/304, Range. `RN_MBIT=5 RN_RTT_MS=250` puts every request on one slow shared line.
- `node tools/firstframe.mjs <port> <out prefix> [query]` makes one cold headless visit and writes `<out>.json` and `.png`. `RN_PHONE=1` emulates a phone, `RN_CHROME=<wrapper>` runs Chrome through e.g. `taskpolicy -b`. CDP's CPU throttle reaches the page thread only, not the engine's workers: do not use it for this engine.
- `node tools/firstframe_table.mjs <a.json> <b.json> ...` prints the phases side by side.
- Beacon `tap` reasons from web/screens.js, sent through the page's life: `moves <s> s <level> skips <n>` = seconds from the engine's start to the first control of Max; `end <s> s play <s> mode <m> <level> moved <0|1> deaths <n> still <s> keys <n> pics <n> skips <n>` = the state when the page was hidden or left (two at most; `play` seconds with Max up, `still` the longest frozen picture in a level; mode 1 menu, 2 comic, 3 game); `died ...` = the same words, sent by the NEXT visit, of a page that ended with no goodbye (the system killed the tab, a crash of the browser).

## The first seconds, on a slow PC and a slow line
`node tools/slowboot.mjs --pkg old=<package>,new=<package> --kinds cold,warm,born --mbps 3 --cpu 6 --runs 3`: pictures at 0.5, 1, 2, 4, 8 s of each visit on one sheet, with the page's marks
(`fp` first paint, `open` scripts ready, `img`, `wasm`, `ff` first picture of the game). All browser processes are slowed, not only the page's thread; `--disk 15` slows the kept world's files too. `python3 tools/page_over.py <package> <new>` puts this
checkout's page over a finished package in seconds, so a page change needs no engine build.
Order of the first visit: the engine leaves with the page's first bytes (`MPEarly`, web/index.html), images and the first boot segment behind the last script, then the engine's second half, then the rest
(`MPFirst`). The names come from `RN_LIST`, written by tools/build_public.py; a package without packs.tsv has no boot segment in it (tools/level_pack.py fetch).
Next engine build: slot 5439 of 676667b554's first half (`[boot] split cold call` in page.log) is needed before the first picture and belongs in the first half (tools/split_hot.mjs): 1.5 MB less to wait for.

## Phones: picture, stutter, first play (lane/phone-aa, not on the live site; state and numbers: docs/toyota.md)
- `?aa=1|2|4`: samples a pixel; iPhone and iPad in WebGL 2 use 4 (not Ultra Lite). `?pdb=1`: the canvas keeps a copy of each picture, as before. An iPhone's canvas has the size the game drew (web/gpu.js resizeScreen).
- One recorded frame through many settings: tools/lab/aa_air.sh capture, then tools/lab/aa_sheet.mjs. Error on polygon edges: tools/lab/aa_crawl.mjs (use `still`; its `crawl` fails the flat gray control).
- Stutter: tools/lab/stutter.mjs records picture times and sound without playing it, stutter_view.mjs draws histogram and spectrogram; `&stall=120` is the control. GPU times from the second machine varied 16 times: void.
- Every WebKit script goes through tools/lab/mute.mjs: Playwright's WebKit has no mute flag.
- A finger takes the whole row of a menu line (host/cheats.c finger_row, bit 16 of the input ring's word 6); mouse, sliders and toggles as before.
- What was downloaded ahead waits in the Cache API ('mp-ahead') and reaches the engine through MPFiles.held (web/screens.js shelve). A pack segment let go unread comes again as that segment (host/files.c pk_free_seg).
- Seconds of a slow line: tools/lab/new_game.mjs with PHONE=1 against tools/static_server.py (RN_MBIT=20 RN_RTT_MS=80 RN_STATS=<file>). WAIT=5000 TAPMS=2500, or the robot taps before the slow menu answers (two runs void).
  That server sends the engine uncompressed to WebKit (46 MB the live site does not send): good only for comparing.
- Ideas and their judge: tools/bitacora/bitacora.py (submit, judge, page). It cannot divide by zero.
