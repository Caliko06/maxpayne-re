# Contributing

Pull requests, bug reports, reverse-engineering notes, and random browser/device fixes are all welcome. Keep things simple and grounded in what actually runs.

## Good places to help

- **Browser or device quirks:** Safari, mobile touch ergonomics, gamepad edge cases, WebGL 2 fallback bugs, audio glitches.
- **Co-op rough edges:** anything listed in [docs/coop_open.md](docs/coop_open.md) or weird desyncs you run into in two-player play.
- **Rendering, audio, or performance:** D3D8 fixed-function / Shader Model 1.x translation (`host/d3d8.c`, `host/ffp.c`, `host/sm1.c`), mixer issues (`host/dsound.c`), or hot guest paths that can be sped up cleanly.
- **Reverse-engineering notes:** if you trace a bug back to an address in the original binaries, jot down what you found in the matching file under [rea/map/](rea/map/).

## Ground rules

- **Never commit game files.** No `.exe`, `.dll`, `.ras`, saves, extracted textures/audio, or anything derived from a Max Payne install.
- **No personal data or secrets.** The repo checks for home paths, private IPs, and tokens automatically (`tools/check_contracts.py --only opsec`).
- **Keep patches to original bytes rare and explicit.** Changes to original game code/data go through `tools/recomp/patches.py` with the address, original bytes, and reason.
- **Avoid editing `host/*.h` unless you really need to:** touching a host header forces every lifted WASM object file to recompile.

## Running checks locally

You can run the contract and unit checks without owning a copy of the game:

```bash
python3 tools/check_contracts.py --only telemetry,assets,editions,coop,pool,publish,hygiene,opsec,docs
node tools/check_coop.mjs
node tools/crash/test_worker.mjs
```

To build and test the actual game, follow [Build it yourself](README.md#build-it-yourself) with your own PC v1.05 copy.

- Use the native build (`.venv/bin/python tools/recomp/build.py native`) for fast local iteration; it rebuilds in a few seconds.
- Use `RN_BR=0` for dev web builds (Brotli q11 takes a couple of minutes and is only needed for release packages).
- If you touch the lifter (`tools/recomp/lift.py`, `host/rt.h`, `host/fast.c`, `tools/recomp/patches.py`), run `tools/recomp/difftest.py` on the affected functions before a game run.
- Open `http://127.0.0.1:5181/?debug=1` for the in-page level picker, cheats, live log, and `RN_*` knobs ([docs/debug.md](docs/debug.md)).

## Optional pre-commit hook

If you plan to make several commits, enable the repo hook once per clone so opsec and doc-link checks run before each commit:

```bash
git config core.hooksPath tools/githooks
```

If you are using a coding agent on this repo, [AGENTS.md](AGENTS.md) has the detailed build contracts and test matrix.
