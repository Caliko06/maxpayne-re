# HANDOFF maxpayne (2026-12-05, scope: blind-audit round on the 4-edition web build, pool, ratchet, gates; main).
DONE: one boot env + pthread pool witness + ratchet decided once + video by the booting edition + RN_AUTOAIM=auto (fd502ba);
  webgate exit 1 and one gateStop list (4e3b0fb); frontend keyed by image name, dead FuncInfo parser removed (be8162d);
  editions.md Version-2 claim corrected by capstone 0x42c07b/0x42c139 (30c8176); Gemini 4 Neon blind audit fixes (679f978, e001d93:
  Ultra Lite render size, bigger Edition reserved via reload, visible note, ratchet floor rules, gateStop skips 'ignored').
CHECKED on Air M5 (build cb766502): strict-fresh 0 warnings; contract mutations each fail; E2E 6/6 on e001d93 (?nobgra swizzle,
  Ultra Lite video cut); touch phone ultralite (pool 4) and profile=phone (pool 6) 100 s part1_level1, no gate line; 25/25
  chapters launch their level_hint prefetch (Air out/sweep/2026-12-06T02-08-03.664Z-94319); census TSVs byte-identical.
LIVE (OWNER go 2026-12-05, one upload): maxpayne.cc verify-live --compare-dist PASS (wasm br 8082422199f4, RN_V 47ac9605c0);
  part1_level1 played headless on live: desktop full and touch phone compact, 0 gate lines; pull.py 1: 3 opens, 3 runs, 0 crashes.
NOT VERIFIED: real iPhone/Android; 25-level sweep on the new pool; ratchet on a real Jetsam kill; wasm SHA not reproducible (UNKNOWN).
DROPPED by the OWNER. Nobody builds, polishes or reopens these without the OWNER's go; every worker brief carries this block.
- Launcher 3D scene and generated art (d9dd67b). #7-#10, #12-#14 ghost and RE fidelity (2026-11-05). Coverage and naming passes. Free FOV slider.
- Phone HUD as loose discs on an arc (OWNER 2026-11-20). Data-closure pruning WITHOUT data->data pointers (unsafe: message maps).
Next: `python3 tools/analytics/pull.py 24` daily for real phone opens (profile, memtry, stop/crash by device); fix the first phone stop it shows.
