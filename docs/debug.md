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
- Live log: the last 60 lines of the page log, plus the page fps (the game's own fps is in `F7`).
- Page keys, never game keys (`web/telemetry.js`): `F7` toggles live counters over the game, `F8` marks the current moment, `F10` downloads the session log.

## Serve and build

README.md "Build it yourself" has the steps. serve.py sends the COOP/COEP headers and keeps saves in
save-<port>/ next to your game folder.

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
- `RN_SPEEDLOG` run rlmfc determineProcessorSpeed (0x10025500) with the original 0.5 s window and the patched one, log both.
- `RN_FASTCHECK` compare the fast paths against the generic ones; `RN_NOASYNC` no worker thread; `RN_SYS`, `RN_SYS_EN`,
  `RN_GHOST` periodic state dumps.

Complete list: `grep -oh 'getenv("RN_[A-Z0-9_]*")' host/*.c | sort -u`.
