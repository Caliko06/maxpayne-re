# Max Payne in Chrome and Safari

Rules for anyone, human or coding agent, working in this repository. If `AGENTS.local.md` exists, read it too: it holds
the maintainer's own machines, workers and publishing targets, and it wins over this file where they differ.

**Repíteme = prove you understood (blocking, OWNER 2026-12-09).** When the OWNER asks you to repeat, restate or state back a prompt ("repíteme", "con tus palabras", "restate", "state them back"), it is literal. Before any other tool, skill or subagent, send a message readable in full (T3: `send_to_user`) that says in your own words, in Spanish, every principle and every request in the text just sent, none merged or dropped, each with what you will concretely do about it in this task. Pasting the text back, quoting a canonical version instead (even if a skill says to), listing only the tasks, or restating after you already started all count as ignoring it. Then continue, and keep those commitments until the task closes.

## First minute
- `git config core.hooksPath tools/githooks` once per clone: pre-commit runs `tools/check_contracts.py --only opsec,docs`
  (no personal data, secrets or dead doc paths in tracked files); post-checkout links the gitignored setup into new worktrees.
- Gitignored, per machine: `AGENTS.local.md`, `CLAUDE.local.md`, `tools/local.env` (offload host, public repo),
  `private/` (`private/opsec-words.txt`: names and emails the opsec check refuses).

## Goal
Anyone opens a link and plays their own copy of Max Payne (PC 2001, v1.05) complete (Prologue, Parts I-III, final boss,
credits) in Chrome and Safari, desktop and phone (iPhone Safari, Android Chrome), in English: 50 fps without stutter,
short loads, story and comics in order, enemies and their AI, weapons, bullet time, kill and death cams, sound, music
and voices, save and load (also after a page reload), menus and cheats in the game's own menu.
- The page detects the device. Every UI change is made for both desktop and phone: on a phone the game is a mobile
  game's layout (landscape, fullscreen, big touch controls).
- A phone always plays the light version: the original 2001 textures (no HD pack), low memory, 30 fps.
- Do not bias work to one exe: PC v1.05 is the base, and other official releases (Max Payne Mobile, Xbox, PS2, Mac OS X,
  PC v1.00 / Mod Tools, localized builds) are second sources for symbols, mobile controls, budgets and cross-checks.
- Out of scope: Firefox, LAN play, an installer, mods.

`MaxPayne.exe` and its DLLs are statically recompiled x86 -> C (`tools/recomp`) -> WebAssembly; `host/` and `web/`
stand in for Windows, D3D8, DInput and DSound. Truth = the original binaries and the game data. Unicorn, djpeg and gdb
are oracles; they never ship. The native build is the bench and the oracle for the web build.
Current state and directions that were dropped: HANDOFF.md.

## How we work
- Product first: a stretch of work ends in a change someone can play in the browser. A run driven by teleports, god
  mode or scripted input shows that a map loads, not that it can be played.
- Reverse engineering serves the fix in hand and lands with it in `rea/map/<subsystem>.md` (addresses and decisions).
  No coverage or naming passes for their own sake.
- A change to game code or data is one entry in `tools/recomp/patches.py` with its reason, backed by two independent
  sources (Ghidra + capstone/difftrace, REA + a runtime oracle, or another official release). Host and web code need
  one. Delete the path a new one replaces.
- Dev web builds use `RN_BR=0` (Brotli q11 costs minutes); `RN_BR=11` for a build people play or any public upload.
  Bound every run (`RN_SECS`) and its output. Runs are not deterministic: compare by events, not by second.
