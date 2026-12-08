# Max Payne in the browser

Max Payne (PC, 2001) statically recompiled from x86 to WebAssembly. You can play it right in a browser tab at **[maxpayne.cc](https://maxpayne.cc)** on desktop or phone, solo or 2-player online co-op.

It is not an emulator and not a rewrite. The original Windows executable and its DLLs are translated function by function into C and compiled with Emscripten, with a host layer standing in for Windows, Direct3D 8, DirectInput, and DirectSound. Full story (Prologue through Part III and credits), graphic novel panels, bullet time, shootdodge, voices and music, widescreen, in-menu cheats, and saves that survive a page reload.

![Max Payne's main menu running in the browser](docs/screens/menu.jpg)

| Fire escape (Part I, Hor+ widescreen) | 2-player online co-op |
|---|---|
| ![Fire escape](docs/screens/fire-escape.jpg) | ![Co-op in snowy New York](docs/screens/coop-street.jpg) |
| **Graphic novel panels** | **Phone touch controls (cross-play co-op)** |
| ![Graphic novel comic page](docs/screens/desktop-comic.jpg) | ![Phone touch controls and co-op](docs/screens/phone-play.jpg) |

## How it works

All 10 PE binaries from Max Payne v1.05 (`MaxPayne.exe`, 5 Remedy MAX-FX engine DLLs, and 4 Visual C++ 6.0 runtime DLLs) are rebased into a single flat address space below `0x11000000`, disassembled into functions, lifted from x86/x87/MMX into C, and compiled with Emscripten (`-pthread`) into one WebAssembly module (~12.8 MB Brotli-compressed).

```text
10 PE binaries (your own copy of Max Payne PC v1.05)
  -> tools/recomp/images.py + frontend.py   rebase below 0x11000000, wire IATs, find functions
  -> tools/recomp/lift.py                   x86 / x87 / MMX -> C (63,347 functions)
  -> build/gen/*.c + host/*.c               Win32, D3D8 (FFP + SM1 -> WGSL), DSound, DInput, co-op
  -> Emscripten (-pthread)                  web/out/maxpayne.wasm (~12.8 MB .br)
  -> web/*.js                               WebGPU (WebGL 2 fallback), AudioWorklet, OPFS, touch/gamepad
```

<details>
<summary>All 10 lifted binaries (63,347 functions, 0 failed)</summary>

| PE image | Rebased base | Role | Lifted functions |
|---|---|---|---:|
| `MaxPayne.exe` | `0x00400000` | Game logic, AI, levels, comics, menus | 44,568 |
| `MFC42.DLL` | `0x10600000` | Visual C++ 6.0 MFC runtime | 7,932 |
| `e2mfc.dll` | `0x10100000` | MAX-FX scene graph, portals, camera | 2,780 |
| `e2_d3d8_driver_mfc.dll` | `0x10400000` | Direct3D 8 render driver and D3DX | 1,897 |
| `rlmfc.dll` | `0x10000000` | Remedy math, memory, RAS archive I/O | 1,653 |
| `MSVCP60.DLL` | `0x10900000` | Visual C++ 6.0 C++ standard library | 1,553 |
| `MSVCRT.DLL` | `0x10800000` | C runtime | 1,411 |
| `MSVCIRT.DLL` | `0x10a00000` | Legacy iostream runtime | 577 |
| `sndmfc.dll` | `0x10300000` | 3D sound, voices, music streaming | 566 |
| `grphmfc.dll` | `0x10200000` | Textures and embedded libjpeg 6a | 410 |
| **Total** | | | **63,347** |

Counts are recorded in `census/lift_report.json`.

</details>

### A few things under the hood

- **Direct3D 8 on WebGPU (and WebGL 2):** `host/d3d8.c`, `host/ffp.c`, and `host/sm1.c` translate the fixed-function pipeline and Shader Model 1.x bytecode into WGSL for `web/gpu.js`. When a browser does not have WebGPU, `web/webgpu_gl.js` transparently falls back to WebGL 2. Widescreen is Hor+ via `host/widescreen.c`, scaling both the camera and portal culling.
- **Very few patches to original bytes:** `tools/recomp/patches.py` holds all 11 byte patches across the game (keeping 32-bit textures enabled when skipping the startup dialog, wiring WASD/Space/Q in menus, speeding up JPEG alpha clear, and trimming a 0.5 s startup CPU speed test down to 10 ms). The build asserts the original bytes before patching. Another 24 hot routines (mostly embedded libjpeg 6a and texture conversion) have native C fast paths in `host/fast.c` that fall back to the lifted code and can be cross-checked against it with `RN_FASTCHECK`.
- **Differential testing:** `tools/recomp/difftest.py` runs lifted functions side by side against Unicorn on the original x86 bytes. When a bug only shows up live in a level, `host/difftrace.c` can diff a single call instruction by instruction.
- **Audio:** `host/dsound.c` mixes on a pthread into a `SharedArrayBuffer` ring buffer that `web/audio.js` plays inside an AudioWorklet, resampling for 48 kHz outputs like iOS Safari and Bluetooth headphones.
- **Streaming and saves:** `host/files.c` fetches compressed chunks on demand instead of pulling the full install before booting. Saves go to the browser's Origin Private File System through a Worker using `createSyncAccessHandle()` (`web/opfs.js`), so they survive reloads in Safari too.
- **Phones and controllers:** Desktop runs at 60 fps. Phones automatically use the lighter 2001 textures (no HD pack), a smaller memory budget, and a 30 fps cap, with landscape touch controls (`web/touch.js`). Standard gamepads also work via `web/gamepad.js` (the original 2001 PC build had no controller support).

## Online co-op

There is 2-player online co-op wired directly into Max Payne's own 2001 menu (`host/coop.c`, `host/cheats.c`, `web/coop.js`). You can host a public game for drop-in play or send an invite link: when a partner joins mid-level, the host sends a live savegame snapshot so they load straight into the same chapter and appear next to you.

![Native 2001 menu with Chapters, Co-op lobbies, and Cheats](docs/screens/menu-coop.jpg)

Sessions start immediately over a lightweight WebSocket relay (`tools/coop_relay.mjs` locally, `tools/coop/worker.js` on Cloudflare Durable Objects) and upgrade to a direct WebRTC DataChannel when available. Desktop and phone can cross-play together, Bullet Time is shared, and if one player goes down the other can hold Use nearby to revive them (or they respawn after 30 seconds). See [docs/coop.md](docs/coop.md) for how the sync works and [docs/coop_open.md](docs/coop_open.md) for what is still rough.

## Build it yourself

You need your own copy of **Max Payne (PC) v1.05**. No game binaries or assets are in this repository. After step 2, `build/img/MaxPayne.exe` should have md5 `cda1650af370e50f12e500831a834783`.

What you need: macOS or Linux, Python 3.13+, Node 22+, [Emscripten](https://emscripten.org) (tested with 7.0.1) and the `brotli` CLI for web builds, plus Chrome if you want to run headless checks.

```bash
# 1. Python (and optional Playwright for headless checks)
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
npm install playwright@1.65.2

# 2. Rebase your game's binaries into build/img
.venv/bin/python tools/recomp/images.py <game dir>

# 3. Discover functions for each PE image
.venv/bin/python - <<'PY'
import json, subprocess
for n, i in json.load(open('census/images.json'))['images'].items():
    subprocess.run(['.venv/bin/python', 'tools/recomp/frontend.py', i['image'], f'census/fn/{n}.json'], check=True)
PY

# 4. Build native (fast local bench/oracle) and/or web (WASM)
.venv/bin/python tools/recomp/build.py native
RN_BR=0 .venv/bin/python tools/recomp/build.py web   # RN_BR=11 adds Brotli compression for release

# 5. Serve locally
python3 tools/serve.py <game dir> 5181               # open http://127.0.0.1:5181/
```

`tools/serve.py` adds the `COOP`/`COEP`/`CORP` headers needed for `SharedArrayBuffer`, serves your game folder under `/game/` with HTTP Range support, and keeps saves in `save-<port>/` next to it. Add `?debug=1` to open the in-page debug panel ([docs/debug.md](docs/debug.md)), or run `node tools/coop_relay.mjs 5189` alongside `serve.py` to test co-op locally across two tabs.

## Around the repo

| Where | What is in there |
|---|---|
| `tools/recomp/` | Static recompiler (`images.py`, `frontend.py`, `lift.py`, `build.py`, `patches.py`) and Unicorn difftest (`difftest.py`) |
| `host/` | C host runtime: Win32, D3D8 -> WGSL, DSound, DInput, files, widescreen, cheats, co-op, and fast paths |
| `web/` | Browser shell: WebGPU + WebGL 2 fallback, AudioWorklet, OPFS saves, launcher, touch HUD, gamepad, co-op |
| [rea/map/](rea/map/) | Reverse-engineering notes by subsystem and chapter (addresses, structures, engine quirks) |
| [docs/coop.md](docs/coop.md) | 2-player online co-op design, sync model, and relay setup ([open items](docs/coop_open.md)) |
| [docs/debug.md](docs/debug.md) | In-page debug panel (`?debug=1`) and `RN_*` environment switches |
| [docs/hosting.md](docs/hosting.md) | Self-hosting a static build (required headers, R2 passes, Cloudflare rules) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to run checks locally, poke around, and open issues or PRs ([AGENTS.md](AGENTS.md) for coding agents) |
| [HANDOFF.md](HANDOFF.md) | Short log of current live state and what is in flight |

## Good to know

- **Browsers:** Tested on Chrome and Safari (desktop and phone). Firefox often works too, it just is not actively tested.
- **Saves:** Stored locally in your browser's OPFS, so they do not roam between browsers or devices.
- **Co-op:** Playable across the campaign, though a few edges remain (for example, client-shot barrels and explosions against host-only actors are still local to the client). See [docs/coop_open.md](docs/coop_open.md).

## License and notice

The code in this repository (recompiler, `host/`, `web/`, and tools) is MIT licensed; see [LICENSE](LICENSE). It does not include any part of Max Payne: the game's binaries and data belong to their respective owners and you need your own copy to build or self-host.

This is a fan project for research and preservation, not affiliated with or endorsed by Remedy Entertainment, Rockstar Games, or Take-Two Interactive. Max Payne is their trademark. See [web/notice.html](web/notice.html).
