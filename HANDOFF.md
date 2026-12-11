# HANDOFF maxpayne (2026-12-10, scope: player feedback + tab memory diagnosis; main).
LIVE: maxpayne.cc = 7c9b1f4 (OWNER go 2026-12-08 "approved y lanzas"): verify-live PASS, wasm br sha 1006ffdf6ee6, RN_V d46832bbb9, packs.tsv 200 + 52 packs; coop worker not redeployed. Live headless part1_level1 from the Air: 150 s, 8300 frames, 0 gate lines, boot pack 29.8 MB from the pack, stuck hint marker visible (build/live_l1.png on the Air).
FEEDBACK (branch mp-feedback b4d079f, NOT merged, NOT deployed): cheats only from the menu, off on reload, on-screen label (OWNER choice); co-op heroes skip the hero sweep. NOT VERIFIED: co-op walk-through (players still reach ~1 m apart), co-op God-mode save fix.
VANISHING characters (P3 7-8): not reproduced. Worktree mp-vanish has an uncommitted growable ffp_cache (host/d3d8.c, cap 1024 on main), unproven. Ask the player: many chapters without reload, and did a reload bring them back?
MEMORY (diagnosis only, no code change; scripts, logs, shots in build/diag-mem-1210, gitignored): headless full profile, tab 1303 -> 1810 MB after 4 level loads, not released by 90 s idle or main-thread GC; 8 MB file cache grows the same (+471) and loads slower, so the cache is not the cause; GPU flat on revisit. Trap: Memory.forciblyPurgeJavaScriptMemory kills the page, never a reclaim measure.
LONGRUN (19 reloads of part3_level7, same level, almost no downloads): tab 1295 -> 2342 MB, ~60 MB per reload, no plateau; V8 tag levelled at ~1020 MB after reload 14, PartitionAlloc tag kept growing (487 -> 1221 MB); GPU flat ~800 MB. Treat as a leak; what it holds is UNKNOWN.
OWNER rejected BC7/BC1 and any quality loss (2026-12-10).
ONLINE (2026-12-08): numbers and open items in git show cd5012b:HANDOFF.md. NOT VERIFIED there: online bench on the RN_BR=11 package, iPhone/Android/Safari, hint beyond part1_level1.
OWNER decision open: a skip for in-level opening scenes when playing solo.
DROPPED by the OWNER. Nobody builds, polishes or reopens these without the OWNER's go; every worker brief carries this block.
- Launcher 3D scene and generated art (d9dd67b). #7-#10, #12-#14 ghost and RE fidelity (2026-11-05). Coverage and naming passes. Free FOV slider.
- Phone HUD as loose discs on an arc (OWNER 2026-11-20). Data-closure pruning WITHOUT data->data pointers (unsafe: message maps).
Next: name what fills the growing V8 and PartitionAlloc memory (heap snapshot incl. workers) before any fix; still pending: ONLINE=1 PACKS=1 tools/bench_online.mjs on the shipped package, then the 'Abrir en Chrome' button.
