# Max Payne (PC 2001) recompiled to WebAssembly
x86 game binaries -> C (tools/recomp) -> wasm; host/ and web/ stand in for Win32, D3D8, DInput and DSound. Build: README.md.
State and dropped directions: HANDOFF.md. Debug switches: docs/debug.md. Kept world and fast mode: docs/born.md. Maintainer setup: AGENTS.local.md (gitignored).
- Never push, upload, deploy or serve publicly without the owner's go. Game files, saves and personal data stay out of git.
- Heavy builds and browser sweeps run on the second machine through tools/air.sh. Chrome only headless and muted.
- Tests serve on their own port with an empty save dir, never the owner's port or saves.
- Once per clone: `git config core.hooksPath tools/githooks`. Before committing: `python3 tools/check_contracts.py`.
