# HANDOFF maxpayne (2026-12-04, scope: autonomous whole-game sweep + the fixes it forced; main). Replaced at close.
DONE: tools/sweep.mjs (per level: boot, comic, control, route, game exit, deaths, fps, shots; --launcher --saveload --device --gpu --baseline)
  and tools/sweep_all.sh (Mini odd levels + Mac Air even levels over ssh id_air, merged out/sweep_all/<stamp>/report.html, rc = FAILs). Air runner: ~/mp/{node,repo,game} on angel1@100.123.252.86; sweep_all.sh rsyncs tools/ web/ before each run.
  Fixes it found: route receivers that do not exist crashed the game (ExitProcess) in part2_level1, part2_level3, credits (6b14ed0);
  part1_level3b train exit timeout; part3_level7 needs all 3 cables (6211edd); launcher chapter pick sent gm_init into the live backdrop
  and the batch was cancelled -> now reloads (ed16097); comic skip on pick at once (1f5d045 + adversary 360a2e7); launcher audio
  NotSupportedError (3d897ca). ?debug=1 panel (web/debug.js, docs/debug.md).
CHECKED: sweep_all 20261204-003040 = 25/25 PASS, every exit asked by the game, 0 deaths, p50 59-60.5 (WebGPU, desktop; compare fps only with --jobs 1).
  Phone profile 24/24 PASS at 30 fps (Air). WebGL2 5/5 PASS (part3_level6 53.5 fps p50). Launcher + F5 save, reload, load: PASS part1_level2.
UPLOADED 2026-12-04 15:07 UTC (OWNER go "Dale"): page + engine (RN_BR=11, 14.7 MB br) to maxpayne.cc; checks: 3 headers, wasm br, Range 206,
  headless part1_level2 from the domain (out/public_20261204). Safari 5186: level in 15 s, 60 fps at 2560x1440, audio mixed (out/safari_20261204). NOT VERIFIED: real phones, sound by ear, Safari on iPhone, a full Safari playthrough.
DROPPED by the OWNER. Nobody builds, polishes or reopens these without the OWNER's go; every worker brief carries this block.
- Launcher 3D scene and generated art (d9dd67b). #7-#10, #12-#14 ghost and RE fidelity (2026-11-05). Coverage and naming passes. Free FOV slider.
- Phone HUD as loose discs on an arc (OWNER 2026-11-20).
Next: a patch the OWNER names after playing maxpayne.cc (browsers may hold the old page up to 4 h: Browser Cache TTL).
