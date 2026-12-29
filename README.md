# maxpayne-re

Static x86-32 / x87 / MMX to WebAssembly recompiler and browser runtime for **Max Payne (PC, 2001, v1.05)**. Live build: **[maxpayne.cc](https://maxpayne.cc)** (Chrome and Safari, desktop and phone, 12 languages, solo and 2-player online co-op).

All 10 original PE binaries (`MaxPayne.exe`, 5 Remedy MAX-FX engine DLLs, and 4 Visual C++ 6.0 runtime DLLs) are rebased into one flat 32-bit guest address space below `0x11000000`, IAT-linked, and lifted straight from x86/x87/MMX to WebAssembly objects by `tools/recomp/x2w_rs` (63,347 functions, 0 failed), folded with parametric ICF, and split into a **2.3 MB Brotli** boot engine plus a **1.5 MB Brotli** deferred module streamed after the first frame. Direct calls become direct WASM calls; indirect calls and COM vtables dispatch through `rn_call` into C host stubs (`host/`) implementing Win32, Direct3D 8 (data-driven Uber-FFP shaders on WebGPU, WebGL 2, and a CPU software fallback), DirectInput, and non-blocking async DirectSound. No game code is rewritten by hand, and only 11 byte patches touch the original binaries.

![Max Payne's main menu running in the browser](docs/screens/menu.jpg)

| Fire escape (Part I, Hor+ widescreen) | 2-player online co-op |
|---|---|
| ![Fire escape](docs/screens/fire-escape.jpg) | ![Co-op in snowy New York](docs/screens/coop-street.jpg) |
| **Graphic novel panels** | **Phone touch controls (cross-play co-op)** |
| ![Graphic novel comic page](docs/screens/desktop-comic.jpg) | ![Phone touch controls and co-op](docs/screens/phone-play.jpg) |

## Measured breakthroughs (December 2026)

Every figure below comes from headless Playwright/WebKit/Chrome runs, `tools/lab/` fault harnesses, or build output in this repository.

| Subsystem | Before | After | Measured impact |
|---|---:|---:|---|
| **WebAssembly wire size** (`x2w_rs` + Super-ICF v2 + split) | ~12.8 MB `.br` (single module) | **2.3 MB** boot + **1.5 MB** deferred `.br` | **3.4× smaller** total wire; **5.6× smaller** before first frame |
| **Fixed guest base** (`0x02000000`, dropped `--dyn-base`) | Dynamic base global load + add per mem op | Compile-time constant base + generalized ICF | **−1.81M** WASM instructions across ~906k mem ops (**−22.8%** raw `.o`) |
| **Host static data & dispatch** (demand-paged tables) | Dense static D3D8/Win32 arrays | Packed bitsets + demand-paged tables | **−92.0%** static DATA, **−39.6%** `call_host`, **−20.0%** `rn_call` |
| **D3D8 Uber-FFP shaders** (`host/ffp.c`, WebGPU + WebGL 2) | 510 pipelines / 4,241 KB WGSL + `pipes.json` | **13–20 pipelines** / **55–75 KB** WGSL | **25–39× fewer** pipelines, **56–77× less** WGSL, zero warm-up wait |
| **Async DirectSound streaming** (`host/dsound.c`, `host/files.c`) | 4 s `x_music.ras` stall froze picture **5.0–5.3 s** | Lock..Unlock 16 ms miss cap + PCM silence + 3 ms fade-in | **0 ms** stall (`pauses > 250 ms = 0` under +4 s network delay) |
| **Combat simulation & input** (native `0x649300` + 60 steps/s) | 30 steps/s, 52 ms key / 61 ms shot delay | **60 steps/s** on desktop, **33 ms** key / **34 ms** shot | **−26–31%** game-thread instructions with 8 enemies; **−37–44%** latency |
| **New Game & level streaming** (Skip + next-level prefetch) | 175.6 s New Game; 23.5 s next level @ 20 Mbit/s | **22.7 s** New Game (**3.2 s** opening ride); **7.2 s** next level | **7.7× faster** to first control; **3.3× faster** chapter transitions |
| **Mobile & TBDR rendering** (memoryless MSAA + time-sliced upload) | Blurry/aliased mobile output; 185–252 ms upload spikes | Single-pass **4× MSAA** (`storeOp: 'discard'`), trilinear + **8× aniso**, ≤1.8 ms slices | Crisp edges on phones without TBDR tile writeback; zero menu flicker |

## Browser & device matrix

| Environment | Engine build | Renderer | Notes |
|---|---|---|---|
| **Desktop Chrome / Edge / Safari 16.4+** | Split SIMD (`maxpayne.wasm` + `deferred`) | WebGPU (auto WebGL 2 failover on device loss) | Up to 60 game steps/s, Hor+ widescreen, GPU HW-T&L skinning, gamepads |
| **iPhone / iPad (iOS Safari) & Android** | Split SIMD (or `lite` without SAB) | WebGL 2 (4× memoryless TBDR MSAA, 8× aniso) | Touch HUD, `audioSession = 'playback'` silent-switch unlock, Safari hop |
| **Older CPUs / Safari 15 (no WASM SIMD)** | `scalar/` twin (`106 + 22` SIMD ops lowered) | WebGPU / WebGL 2 | Automatically selected at boot when SIMD feature probe fails |
| **In-app browsers / WebViews (no SAB)** | `lite/` single-module (`3.4 MB .br`) | WebGL 2 | Boots without `SharedArrayBuffer` / COOP-COEP threads |
| **No GPU / broken driver / VM** | Split or `scalar/` | CPU software rasterizer (`web/soft.js`) | Runs on ≥2 CPU cores when hardware WebGPU and WebGL 2 are unavailable |

## How the pipeline fits together

```text
10 PE binaries (your own copy of Max Payne PC v1.05)
  -> tools/recomp/images.py + frontend.py   rebase below 0x11000000, wire IATs, discover functions
  -> web: tools/recomp/x2w_rs               x86 / x87 / MMX -> wasm objects at fixed 0x02000000 base (~700 funcs via lift.py)
     native: tools/recomp/lift.py           x86 / x87 / MMX -> C (`void f_<addr>(Ctx *c)`, 63,347 funcs)
  -> host/*.c                               Win32, D3D8 (Uber-FFP + SM1 fallback), async DSound, DInput, co-op
  -> Emscripten (-pthread), Super-ICF v2,   web/out/maxpayne.wasm (2.3 MB .br) + deferred (1.5 MB .br)
     split + scalar lowering                + scalar/ no-SIMD twins + lite/ non-SAB engine (3.4 MB .br)
  -> web/*.js                               WebGPU / WebGL 2 / CPU soft.js, AudioWorklet, OPFS, 12 languages, touch/gamepad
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

- **Lifter and differential oracle (`tools/recomp/lift.py`, `tools/recomp/difftest.py`, `host/difftrace.c`):** Each function keeps x86 registers and flags as locals and flushes them back to `Ctx` at calls and exits; any unknown instruction emits an explicit `TRAP` with its address and mnemonic instead of guessing. `difftest.py` runs lifted functions against Unicorn on the original bytes, and `host/difftrace.c` can step a live call instruction by instruction when something diverges in-game.
- **Straight to wasm (`tools/recomp/x2w_build.py`, `tools/recomp/x2w_rs/`):** The web build compiles the x86 of all 10 images to wasm objects in Rust at a fixed `0x02000000` guest base, folds structurally identical functions with parametric Super-ICF v2 (`fold.rs`), lowers SIMD opcodes for legacy CPUs (`tools/recomp/scalar_wasm.mjs`), and splits cold functions into `maxpayne.deferred.wasm` (`web/split_loader.js`). `RN_DT_WASM=1 tools/recomp/difftest.py` checks the shipped wasm code itself against Unicorn.
- **Direct3D 8 Uber-FFP + SM1 -> WGSL (`host/d3d8.c`, `host/ffp.c`, `host/sm1.c`, `web/gpu.js`):** D3D8 COM objects live directly in guest memory as `[vtable][host index]`. Fixed-function draws run through data-driven Uber-FFP vertex/pixel shaders (~20 pipelines, ~75 KB WGSL total), falling back to `host/sm1.c` for programmable `vs_1_1` / `ps_1_4` bytecode. Browsers without `navigator.gpu` run through WebGL 2 (`web/webgpu_gl.js`) with live WebGPU → WebGL 2 device-loss failover, and devices with no working GPU fall back to a CPU rasterizer (`web/soft.js`). Widescreen is Hor+ via mid-function hooks in `host/widescreen.c`.
- **11 byte patches and native fast paths (`tools/recomp/patches.py`, `host/fast.c`):** Every binary patch asserts the original bytes at build time (32-bit texture flag, WASD/Space/Q menu keys, dword JPEG alpha clear, startup CPU benchmark trim). Hot paths—embedded libjpeg 6a, D3DX texture conversion, GPU HW-T&L indexed vertex skinning (`0x10414da6`), and the combat collider query (`0x649300`)—run native C with bit-exact `RN_FASTCHECK` verification.
- **Non-blocking audio, streaming, and saves (`host/dsound.c`, `host/files.c`, `web/audio.js`, `web/opfs.js`):** A C mixer pthread feeds a `SharedArrayBuffer` ring buffer read by an AudioWorklet (resampled for 48 kHz outputs like iOS Safari and Bluetooth, with `navigator.audioSession.type = 'playback'` unlock and a layout speaker toggle). Streaming audio inside `IDirectSoundBuffer::Lock..Unlock` prefetches the next 1 MB piece and caps cache-miss waits at 16 ms (returning format-correct PCM silence + 3 ms fade-in) so slow reads never stall rendering. Saves persist in OPFS via `createSyncAccessHandle()`.
- **12 languages (`tools/lang.tsv`, `tools/menu_lang.py`, `web/subs.js`):** In-game menu text, HUD font glyph strips, spoken subtitles, and page notices ship in English, Spanish, Portuguese, German, French, Italian, Dutch, Polish, Czech, Turkish, Russian, and Ukrainian.

## Online co-op

2-player online co-op sits directly on top of guest memory and Max Payne's own 2001 menu (`host/coop.c`, `host/coop_dmg.c`, `host/coop_revive.c`, `host/cheats.c`, `web/coop.js`). C and JS talk through a shared binary `CoopBox` struct in WASM memory, while virtual `data/menu/menu.txt` entries are synthesized in `host/files.c` straight from the user's `x_data.ras` so public lobbies, invite codes, and cheats render in the original UI.

![Native 2001 menu with Chapters, Co-op lobbies, and Cheats](docs/screens/menu-coop.jpg)

The host is authoritative for enemy AI, HP, and Bullet Time; client hits are caught at the engine's damage choke point (`0x695eb0`) and sent in an 8-slot event ring piggybacked on every 30 Hz snapshot (15 Hz on phone). Sessions start immediately over a small WebSocket relay (`tools/coop_relay.mjs` locally, `tools/coop/worker.js` on Cloudflare Durable Objects) and upgrade to an unreliable WebRTC `RTCDataChannel` P2P link with automatic WS failover, 16 KiB backpressure cap, and GPU-loss room recovery. Joining via an invite link transfers a live savegame snapshot from the host so the partner loads directly into the current chapter and spawns next to them. Architecture and measurements live in [docs/coop.md](docs/coop.md); remaining rough edges are tracked in [docs/coop_open.md](docs/coop_open.md).

## Build it yourself

You need your own copy of **Max Payne (PC) v1.05**. No game binaries or assets are in this repository. After step 2, `build/img/MaxPayne.exe` should have md5 `cda1650af370e50f12e500831a834783`.

What you need: macOS or Linux, Python 3.13+, Node 22+, [Emscripten](https://emscripten.org) (tested with 7.0.1), Rust (`cargo`) and the `brotli` CLI for web builds, plus Chrome if you want to run headless checks.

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
| `tools/recomp/` | Static recompiler (`images.py`, `frontend.py`, `x2w_rs/` for web, `lift.py` for native, `scalar_wasm.mjs`, `build.py`, `patches.py`) and Unicorn difftest (`difftest.py`) |
| `host/` | C host runtime: Win32, D3D8 (Uber-FFP + SM1 -> WGSL), async DSound, DInput, files, widescreen, cheats, co-op, and native fast paths |
| `web/` | Browser shell: WebGPU + WebGL 2 + CPU `soft.js`, AudioWorklet, OPFS saves, launcher, touch HUD, gamepad, 12-language menus/subtitles, co-op |
| [rea/map/](rea/map/) | Reverse-engineering notes by subsystem and chapter (addresses, structures, engine quirks) |
| [docs/coop.md](docs/coop.md) | 2-player online co-op design, sync model, and relay setup ([open items](docs/coop_open.md)) |
| [docs/debug.md](docs/debug.md) | In-page debug panel (`?debug=1`) and `RN_*` environment switches |
| [docs/hosting.md](docs/hosting.md) | Self-hosting a static build (required headers, R2 passes, Cloudflare rules) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to run checks locally, poke around, and open issues or PRs ([AGENTS.md](AGENTS.md) for coding agents) |
| [HANDOFF.md](HANDOFF.md) | Short log of current live state and what is in flight |

## Known edges

- **Browsers:** Tested on Chrome and Safari (desktop and phone). Firefox works too, though it is not actively tested in CI.
- **Saves:** Stored locally in your browser's OPFS, so they do not roam between browsers or devices.
- **Co-op:** Playable across the campaign, though a few edges remain (for example, client-shot barrels and explosions against host-only actors are still local to the client). See [docs/coop_open.md](docs/coop_open.md).

## License and notice

The code in this repository (recompiler, `host/`, `web/`, and tools) is MIT licensed; see [LICENSE](LICENSE). It does not include any part of Max Payne: the game's binaries and data belong to their respective owners and you need your own copy to build or self-host.

This is a fan project for research and preservation, not affiliated with or endorsed by Remedy Entertainment, Rockstar Games, or Take-Two Interactive. Max Payne is their trademark. See [web/notice.html](web/notice.html).
