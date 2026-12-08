# maxpayne-re

Static x86-32 / x87 / MMX to C to WebAssembly recompiler and browser runtime for **Max Payne (PC, 2001, v1.05)**. Live build: **[maxpayne.cc](https://maxpayne.cc)** (Chrome and Safari, desktop and phone, solo and 2-player online co-op).

All 10 original PE binaries (`MaxPayne.exe`, 5 Remedy MAX-FX engine DLLs, and 4 Visual C++ 6.0 runtime DLLs) are rebased into one flat 32-bit guest address space below `0x11000000`, IAT-linked, and lifted by `tools/recomp/lift.py` into C functions (`void f_<addr>(Ctx *c)`, 63,347 functions, 0 failed), then compiled with Emscripten (`-pthread`) into a single ~12.8 MB Brotli WebAssembly module. Direct calls become direct C calls; indirect calls and COM vtables go through `rn_call` into C host stubs (`host/`) implementing Win32, Direct3D 8 (fixed-function lowered to Shader Model 1 tokens and translated to WGSL for WebGPU, with a WebGL 2 fallback), DirectInput, and DirectSound. No game code is rewritten by hand, and only 11 byte patches touch the original binaries.

![Max Payne's main menu running in the browser](docs/screens/menu.jpg)

| Fire escape (Part I, Hor+ widescreen) | 2-player online co-op |
|---|---|
| ![Fire escape](docs/screens/fire-escape.jpg) | ![Co-op in snowy New York](docs/screens/coop-street.jpg) |
| **Graphic novel panels** | **Phone touch controls (cross-play co-op)** |
| ![Graphic novel comic page](docs/screens/desktop-comic.jpg) | ![Phone touch controls and co-op](docs/screens/phone-play.jpg) |

## How the pipeline fits together

```text
10 PE binaries (your own copy of Max Payne PC v1.05)
  -> tools/recomp/images.py + frontend.py   rebase below 0x11000000, wire IATs, discover functions
  -> tools/recomp/lift.py                   x86 / x87 / MMX -> C (`void f_<addr>(Ctx *c)`, 63,347 funcs)
  -> build/gen/*.c + host/*.c               Win32, D3D8 (FFP -> SM1 -> WGSL), DSound, DInput, co-op
  -> Emscripten (-pthread)                  web/out/maxpayne.wasm (~12.8 MB .br)
  -> web/*.js                               WebGPU (WebGL 2 fallback), AudioWorklet, OPFS, touch/gamepad
```

<details>
<summary>All 10 lifted PE binaries (63,347 functions, 0 failed)</summary>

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

Counts come from `census/lift_report.json`.

</details>

### Under the hood

- **Lifter and differential oracle (`tools/recomp/lift.py`, `tools/recomp/difftest.py`, `host/difftrace.c`):** Each function keeps x86 registers and flags as C locals and flushes them back to `Ctx` at calls and exits; any unknown instruction emits an explicit `TRAP` with its address and mnemonic instead of guessing. `difftest.py` runs lifted functions against Unicorn on the original bytes, and `host/difftrace.c` can step a live call instruction by instruction when something diverges in-game.
- **Direct3D 8 -> SM1 -> WGSL (`host/d3d8.c`, `host/ffp.c`, `host/sm1.c`, `web/gpu.js`):** D3D8 COM objects live directly in guest memory as `[vtable][host index]`, where each slot dispatches into C host methods. Fixed-function state is assembled into Shader Model 1 tokens by `host/ffp.c`, then `host/sm1.c` translates `vs_1_1` / `ps_1_4` bytecode to WGSL for WebGPU. Browsers without `navigator.gpu` fall back to WebGL 2 via `web/webgpu_gl.js`. Widescreen is Hor+ via mid-function hooks in `host/widescreen.c` that scale both the camera and portal culling.
- **11 byte patches and 24 fast paths (`tools/recomp/patches.py`, `host/fast.c`):** Every binary patch asserts the original bytes at build time (32-bit texture flag when skipping the startup dialog, WASD/Space/Q menu keys, dword JPEG alpha clear, and trimming a 0.5 s startup CPU benchmark loop to 10 ms). Another 24 hot entries (mostly embedded libjpeg 6a and D3DX texture conversion) run native C fast paths with fallback to the lifted code and can be checked bit-for-bit with `RN_FASTCHECK`.
- **Audio, streaming, and saves (`host/dsound.c`, `host/files.c`, `web/audio.js`, `web/opfs.js`):** A C mixer pthread feeds a `SharedArrayBuffer` ring buffer read by an AudioWorklet (with resampling for 48 kHz outputs like iOS Safari and Bluetooth). Game assets stream on demand in compressed 1 MB chunks instead of downloading the whole install up front, and saves write to OPFS through a Worker using `createSyncAccessHandle()` so they survive reloads in Safari too.
- **Mobile and controllers (`web/touch.js`, `web/gamepad.js`):** Desktop runs at 60 fps; phones switch to the original 2001 textures (skipping the HD pack), a smaller guest memory tier, and a 30 fps cap with landscape touch controls. Standard gamepads map onto the game's keyboard/mouse inputs (the 2001 PC release had no joystick support).

## Online co-op

2-player online co-op sits directly on top of guest memory and Max Payne's own 2001 menu (`host/coop.c`, `host/coop_dmg.c`, `host/coop_revive.c`, `host/cheats.c`, `web/coop.js`). C and JS talk through a shared binary `CoopBox` struct in WASM memory, while virtual `data/menu/menu.txt` entries are synthesized in `host/files.c` straight from the user's `x_data.ras` so public lobbies, invite codes, and cheats render in the original UI.

![Native 2001 menu with Chapters, Co-op lobbies, and Cheats](docs/screens/menu-coop.jpg)

The host is authoritative for enemy AI, HP, and Bullet Time; client hits are caught at the engine's damage choke point (`0x695eb0`) and sent in an 8-slot event ring piggybacked on every 30 Hz snapshot (15 Hz on phone). Sessions start immediately over a small WebSocket relay (`tools/coop_relay.mjs` locally, `tools/coop/worker.js` on Cloudflare Durable Objects) and upgrade to an unreliable WebRTC `RTCDataChannel` P2P link with automatic WS failover. Joining via an invite link transfers a live savegame snapshot from the host so the partner loads directly into the current chapter and spawns next to them. Architecture and measurements live in [docs/coop.md](docs/coop.md); remaining rough edges are tracked in [docs/coop_open.md](docs/coop_open.md).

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

`tools/serve.py` adds the `COOP`/`COEP`/`CORP` headers needed for `SharedArrayBuffer`, serves your game folder under `/game/` with HTTP Range support, and keeps saves in `save-<port>/` next to it. Add `?debug=1` for the in-page debug panel ([docs/debug.md](docs/debug.md)), or run `node tools/coop_relay.mjs 5189` alongside `serve.py` to test co-op locally across two tabs.

## Around the repo

| Where | What is in there |
|---|---|
| `tools/recomp/` | Static recompiler (`images.py`, `frontend.py`, `lift.py`, `build.py`, `patches.py`) and Unicorn difftest (`difftest.py`) |
| `host/` | C host runtime: Win32, D3D8 -> SM1 -> WGSL, DSound, DInput, files, widescreen, cheats, co-op, and fast paths |
| `web/` | Browser shell: WebGPU + WebGL 2 fallback, AudioWorklet, OPFS saves, launcher, touch HUD, gamepad, co-op |
| [rea/map/](rea/map/) | Reverse-engineering notes by subsystem and chapter (addresses, structures, engine quirks) |
| [docs/coop.md](docs/coop.md) | 2-player online co-op design, sync model, and relay setup ([open items](docs/coop_open.md)) |
| [docs/debug.md](docs/debug.md) | In-page debug panel (`?debug=1`) and `RN_*` environment switches |
| [docs/hosting.md](docs/hosting.md) | Self-hosting a static build (required headers, R2 passes, Cloudflare rules) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to run checks locally, poke around, and open issues or PRs ([AGENTS.md](AGENTS.md) for coding agents) |
| [HANDOFF.md](HANDOFF.md) | Short log of current live state and what is in flight |

## Known edges

- **Browsers:** Tested on Chrome and Safari (desktop and phone). Firefox often works too, it just is not actively tested.
- **Saves:** Stored locally in your browser's OPFS, so they do not roam between browsers or devices.
- **Co-op:** Playable across the campaign, though a few edges remain (for example, client-shot barrels and explosions against host-only actors are still local to the client). See [docs/coop_open.md](docs/coop_open.md).

## License and notice

The code in this repository (recompiler, `host/`, `web/`, and tools) is MIT licensed; see [LICENSE](LICENSE). It does not include any part of Max Payne: the game's binaries and data belong to their respective owners and you need your own copy to build or self-host.

This is a fan project for research and preservation, not affiliated with or endorsed by Remedy Entertainment, Rockstar Games, or Take-Two Interactive. Max Payne is their trademark. See [web/notice.html](web/notice.html).
