# Max Payne in the browser

**Play it: [maxpayne.cc](https://maxpayne.cc)**. The original Max Payne (PC, 2001) in Chrome or Safari, on desktop or phone.
No download, no install, no emulator: the page opens straight into the game's own main menu. Full story with the
graphic-novel panels, bullet time, shootdodge, painkillers, music and voices, and saves that survive a page reload.

![The game's own main menu, in the browser](docs/screens/menu.jpg)

| Part I: the fire escape | Part III: the garage |
|---|---|
| ![Fire escape](docs/screens/fire-escape.jpg) | ![Garage](docs/screens/garage.jpg) |
| **Part III: the warehouse** | **Desktop: a comic page** |
| ![Warehouse](docs/screens/warehouse.jpg) | ![Comic page](docs/screens/desktop-comic.jpg) |

![Phone: a level with the touch controls](docs/screens/phone-play.jpg)

## How it works

The 10 PE binaries of the game (`MaxPayne.exe`, 5 Remedy MAX-FX engine DLLs, 4 Visual C++ 6.0 runtime DLLs) are
statically recompiled from x86/x87/MMX to C and built with Emscripten into one WebAssembly module (about 14 MB with
Brotli). `host/` (C) and `web/` (JS/HTML) stand in for Windows, Direct3D 8, DirectInput 8 and DirectSound 8.
No game code is rewritten by hand: the original machine code is translated, and the host answers its OS calls.

```text
10 PE binaries (your own copy of the game)
  -> tools/recomp/images.py + frontend.py   rebase below 0x11000000, link the IATs, find every function
  -> tools/recomp/lift.py                   x86 / x87 / MMX -> C
  -> build/gen/*.c + host/*.c               Win32, D3D8 (fixed function + SM1 -> WGSL), DSound, DInput, files
  -> Emscripten (-pthread)                  web/out/maxpayne.wasm
  -> web/*.js                               WebGPU, AudioWorklet, OPFS saves, touch controls
```

| PE image | Rebased base | Role | Lifted functions |
|---|---|---|---:|
| `MaxPayne.exe` | `0x00400000` | Game logic, AI, levels, comics, menus | 45,048 |
| `MFC42.DLL` | `0x10600000` | VC++ 6.0 MFC runtime | 10,439 |
| `MSVCP60.DLL` | `0x10900000` | VC++ 6.0 C++ library | 3,453 |
| `e2mfc.dll` | `0x10100000` | MAX-FX scene graph, portals, camera | 2,780 |
| `e2_d3d8_driver_mfc.dll` | `0x10400000` | Direct3D 8 render driver + D3DX | 1,897 |
| `rlmfc.dll` | `0x10000000` | Remedy math, memory, RAS archives | 1,653 |
| `MSVCRT.DLL` | `0x10800000` | C runtime | 1,411 |
| `MSVCIRT.DLL` | `0x10a00000` | Old iostream runtime | 577 |
| `sndmfc.dll` | `0x10300000` | 3D sound, voices, music | 566 |
| `grphmfc.dll` | `0x10200000` | Textures, embedded libjpeg 6a | 410 |
| **Total** | | | **68,234** |

Counts from `census/lift_report.json`.

Highlights:
- **Differential oracle:** `tools/recomp/difftest.py` runs lifted functions against Unicorn on the original bytes;
  `host/difftrace.c` diffs one live call instruction by instruction.
- **D3D8 on WebGPU:** `host/d3d8.c`, `host/ffp.c`, `host/sm1.c` (fixed-function pipeline, Shader Model 1.x -> WGSL).
- **Sound:** `host/dsound.c` mixes on a thread into a `SharedArrayBuffer` ring that `web/audio.js` plays in an AudioWorklet.
- **Few patches, all checked:** every change to original bytes is one entry in `tools/recomp/patches.py` with its reason;
  the build asserts the original bytes first. Widescreen is Hor+ (`host/widescreen.c`).
- **Phones:** a phone plays the original 2001 textures (no HD pack), with a low-memory profile and a 30 fps cap.
- **Saves:** `web/opfs.js` writes saves through a Worker with `createSyncAccessHandle()`, so they survive a reload in Safari too.

## Build it yourself

You need your own copy of **Max Payne (PC) v1.05**. No game file is in this repository, and none ever goes in it.
`build/img/MaxPayne.exe` must have md5 `cda1650af370e50f12e500831a834783` after step 2.

Tools: macOS or Linux, Python 3.13+, Node 22+, [Emscripten](https://emscripten.org) 7.0.1 and the `brotli` CLI for the web build, Chrome
for the headless checks.

```bash
# 1. Python and Node dependencies
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
npm install playwright@1.65.2          # headless checks (tools/webgate.mjs, tools/sweep.mjs)

# 2. Rebase the game's binaries into build/img
.venv/bin/python tools/recomp/images.py <game dir>

# 3. Find the functions of every image (writes census/fn/<image>_functions.tsv)
.venv/bin/python - <<'PY'
import json, subprocess
for n, i in json.load(open('census/images.json'))['images'].items():
    subprocess.run(['.venv/bin/python', 'tools/recomp/frontend.py', i['image'], f'census/fn/{n}.json'], check=True)
PY

# 4. Build
.venv/bin/python tools/recomp/build.py native   # native bench build (build/maxpayne), the oracle
RN_BR=0 .venv/bin/python tools/recomp/build.py web   # browser build; RN_BR=11 adds Brotli for a release

# 5. Play
python3 tools/serve.py <game dir> 5181          # then open http://127.0.0.1:5181/
```

`serve.py` sends the COOP/COEP headers the page needs (shared memory), serves your game folder under `/game/` with
Range, and keeps saves in `save-<port>/` next to the game folder. Use another port with an empty save folder for tests.

Check the page headless: `node tools/webgate.mjs http://127.0.0.1:5186/ 120 build/webgate.png` (exits 1 on a gate line).

## Docs

| Need | Where |
|---|---|
| Rules for contributors and coding agents | [AGENTS.md](AGENTS.md) |
| Debug panel and the `RN_*` switches | [docs/debug.md](docs/debug.md) |
| Hosting your own copy (static files + three headers) | [docs/hosting.md](docs/hosting.md) |
| Reverse-engineering notes per subsystem (addresses and decisions) | [rea/map/](rea/map/) |
| The post-ship audit | [docs/forensic_reconciliation_book.md](docs/forensic_reconciliation_book.md) |
| Current state | [HANDOFF.md](HANDOFF.md) |

## License

The code in this repository (recompiler, `host/`, `web/`, tools) is MIT, see [LICENSE](LICENSE). It covers none of
the game: Max Payne's binaries and data are not here and stay under their owners' terms; you need your own copy.

## Notice

A fan project for research and preservation. Not affiliated with or endorsed by Remedy Entertainment, Rockstar Games
or Take-Two Interactive. Max Payne is their trademark. See `web/notice.html`.
