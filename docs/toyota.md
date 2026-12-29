# ship/toyota: state, blockers, commands (live header reconciled 2026-12-28 18:35 local; see HANDOFF.md for Sprint 22 live state)
LIVE (verified on maxpayne.cc 2026-12-28): page `b/91c293c5b0`, engine `cfe4960995` = `build/pkg-s22-rad` (`main` `fba5b3e`). Way back: `../maxpayne-re-wt/s21-ship/build/pkg-ship21` (page `b/552691ac62`, engine `43d6f48b8a`). Check: `curl -s https://maxpayne.cc/ | grep -oE 'b/[0-9a-f]{10}' | sort -u`.
IN IT: old CPUs without SIMD get their own engine (web/out/scalar); CPU renderer from 2 cores; Skip line over the opening; the next level and the first music pieces download ahead (web/screens.js `ahead`, `music`);
  Safari hop between two loads (MPHop, hop.html, hop_sw.js; ?hop=0 off); small loading panel; GitHub invitation (key `join`); end/died beacons (docs/debug.md).

## lane/phone-aa: merged in main and in pkg-s21c (2026-12-27), not live; waits for the OWNER
What a player gets, one run each, Mac, no real iPhone: New Game to control at 20 Mbit/s 51.5 -> 37.4 s and 29.9 -> 0 MB sent twice (Safari's engine; Chrome: no gain expected); a tap about 25 px off "Fugitive" starts the game (2 of 2, before 0 of 1);
  edge error on cars 5.56 -> 4.39 on a first visit, 2.92 on an iPhone that held 60 fps. Cost: 27-52 MiB more GPU memory (calculated), and iOS closes tabs for memory.
NOT CHECKED: a real iPhone, a finger, heat, battery, memory, long play; Options, sliders and toggles by finger; whether iOS Safari's own cache already avoids the second download. The tutorial gains nothing (it is not fetched ahead).
Ship it: OWNER's go -> upload pkg-s21c (HANDOFF.md). build/pkg-hand is a swapped test package: never upload it.
Asked, not answered (2026-12-27): his iPhone model and what he must see on it; seconds from New Game to control and the lowest fps he accepts on a weak PC; clean edges or no memory risk; what of the original must never change.

## Where players leave (10,518 visits, read 2026-12-27)
Page loads, not people, with no picture: iOS 308 of 1048 (29%), Android 406 of 1680 (24%), Windows 950 of 6221 (15%). This is NOT a failure rate: a phone starts the engine only after Play.
  Stopped with an error: iOS 45, Android 101, Windows 235. The rest (263, 305, 715) sent no error; about 7 in 10 of them had played before. Whether they pressed Play: UNKNOWN, only iOS from 2a3601b945 says it (16 loads: 2 pressed and got nothing).
  Causes and slow computers: visitors.py all. A minute of play once they saw a picture: iOS 31%, Android 55%, Windows 60%. Load speed hardly follows either.
Of 23 phone visits that said goodbye without playing: 14 during the opening or a load, 9 at the menu (4 had pressed something). 142 iOS opens end silent: UNKNOWN.
iPhones already run at 60 (10 of 13 measured): do not build that. Android at 30 fps: game CPU p50 16 ms, p95 26: not ready for 60. The opening is 27 MB, its first part 24.

## Sprint 19 (2026-12-27, branch sprint19/all = lane/phone-aa + four lanes; each lane tested alone, the joined branch NOT built or played)
IN: Skip also runs the opening camera ride, 13.9 -> 3.2 s (one run each); collider query 0x649300 native, 26-31% fewer game instructions a step (2 runs each, 0 differences in one level); a page script refused once is asked for again (22 of 22).
NOT IN, notes and patches in <main checkout>/out/s19/: reads (silence for late music: its test delayed the wrong file, void), top (120 Hz pictures: 59.8 -> 54.9 on a busy Mac, unproven), safari-reason (old Safari's real stop reason), stream (small textures first: 2.3-2.9 times fewer bytes on desktop HD, nothing on phones).
Hopper through REA timed out on MaxPayne.exe, sndmfc and e2mfc with several workers at once: the checks of 0x456150, 0x649300 and 0x10120370 against the original are still owed. One REA worker at a time.
First: build this branch, play New Game once, RN_FASTCHECK=1 on three more levels. Then input delay at 30 against 60 steps (397 visits are held at 30 with CPU to spare).

## Sprint 20 (2026-12-27, branch sprint20/seed = sprint19/all + seed + 60 steps; the seed was built and played, the merge with the 60 steps was NOT built together)
SEED (docs/born.md): a first visitor wakes in the prologue from a world the package brings. Same package (build/pkg-seed4 on the Air, ~/mp/s20-seed), clean profile, navigation to control:
  unthrottled 1.46 1.54 1.65 s against 10.3 11.9 19.5 s (New Game + Skip); 20 Mbit/s 16.7 16.8 16.9 s and 40 MB against 34.4 35.2 s and 78 MB. tools/seed_check.mjs: 16 of 16.
  OPEN: one step of the texture return takes 0.6 s on the drawing thread (web/gpu.js lateStep, LATE_PX counts one whole texture): pauses of 185 and 252 ms seen in 2 of 6 runs, measured only from 2 s after control. Cut a big texture over several steps.
  OPEN: the gate picture is blurry until the textures come (about 5.5 s unthrottled). Never seen on Windows, on a weak PC or by the OWNER. He decides whether a first visit may skip the menu and the opening comic at all: SEED_ON is on in the live page (pkg-ship21) and still his to decide.
60 STEPS: web/index.html deskWatch gives 60 game steps where game CPU p95 is under 11 ms: key to game state 52 -> 33 ms, shot 61 -> 34 ms, energy +42% (tools/mid/steps.mjs). Slow CPU: falls back to 30; "never worse than today" is within noise, not proven.

## Do next, in this order
0. PLAY WITHOUT THE WAIT (how many players it keeps: UNKNOWN, see above). sprint/first opened on a ready level, 62.3 -> 19.7 s, but with textures of 256 px at most, a quality loss he has dropped. Same idea at full quality: play on what has come, the large textures follow.
   Done when: New Game to control under 20 s at 20 Mbit/s with the live textures, 3 runs each side. Cheaper steps on the way: fetch the tutorial ahead too; a smaller opening.
1. OLD SAFARI STOPS AT BOOT. FACT: Safari 15.6.1, Intel-UA Mac, 2 visits of 2026-12-27 10:13Z: `STOP image_load failed for msvcrt.dll`, right after `DllMain msvcrt.dll (10803428)`. Never seen in older engines.
   INFERENCE: that browser has no wasm SIMD (it came in 16.4), so this is the new scalar engine; before, it got a refusal page. host/images.c image_load returns 0 without a reason when c->halt is set inside DllMain: find who sets it.
   Reports: out/visitors-1227/crash-1227b/ (main checkout). Done when: the cause is named and that engine boots, or old Safari gets a clear page instead of a STOP.
2. SLOW READS STOP THE PICTURE. The guest thread waits inside ReadFile while music streams (rea/map/files.md, "Reads while playing"). The page only covers the first music pieces. Cure: a read that does not block (engine).
   Done when: tools/lab/slow_read.mjs with SECS=60 (it delays the first read that still happens in play by 4 s) shows no pause over 0.3 s.
3. WEAK PCs. Emulated 2-core PC: pictures 25-29 -> 59 a second, but game steps 25-29 -> 17-20 (input delay not measured). Field, worst group: game CPU 80-138 ms a frame. Cure: work off the single guest thread.
4. ONE LOST SCRIPT STOPS THE GAME. FACT: gamepad.js refused once (503) = `STOP boot: startGamepad is not defined` (web/index.html:182 and :1474). maxpayne.js has a retry, the other page scripts were not checked.
   Done when: any page script refused once still reaches play (add the case to tools/lab/faults.mjs).
5. Read the visitors again with a full day (first command below). Then: texture memory, the 1,920 MB reservation on PCs, 20 visits with 403 (cause unknown), co-op save corruption, GPU loss in co-op.

## Measured
Visitors, tools/lab/visitors.py at 11:05Z (new engine had 175 visits in 2 hours; other hours, other people, so a hint and not a proof): reached a picture 89%, a minute of play 49%, stop 2%.
  Engine before (676667b554, 1,116 visits, may include our own Mac tests): 85%, 39%, 2%. Engine of 12-25 (ec4ab5b367, 3,793): 81%, 44%, 3%. New engine: 4 Android tabs ended with no goodbye; first control p50 64 s, p90 182 s.
Lab, Mac: New Game with Skip to control 175.6 -> 22.7 s (one run each); at 20 Mbit/s and 80 ms, 3 runs each: next level 23.5 -> 7.2 s, opening 25.8 -> 2.8 s, tutorial 66.8 -> 26.3 s.
  One music read delayed 4 s: freeze 5.3 -> 0.7 s (one run each). Safari emulation, peak MB at loads 1-4: 780 1108 1110 1147. Seven faults: 7 of 7 pass on the live source, served by tools/serve.py (tools/lab/faults.mjs, 2026-12-27 05:08 local).
NEVER TESTED: Windows, a real Safari or iPhone, a real old PC, iOS 15, sound by ear, a long play, a level finished by hand with the download ahead.

## Commands (repo root)
  visitors (private, read only): cd <main checkout>/out/visitors-1227; rclone copy r2:maxpayne-crash/funnel/<UTC day> bk/funnel/<UTC day> --transfers 64 --checkers 64 --fast-list -q; python3 <this worktree>/tools/lab/visitors.py. Full reports: r2:maxpayne-crash/<UTC day>/
  faults: GAME=<game dir> PORT=5251 node tools/lab/faults.mjs [case,...]   (7 cases, about 40 s each; two processes at most)
  serve: python3 tools/serve.py <game dir> 5197      a package as the live site: RN_MBIT=20 RN_RTT_MS=80 python3 tools/static_server.py <port> build/pkg-ship3 (set it on BOTH sides of a comparison)
  New Game: URL=http://localhost:5197/ OUT=build MODE=skip node tools/lab/new_game.mjs      next level: tools/lab/next_level.mjs      pauses in the first minute: tools/lab/first_minute.mjs
  pictures: tools/lab/level_shot.mjs, OUT=build node tools/lab/hud_shots.mjs (DEV=phone)      beacons: tools/lab/end_beacon.mjs      weak PC: tools/weak/
  Safari memory (2 min, never two at once): node tools/lab/safari_reload_mem.mjs '<url>&level=part1_level1' name 4
  engine on the Air: AIR_REPO=mp/final-src tools/air.sh sync; then run 'export PATH=$HOME/emsdk/upstream/emscripten:$PATH PYTHONPATH=$PWD; PY=$HOME/mp/repo/.venv/bin/python; RN_BR=0 $PY tools/recomp/x2w_build.py && RN_LITE=1 RN_BR=0 $PY tools/recomp/x2w_build.py'
    rsync web/out back, node tools/recomp/scalar_wasm.mjs web/out, brotli q11 lgwin 24 of the six .wasm on the Air, rsync back, touch the .br, check_contracts.py --strict-fresh.
  package: PATH=/opt/homebrew/opt/emscripten/libexec:$PATH python3 tools/build_public.py --cdn --game <install> --dist build/pkg-<name> (2-5 min; packs are in build/packs)
  upload (a new go of the OWNER each time): MP_OWNER_GO=1 python3 tools/upload_r2.py maxpayne --dist build/pkg-<name> --owner-go; then --verify-live https://maxpayne.cc --compare-dist, and play a level.

## Traps
Check `uptime` before you time anything: at load 14 the tutorial takes 38 s, and three browsers at once did not boot. One Safari run at a time. Read the log before you claim. A test server without RN_MBIT made 3 runs void.
The engine link fails with the system Python 3.9 and `| tail` hides it: put $HOME/emsdk/python/3.13.3_64bit/bin first in PATH and set EMSDK_PYTHON to its python3.
Tried and dropped on phones: throwing samples away at the end of a pass (2.19 -> 2.80 ms, black areas); 1 sample at native size (stairs stay); RCAS on top (+0.7 ms, no closer).
Do not rebuild packs the live site has (level_pack.py fetch). Two lanes solved no-SIMD twice: one owner per problem. Tests go in tools/lab, never in a temporary folder.

## Parked branches (not merged, none on the live site)
sprint/first: a new player opens on a ready level, 62.3 -> 19.7 s to control at 20 Mbit/s, textures of 256 px at most (quality: the OWNER's call). lane/load 6636155: the menu ready at the first visit, experiment.
sprint/tex: phone peak 966 -> 863 MB. l3-memory, l4-frame: never built nor run. lane/weakpc: withdrawn, its use is in lane/weakpc-page (merged). diamond/*, swarm/*, lane/grow, lane/host-cpu-ram: value UNKNOWN.
Evidence: <main checkout>/out/visitors-1227/ (gitignored): DECISIONS.md = every choice nobody asked for and how to undo it.
