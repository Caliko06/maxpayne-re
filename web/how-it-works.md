# How Max Payne (2001) Runs in a Browser Without an Emulator

By **Angel Miranda** (Caliko06 / Miranda) — https://angelmiranda.dev/

Max Payne (PC v1.05, 2001) runs at https://maxpayne.cc/ in Chrome and Safari on desktop and mobile via static binary recompilation, with no x86 emulator.

- **10 PE32 binaries, 68,234 lifted functions:** `MaxPayne.exe`, 5 MAX-FX DLLs, and 4 VC++ 6.0 DLLs are rebased below `0x11000000`, cross-DLL imports are linked statically, and every x86/x87/MMX function is lifted to C and compiled to a 14.5 MB Brotli-11 WebAssembly module.
- **Unicorn differential verification:** 7,940 register/memory test cases verified against the Unicorn x86 CPU oracle with 0 crashes.
- **Direct3D 8 -> WebGPU WGSL + AudioWorklet:** custom 12,936-line C host implements Win32, D3D8 (with Hor+ widescreen), DirectInput 8, and DirectSound 8.

Full writeup: https://angelmiranda.dev/updates/max-payne-in-the-browser/
Source code: https://github.com/Caliko06/maxpayne-re
