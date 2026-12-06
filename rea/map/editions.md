# Editions (`Ultra Lite`, `Lite`, `Medium`, `Full`) & Mobile Expansion Invariants (2026-12-05)

Sources: Ghidra (`rea/c/MaxPayne.exe/*.c`), Capstone (`build/img/MaxPayne.exe`), host/web code (`host/win32.c`, `host/d3d8.c`, `web/index.html`, `web/launcher-options.js`, `web/gpu.js`).

## 1. Binary Addresses & Engine Quality Levers (`RN_QUALITY=0|1|2`, `RN_AUTOAIM=0|1`)
- **Advanced Settings writer/preset (`0x403ce0`, `0x403ff0`):** `MaxPayneAdvancedDialog` sets 13 sliders (`0..2`: Low=0, Medium=1, High=2) under `HKCU\Software\Remedy Entertainment\Max Payne\Advanced Settings`:
  `Character Shadows` (`0x866020`), `Particle Detail` (`0x865fa8`), `Decal Limits` (`0x866034`), `Projectile Limits` (`0x866090`), `Tesselation` (`0x866044`), `Detail Texture` (`0x866068`), `Character Detail` (`0x86600c`), `Character Variations` (`0x8660dc`), `Material Variations` (`0x8660c8`), `Sound Variations` (`0x8660b4`), `Level Texture Detail` (`0x866050`), `Other Texture Detail` (`0x866078`), `Sound Channels` (`0x8660a4`).
- **Engine apply (`0x40c7b0`):**
  - `Tesselation` (`0x404280`): `0 -> 2.0f (0x40000000)`, `1 -> 1.0f (0x3f800000)`, `2 -> 0.5f (0x3f000000)` passed to `0x5ac870`.
  - `Sound Channels` (`0x404190`): `0 -> 8`, `1 -> 10`, `2 -> 12` voices passed to `S_Listener::setProperties`. Kept at `2` (12 voices) across all editions so rain + music + gunfire never steal cues (`0x1030aad0`, WORKLIST #11).
  - `Texture Color Depth` (`0x4043c0`): sets `P_Map::m_defaultBitsPerTexel = (val != 0) + 1`. **CRITICAL INVARIANT:** must stay `1` (32-bit, matching `PATCH 0x8a6307`) in every edition; setting `0` (16-bit) disables `evict_levels` in `host/d3d8.c:1041` (`F_A8R8G8B8`/`F_X8R8G8B8` only) and retains all mip levels in guest RAM, causing OOM in `compact`/`ultralite`.
  - `Character Shadows = 0` skips `X_Character::updateShadows` (`0x68ba90`, ~15% of guest CPU in slow combat/bullet-time frames; `rea/map/mobile_rea.md` §4).
- **Auto-Aim (`0x42c040` reader, `0x42c130` writer):**
  - Reads `HKCU\Software\Remedy Entertainment\Max Payne\Other Settings` -> `Other Settings Version` (`0x7cc468`) and `AutoAim Toggle` (`0x7cc494`, setter `0x6d8940`).
  - Capstone 2026-12-05: the reader reads `Other Settings Version` (default 0) into `edi`; `0x42c07b` `cmp edi, 1; jge 0x42c085` forces `Crosshair Toggle` (`0x7cc480`) on when the version is below 1. Nothing else in the reader depends on the version (AutoWeaponSelect `0x7cc4a4`, EnableTips `0x7cc4bc`, BulletTimeAid `0x7cc4d0` are read as stored). The writer `0x42c130` stores version 2 (`push 2` at `0x42c139`); `host/win32.c` `force_engine_tier()` writes the same 2 only when the save has none. `RN_AUTOAIM=auto` (phones) sets the toggle only while the save has no `AutoAim Toggle`, so the player's own choice survives a reload.

## 2. Memory Layout Floor & Edition Ladder
- **Hard guest floor (`FACT`):** `msvcirt.dll` maps at `0x10a00000..0x10a12000` (`266.07 MiB`, `relocated: false` in `census/images.json`). With `RN_COMPACT=1` (`0x008e0000..0x10000000` 247 MiB gap-heap in `host/win32.c:1954`), `384 MB` WASM (`288 MB` guest) is the lowest safe rung without synthesizing static DLL relocations.
- **Four user-facing editions (`web/index.html`, `web/launcher-options.js`):**
  1. `Ultra Lite` (`ultralite`): `384 MB` WASM / `288 MB` guest, `RN_COMPACT=1`, `RN_QUALITY=0`, `RN_NOASYNC=1`, `RN_NOMOVIES=1`, `RN_NPRE=1`, `hidpi=false`, `bilinear`, 30 fps.
  2. `Lite` (`compact`, `?profile=lite` alias): `512 MB` WASM / `352 MB` guest, `RN_COMPACT=1`, `RN_QUALITY=1`, `RN_NOMOVIES=1`, RCAS, 30 fps. Default for `MP_DEVICE === 'phone'` (including iOS Safari where `navigator.deviceMemory === 0`).
  3. `Medium` (`medium`): `1024 MB` WASM / `768 MB` guest, `RN_NOHD=1`, `RN_MAXTEX=2048`, `RN_QUALITY=2`; default on iPadOS, unlocks optional 60 fps on tablets/flagships (`web/gpu.js` `frameMs`).
  4. `Full HD` (`full`): `1920 MB` WASM / `1280 MB` guest, desktop-only (includes 1.1 GB `data/database` HD pack).
- **2-strike Crash-Ratchet (`web/index.html` ratchetDecide/ratchetArm):** `mp.ratchet.v1` in `sessionStorage` arms at the memory reservation (and again at engine start), disarms on `pagehide`, clears on `arrive()`. `ratchetDecide()` runs once per load: an armed start under 90 s old is one strike (else strikes reset); two strikes set the floor one rung below the rung that died (`PROFILES[cur].next`, so repeated deaths keep stepping). Only Auto honors the floor. A launcher Edition bigger than the memory the browser gave is refused with a visible note; the smaller edition boots with its own texture caps (`RN_MAXTEX`/`RN_TEXDETAIL` = min of edition and pick) and video cut (`MPLaunch.video(edition, picks)`).
- **WebGPU `unorm8x4-bgra` fallback (`web/gpu.js`):** When validation refuses `unorm8x4-bgra` (iOS 26.0.x, Chrome < 131, testable via `?nobgra=1`), `pipeline()` binds `unorm8x4` and rewrites `\bi\.vN\b` to `(i.vN.bgra)` in the cached vertex shader module (`host/sm1.c:339`).

## 3. Open (2026-12-05)
1. **Physical phone telemetry:** `Lite` (512 MB) and `Ultra Lite` (384 MB) on a real iPhone Safari and a low-RAM Android (tailnet https), then `build/telemetry.ndjson` for the ratchet and boot times. UNKNOWN until then.
2. Pruning, level hints and the per-edition pthread pool shipped (rea/map/mobile_rea.md 2, HANDOFF.md).