- Traps that cost time before:
  - editing, adding or removing any `host/*.h` recompiles every web object and makes the shipped wasm stale for
    `--strict-fresh` (build.py stamps `host/*.c`, `host/*.h`, `census/fn/*`, `build/img/*`);
  - `part3_level7` at 30 fps phone pacing runs over 540 s through the ending and credits;
  - `git add` / `git rm` with one bad path (deleted, modified) stage nothing at all: stage explicit paths, read the status;
  - a file with 0 references by name can still be live: census/fn/* is read by pattern, web files by `?v=` URLs;
  - a file under `game/` that changes bytes under the same name breaks live boots: the edge cache serves the old ones
    (a_cheats.ras, 2026-12-06). Synthesize it in host/files.c (menu.txt does) or give it a new name.

## Which check can fail
Run the first row the change can break, once.
| Change | Check |
|---|---|
| docs, tsv, comments, RN_* logging, web text/CSS | none |
| web/crash.js, worker.js, pull.py, memory ladder, asset skips | `python3 tools/check_contracts.py` + `node tools/crash/test_worker.mjs` |
| host/ or web/ logic away from boot | build + the one map or path it touches, <=90 s, read the log |
| lift.py, rt.h, fast.c, patches.py semantics | difftest on the affected functions before any game run |
| boot, menus, memory profile, wasm flags, gpu.js/input.js/files.c init | webgate 120 s on a test port |
| allocator, D3D8 object lifetime, guest memory layout | one chain of 25 maps in one session with RN_HEAPPEAK |
| frontend.py seeding, census/fn | per image, classify every dropped entry; webgate + 25-map sweep, 0 "no lifted function" |
| a host thread, web/index.html rnPool | `python3 tools/check_contracts.py` (pool contract) + `tools/test_compact_e2e.mjs`; RN_THREADLOG=1 for the peak |
| online co-op (host/coop*.c, host/cheats.c menu, web/coop.js, relay) | `node tools/check_coop.mjs` (no browser, <3 s); the flow it touches: `tools/coop_menu_e2e.mjs` (menu, lobbies) or `tools/coop_e2e.mjs` (sync), two headless peers |
| only Safari can break it (AudioWorklet, input.js, gpu.js, br/gzip) | Safari once, at the end of the stretch |

## Commands
- Setup and first build: README.md "Build it yourself" (images.py, then frontend.py per image, then build.py).
- Build: `.venv/bin/python tools/recomp/build.py native` (bench) or `... build.py web` (needs emsdk).
- Offload to a second machine over ssh: `tools/air.sh status | sync | build-web [--br 0|11] [--pull] | pull | test-e2e [--port 5196] | sweep <args...> | webgate "<query>" [secs] [port] | run <cmd...>`.
  The machine comes from `tools/local.env` (gitignored, `AIR_HOST=user@host`). Worktrees share its repo: serialize builds.
- Serve: `python3 tools/serve.py <game dir> 5181`. Tests use another port with an empty `save-<port>/`.
- Web gate: `node tools/webgate.mjs http://127.0.0.1:5186/ 120 build/webgate.png`. Its `gateStop` is the one list of
  gate lines (STOP, abort, JS error or rejection, failed save, refused pipeline, pool exceeded); webgate,
  `test_compact_e2e.mjs` and `sweep.mjs` all fail on it.
- Co-op load bench (online numbers only): `ONLINE=1 PACKS=1 node tools/bench_online.mjs <outdir>` on the Air; it serves
  build/public-cdn, not web/, and refuses a stale package (rebuild with `tools/build_public.py --cdn`).
- Contracts: `python3 tools/check_contracts.py [--strict-fresh]` (fresh = files match `web/out/maxpayne.inputs.json`,
  the stamp build.py writes; an `RN_BR=0` build has no .br and is never shippable).
- One function vs Unicorn: `RN_FUNCS=<addr,..> .venv/bin/python tools/recomp/difftest.py`; every MMX form: `tools/recomp/difftest_mmx.py`.
- One real call vs Unicorn: `host/difftrace.c` + `tools/dtlink.sh` + `tools/dtcmp.py`. Trace the callee's AND the
  caller's images (RN_LIFT_TRACE), else the return is missed and the memory compare is void.
- Stall or slow phase: RN_SAMPLE=<s>. Out of memory: the heap report, then RN_BIGALLOC. Threads: RN_THREADLOG=1.
  Lookups into guest DLLs: RN_GPALOG=1. Data suspected wrong: RN_DUMPCALL buffer vs a strict oracle (djpeg, never PIL).
  All switches: docs/debug.md.

## Map
| Need | Where |
|---|---|
| Lifter x86 -> C | tools/recomp/lift.py (mmx(), x87()), build.py, images.py, frontend.py |
| Guest CPU state, x87/MMX helpers | host/rt.h |
| Host Win32/D3D8/DInput/DSound/files/GPU | host/*.c listed in build.py HOST |
| Guest memory layout | host/host.h (247 MiB compact gap heap in host/win32.c; web ladder 1920->1024->640->512->384 MB, INITIAL_MEMORY=256MB) |
| Guest heap + failure report | host/win32.c heap_alloc |
| Whole-function oracle | tools/recomp/difftest.py -> census/difftest.json |
| Function names | rea/map/names/<image>.tsv (Hopper drops edits on close: keep names here) |
| Ghidra corpus / censuses | rea/c/ (gitignored, regenerate with tools/ghidra/mapall.sh); census/ (exports.tsv at the unrebased base: +0x100000 for e2mfc, etc.) |
| REA batches | tools/rea/q.mjs; Ghidra for everything; Hopper for the DLLs only (on MaxPayne.exe it finds 7 procedures) |
| Binaries | build/img/ (MaxPayne.exe md5 cda1650af370e50f12e500831a834783) |
| Contract gate & compact E2E | tools/check_contracts.py, tools/test_compact_e2e.mjs |
| Online co-op | docs/coop.md (design), docs/coop_open.md (open items); relay tools/coop_relay.mjs (local), tools/coop/worker.js (Cloudflare, owner-gated deploy.sh) |
| Crash reports & analytics | tools/crash/{worker.js,deploy.sh,test_worker.mjs}, tools/analytics/{pull,phases,compare,cf_traffic}.py |
| Public package & hosting | tools/build_public.py --cdn, tools/upload_r2.py, docs/hosting.md, web/notice.html |
| Public source repo | tools/publish_snapshot.sh: HEAD -> one commit in a separate public clone, opsec-checked; push needs the owner's go |

## Code
- Match the surrounding code. Short comments say why. Every value from the original carries its address (/* 0xADDR */).
- Debug output behind RN_* env; default runs print only errors. Bound every per-frame loop.
- Host code standing in for the original only for a real blocker, marked `/* BRIDGE: what, addr */`.
- State with 3+ stages gets one named field (enum + switch) with one writer.

