# Mobile RE gaps: cursor, pruning, load/comic yield, ARM hotspots (2026-11-20, slice rea-mobile-gaps)

Sources: Ghidra = rea/c/<image>/<addr>.c; capstone = build/img/* disassembled (pefile + capstone, same as frontend.py);
runtime = existing telemetry/profile notes cited per line. FACT / INFERENCE / UNKNOWN marked. No game run in this slice.

## 1. Menu and comic cursor: absolute injection is possible in one frame
- Cursor = a sprite object, position floats at sprite+0x188 (x) and sprite+0x18c (y), 640x480 virtual units. FACT:
  Ghidra 006313e0.c:83-84,130-131; capstone 0x631568 `mov eax,[edi+0x9e]`, 0x6316fb `mov [edx+0x188],eax`, 0x631707 `mov [edx+0x18c],ecx`.
- Where the sprite hangs: menu mode (vtable 0x7d4670) `mode+0x9e`; comic mode (MaxPayne_GraphicNovelMode, vtable 0x7ce920)
  `mode+0xf0` (Ghidra 0049b6d0.c:170,203; capstone 0x49bc0b `mov edx,[esi+0xf0]`, 0x49bc1c/0x49bc28 the two stores). Current mode =
  `ms+0x19`, ms = theApp 0x8a6338 +0xc8 (host/gamestate.c:386-397 already finds the menu sprite this way for RN_NOCURSOR).
- Input object = global 0x8ac2e8 (0x516d80). Held = bit 7 of byte[obj+0x15+n] (0x5194d0, the DIMOUSESTATE rgbButtons form). Pressed =
  byte[[obj+0x49] + n*15 + 8] (0x519540 -> 0x5871a0 `mov al,[ecx+8]`; record count obj+0x2d, 0x5194c0). Delta = (obj+0x6b - obj+0x73,
  obj+0x6f - obj+0x77), input dt obj+0x4d (0x519710). FACT for the reads (Ghidra + capstone 0x519540-0x519567). INFERENCE: +8 is the
  down edge (it is passed to 0x635810 apart from held); its writer was not found (UNKNOWN).
- Clamp: 0..640.0 (0x7ce990) / 0..480.0 (0x7ce98c), floor 0.0 (0x7cb8b0); constants read from the image (FACT).
- Update order in 0x6313e0 (menu, slot 14): typed-key ring -> 0x6354e0; then mouse delta 0x519710. If delta == 0 AND button 0 is
  neither pressed (0x519540(0)) nor held (0x5194d0(0)) it skips to 0x631754 (no move, no hit test). Otherwise: pos += delta * dt * 500
  (0x631605 `0x43fa0000`), clamp, store, then hit test 0x635810(&pos, pressed, held): the item under pos gets focus (+0x2e) and,
  when pressed, select 0x635b60 runs ON PRESS. FACT (Ghidra 006313e0.c:58-140 + capstone call list 0x631475-0x63174f).
- Comic 0x49b6d0: same scheme, factor 400 (0x49bb26 `0x43c80000`, Ghidra 0049b6d0.c:184-186). Action fires on button RELEASE over the
  same button (graphicnovel.md 3), so a comic tap needs down frame + up frame.
- Speed: 0x519710 returns (a-b)*0.0025/k (k = input dt at +0x4d), times timer dt (0x5e53d0 = timer+4, scaled) -> menu 1.25 u/count,
  comic 1.0 u/count only when both dt agree. INFERENCE: relative injection drifts whenever they differ (bullet-time scale, a slow frame).
- RECOMMENDATION (host, one source each is enough): replace touch.js's corner-slam + relative move with an absolute set. Host stores the
  tap (x, y) in a mailbox; at Present (gamestate_frame, before the next update runs) it writes sprite+0x188/+0x18c for the current mode
  (menu +0x9e, comic +0xf0) and the page holds button 0 down for that next game frame, from an up state. Menu: select on the down frame
  (1 frame, if +8 is the edge as inferred; else the hold must cover the frame the edge is computed). Comic: down frame + up frame.
  Removes the 66 ms two-step wait (touch.js:157-171) and the dt drift.
- Comic today: touch.js:306-311 maps a tap to the A/D keys (left/right half) because the relative cursor cannot aim there. An absolute
  write to comic sprite+0x188/+0x18c would let a tap hit the comic's own buttons (Play/Stop/Skip, graphicnovel.md 2) like the menu.

## 2. Pruning lifted functions: measured, with the safe order
Method: a copy of frontend.py in /tmp (not in the repo) with two seed changes, sizes weighted by build/gen/<image>_NNN.c bodies.
- Seeds today (frontend.py:133-150): entry, LIFT_SEEDS, EVERY export of a DLL, every aligned dword in any non-.text section that lands
  in .text, unaligned repeats, immediates of reached code. The export and whole-data seeds are what keep dead code alive.
- (A) Exports only if some guest image imports them (all build/img import tables: mfc42 145 ordinals, msvcp60 19 names):
  | image | funcs | gen C MB | cut |
  |---|---|---|---|
  | mfc42.dll | 10439 -> 8422 | 45.9 -> 35.8 | 22 % |
  | msvcp60.dll | 3453 -> 1672 | 12.9 -> 6.0 | 53 % |
- (B) A + data closure: a data dword seeds only if it is in a run (gap <= 8 non-code dwords) starting at an address that reached code
  references (immediate or displacement), iterated to a fixpoint (vtables are referenced by their ctor's `mov [ecx], imm`):
  | image | funcs | gen C MB | cut | est. wasm code saved (reach_report 0.812 ratio) |
  |---|---|---|---|---|
  | MaxPayne.exe | 46238 -> 24012 (45048 lifted -> 23495) | 240.3 -> 184.0 | 23 % | ~19 MB of 84 |
  | mfc42.dll | 10439 -> 3275 | 45.9 -> 16.9 | 63 % | ~9.7 MB of 15.5 |
  | msvcp60.dll | 3453 -> 711 | 12.9 -> 3.2 | 75 % | ~3.2 MB of 4.3 |
- Failure mode is loud: a call to a missing function halts with "no lifted function at %08x" (host/dispatch.c:199); direct calls
  between kept functions are always kept (they are walked). Risks of B: pointers built by arithmetic or copied from another image's
  data, GetProcAddress by name into a pruned export (host/win32.c:769), a table referenced through a base the closure misses.
- EH FINDING (decides B): of the 22226 exe entries B drops, 15869 are C++ unwind funclets (`lea/mov ecx,[ebp-x]; jmp dtor`), 19.0 MB of
  gen C; mfc42 1430 (1.8 MB), msvcp60 0.7 MB. They are reached only through FuncInfo -> UnwindMap / TryBlockMap tables, which the
  closure does not follow; a normal-play target log never sees them, and the first unwinding R_Exception would halt. So B AS RUN IS
  UNSAFE. A corrected B must parse FuncInfo (magic 0x19930520, pointed by the `mov eax, FuncInfo; jmp __CxxFrameHandler` stubs) and seed
  unwind and catch handlers. Without the funclets B drops: exe 37.3 MB of 240.3 (16 %), mfc42 27.2 of 45.9 (59 %), msvcp60 9.0 of 12.9
  (70 %); the exe rest still holds catch blocks and data-misread fake entries (e.g. 0x404044), so even that is an upper bound.
  B also skipped the unaligned-pointer pass (exe 358, mfc42 1 entries today): a corrected B must keep it.
- A drops no funclets (0.0 MB) but is not risk-free either: GetProcAddress by name and host calls into exports bypass the import tables.
- SAFE ORDER: (1) A for mfc42 + msvcp60 only (17 MB of gen C, ~5.7 MB wasm est.), plus any GetProcAddress name the runtime log shows;
  webgate + one 25-map chain.
  (2) Before B, a runtime oracle: an RN_* flag in host/dispatch.c rn_call logging every distinct indirect target + every GetProcAddress
  name over menus, all options screens, save/load, a comic and the 25-map chain; B ships only if every logged target is in the B set
  (missing ones go to patches.LIFT_SEEDS with the why). (3) B for mfc42/msvcp60 first (MFC code paths are generic and well bounded),
  the exe last. Two-source rule: static closure (this) + runtime target log.
- SHIPPED 2026-12-05 (tools/recomp/frontend.py), wasm 124,273,598 -> 112,888,560 B (-11.4 MB, -9.2 %), Air M5 -Oz:
  A: mfc42/msvcp60 seed only imported exports (145 ordinals / 19 names, no forwarders into them, and no other export name is a
  string in any image: no GetProcAddress by name). Runtime half: RN_GPALOG=1 (host/win32.c) logs every GetProcAddress into a guest
  image; menu + part1_level1 logged none. A alone: 118,610,531 B.
  B, all images: data runs start only where reached code names data (immediate or displacement) or at an exported datum
  (CWnd::messageMap is imported by the exe); data->data pointers are followed; zero dwords do not end a run (the driver's
  __xc_a 0x10472000, pushed at 0x104559bc, has 64 zero dwords before its first initializer 0x1042f1f0: the first B build halted
  there in msvcrt _initterm); FuncInfo 0x19930520/21/22 seeds UnwindMap actions and catch handlers. Funcs: exe 46238 -> 45326,
  mfc42 10439 -> 7932, msvcp60 3453 -> 1553, driver/others unchanged; exe decode failures 102 -> 52.
  Runtime check (Air M5, out/sweep/2026-12-06T02-08-03.664Z-94319): 25/25 levels phone/compact with save+load, part3_level7 to
  the credits menu; 0 "no lifted function", 0 gpa lines, guest heap peak 272 MB; webgate 120 s desktop part1_level1 clean.
- CORRECTION to the B estimate above: with the funclets seeded the exe keeps 98 % of its entries (gen C 240.3 -> 230.2 MB); its
  "19 MB of wasm" was the dropped funclets. The exe's largest dropped table (578 dwords at 0x85cfd8, .rdata) points into the
  middle of functions (0x460450 decodes as `cwde; sti`) and no code or data names it: false data seeds, not entries.
  The data-closure variant WITHOUT data->data pointers (mfc42 4222, msvcp60 874) stays unshipped: it drops whatever is reached
  only through a data chain (message maps, CRuntimeClass), which a play run does not prove.

## 3. Level load 0x44fda0 and comic 0x49b6d0: where a frame can be shown
- 0x44fda0's own body (0x44fda0..0x451850 `ret 0xc`) never presents. FACT for the body: all 27 IAT slots it calls (pefile names) are
  rlmfc R_Profile (startFrame 0x7cabd4, endFrame 0x7cabd8, reset 0x7cab4c, ctor 0x7cabc8 x6, dtor 0x7cabc4 x6), R_Exception,
  R_FileDirectoryChange, R_MemoryFile, std::string helpers, memmove, type_info::name, e2mfc P_Map::doneLoadingMaps 0x7ca5c8; no D3D
  vtable call. Ghidra 0044fda0.c agrees. Callees were not walked; the runtime source covers them: flow.md "Load speed" sees no frames
  between the first and last texture, and load_checkpoints.md needed the host checkpoint to get any frame during the load. The host BRIDGE d3d_load_checkpoint
  (host/d3d8.c:618-650) is therefore the only presenter during level init, fired from texture uploads (d3d8.c:1028), draw_cmd
  (d3d8.c:1782) and archive reads (files.c:674), throttled to 100 ms and gated on a free screen.
- Natural section boundaries inside 0x44fda0 = the 6 R_Profile ctor calls with their names: 0x44fde9 "Level init" 0x86d290,
  0x45014a "Global AI object" 0x86d27c, 0x450258 "Enemy creation" 0x86d26c, 0x450c9c "Player creation" 0x86d25c, 0x4515e3 "Preload geometry" 0x86d200,
  0x45161f "Level init flush" 0x86d1ec (capstone `push` before `call [0x7cabc8]`). R_Profile::R_Profile = rlmfc 0x10019ff0
  (census/exports.tsv, rlmfc base 0x10000000, not relocated).
- RECOMMENDATION: if a load stall without uploads/reads remains (load_checkpoints.md: 148-268 ms in room init 0x655f90 / 0x6f2370),
  call d3d_load_checkpoint from a host hook on R_Profile ctor 0x10019ff0 too: it runs at every profiled section start in level init
  and in the Level ctor 0x493f80 (10 sections, boot_phases.md:52), with no guest state change. INFERENCE: it splits the room-init block
  only if 0x655f90's children open R_Profile sections; check with one load (RN_PROFILE-free: count hook hits per load).
- 0x49b6d0 (comic update) does not load JPGs. FACT: its capstone call list (0x49b6d0..0x49c110) has no e2mfc/grphmfc load call; the only
  import is P_Text::print 0x7ca5bc. Page change is 0x49c760 -> 0x49c1f0 -> 0x49c170 (index +0xf4 only), 0x4a8f40 (time 0 + OnInit
  messages 0x4a87e0), 0x4a8f00 (END state). Ghidra callee lists of those agree.
- UNKNOWN: who calls loadJPG for a comic page. Static chain found so far (Ghidra callers): kf2 loader 0x558640 / 0x558510 -> 0x554370 ->
  0x5544b0 (body to 0x554ba7, raises KF2 "Texture not found"; names.tsv labels it only by that raise) -> 0x554aa7 -> loadJPG. The page
  ctor 0x4a8420 / creator 0x4a8190 do not call 0x558640 directly (1 level read). Runtime hint: comic_upload.md
  sees the 2 MB texture uploads in pairs one frame apart inside comic frames, decode on the game thread (e2mfc 0x10120ee0 path), chain
  G_Image::construct 0x10202800 -> loadBuffer 0x10202db0 -> loadJPG 0x10204200 (flow.md:28). UNKNOWN: the exact draw-side caller;
  RN_STACK_AT at a comic upload frame names it.
- RECOMMENDATION (conditional): IF RN_STACK_AT at a comic upload frame shows the decode under page change/draw (not under 0x49cab0 at
  mode entry), prefetching page +0xf4 +1 off-frame is the lever for the 15-20 ms comic hitch; the upload itself is 0.6 ms.

## 4. ARM hotspots: no single accelerator reaches 30 %
- All shares below are of GUEST CPU, not frame time, and the g50 table lists self time of functions elevated in slow frames, not
  inclusive cost (out/g50-game/top.txt was not reopened in this slice).
- Runtime (g50_game_cpu.md, V8 profile, desktop): normal play frame guest CPU 4.27 ms; skinning 0x1041b690 (thunk 0x10401460) 0.50 ms
  = 12 %; slow bt frames 12.57 ms, skinning 1.39 (11 %), shadows cluster under X_Character::updateShadows 0x68ba90 ~1.9 ms (15 %).
  X_Character::update 0x687f20 has no self time in the top list: its cost is its children (shadows, collision 0x646f30/0x647da0,
  animation 0x6680c0). So removing skinning entirely saves <= 12 %; INFERENCE: the ratio holds on ARM (same wasm, same soft x87).
- Skinning shape (Ghidra 10401460.c:60-200, capstone 0x1041b690..0x1041bb7f `ret 0x14`, 5 args, 38 fld / 30 fmul / 24 fstp in the
  first 400 insns = x87): per vertex, bones = (*flags >> 8) & 7, chunks of 64 vertices, bone matrix 3x4 from table [param_4+4][low byte
  of the weight's float bits, a bit-AND: capstone 0x1041b8a2 `and ecx,0xff`, no _ftol], position param_2+0x2c, normal param_2+0x30, weights param_2+0x5c[i]; accumulators are GLOBALS
  0x1047ad28..0x1047ad50 (a host version must leave their final values for difftest's memory compare). Fast path when flags bit5 set,
  bits 6/7 clear, low nibble 1, no 0x1800 (not read).
- 0x687f20 is not a fast.c candidate: a 538-line orchestrator (00687f20.c) calling dozens of stateful subsystems (gameplay.md:201);
  a host copy would re-implement game logic, not a hot leaf.
- RECOMMENDATION: a host/fast.c skinning stand-in (float math in the same order, x87 precision caveat as the IDCT in flow.md) is a
  valid difftest-checked target worth ~8-10 % of guest CPU, not 30 %. Above 30 % needs skinning + the shadow cluster (0x4f84f0,
  0x63c5a0, 0x6db2e0) together, or a lower phone shadow setting. UNKNOWN: a real phone profile; none exists yet (web-devices.md).