## Publishing
- Shape: static files over https plus three headers on every response (`Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`); docs/hosting.md. Without them the
  page does not boot (no shared memory).
- The game tree goes up at `game/`, read with Range; saves stay in the visitor's browser (web/opfs.js). Never upload
  `save/` or anything outside the package.
- Before: `RN_BR=11` build, `tools/build_public.py --cdn`, `tools/upload_r2.py <bucket> --dry-run`. `upload_r2.py` and
  `tools/crash/deploy.sh` refuse without `MP_OWNER_GO=1` AND `--owner-go`: only the owner of the deployment uploads.
  After: `tools/upload_r2.py <bucket> --verify-live <url> --compare-dist`, then play one level: verify-live does not boot
  the game (on 2026-12-06 it passed while the live boot was broken). Commit first: the upload is built from HEAD, never a dirty tree.
- web/notice.html (fan project, not affiliated, takedown contact) is linked from the boot screen and goes in every upload.
  A fork puts its own takedown contact there.

## Hard limits
- Nothing is pushed, uploaded or served on a public port without the owner's explicit go for that upload.
- Chrome is always headless and muted (tools/webgate.mjs; `RN_CHROME` picks the binary). Native runs off-screen.
  Kill only processes you started, never by name.
- Game files, saves and anything derived from the game install stay out of git.
- No personal data in the repository: no real names, home paths, private hosts or IPs, keys or tokens. Machine
  details go in gitignored files (AGENTS.local.md, tools/local.env, `~/.config/...`). The pre-commit hook enforces it.
