# Co-op: open items (2026-12-06)

For the next agent who works on online co-op. This is a work list of leads, not the truth. Each item says what is known, how
it is known (FACT = line read or log seen, INFERENCE = reasoned, UNKNOWN = not checked) and the fastest check that settles it.
Re-read the cited line before you change anything: the code moves. If an item is wrong, delete it and say why in the commit.
If you see a better fix than the one suggested, take it. Large wins count more than tidy ones.

Sources: a blind read-only audit by an outside model (Gemini via `agy`, 24 findings, local report
`out/audit_coop_2026-12-06/gemini_judge.md`), verified line by line; live and local 2-browser runs. Fixed already:
76cc530 (chapter follow retry), 6b3507d (relay text filter, level-name check, stale socket, packet sequence, downed guard,
god mode and input restore, enemy y after teleport, Co-op button only on the main menu, invite paste, difficulty sync),
and the 2026-12-06 root-redesign commit (snapshot-then-publish TX seqlock #13, alive-first + death-tombstone + round-robin
enemy wire + client 600-frame release #1, P2 overkill + partner HP mirror #2, client BT hold + refusal backoff #3,
explicit `LINK_STATE` FSM + `levelEpoch` same-level reload #4 + comic skip #5, difficulty-scaled HUD HP bar #8,
`coop_dmg_begin` sp unwind + victim check #9, DO WebSocket attachment `left` + 15s alarm / 30s stale eviction + keepalive
ping #10/#11, centralized `span_ok`/`get8`/`put8` guest bounds #14, clamped/reset RTT #15, guarded `send()` #16).

## 0. Live
- `maxpayne.cc` carries `092a81c` (site R2 `page,engine` + Worker `maxpayne-coop` deployed 2026-12-07 with `COOP` + `LOBBIES` DO bindings; `verify-live --compare-dist` PASS `wasm=3f558b3134aa`, `RN_V=38e254e0b4`, live menu boot + live `part1_level1` webgates PASS).
- Still not seen against live `092a81c`: a live 2-browser Strangers drop-in run or 12-scenario chaos run (`aecced8` passed 12/12 earlier).

## 0b. Chaos run 2026-12-07 (two headless peers, 12 user scenarios; script and shots in out/coop_chaos_20261207/)
- The GM+0xb4 pulse fix (`web/coop.js` `updateHostLevelEpoch`, dropping per-frame `stf(p2 + 0x76, -500)` park on waiting peers) shipped in `aecced8`: live score moved from 9/12 (`c5295a1`) to 12/12 (`aecced8`).
- A client whose host drops unexpectedly waits 60 s (`?coop_host_gone_ms=`), then falls back cleanly to Solo (whereas explicit Host `End Co-op` closes with `4006 host_ended` and reloads Solo immediately).
- Open, FACT: `p2Hits` stayed 0 on both runs while the client fired 36-52 shots with `@aim` at the nearest foe
  (part1_level3, part3_level4). UNKNOWN whether the aim had line of sight or client damage is not counted.
- Who writes GM+0xb4=2 on the host when the client reconnects or respawns: UNKNOWN (setter 0x44be30, rea/map/ai.md).

## 0c. Strangers lobby (`c283b63`..`092a81c`, deployed to `maxpayne.cc` & `maxpayne-coop`)
- **Verified**:
  - `python3 tools/check_contracts.py --strict-fresh` PASS (`0` warnings) + `node tools/check_coop.mjs` PASS (`25/25` MenuBridge + `11/11` MCMD).
  - Air M5 `RN_BR=11` build: `tools/coop_e2e.mjs` (`part1_level1` desktop pair) PASS (`errP50 0.04m`, `lostEvents 0`).
  - Air M5 `RN_BR=0` pre-commit: `tools/coop_menu_e2e.mjs` 5/5 Desktop + Phone (`844x390` & `667x375`) PASS (public-by-default host, 0 gameplay overlays in `mode === 3`, manual `4003` kick + `4005` cid ban, voluntary leave, `Quick Join`, `F3` God Mode, `4006` immediate host end).
  - Live `https://maxpayne.cc` post-upload: `verify-live --compare-dist` PASS + live menu + live `part1_level1` webgates PASS.
- **NOT verified yet on `092a81c` / live**:
  - Live 2-browser Strangers run (`tools/coop_menu_e2e.mjs`) and chaos run against `https://maxpayne.cc`.
  - Combined `tools/coop_e2e.mjs --mobile`, `--revive`, and `--dmg all` re-run on top of Wave 2 `web/coop.js` changes.
  - Real iPhone Safari / Android Chrome Strangers drop-in and Safari co-op.

## 1. Gameplay correctness (still open / needs live play)
| # | Item | Status | Check / fix idea |
|---|---|---|---|
| 1 | Enemy wire cap (>16 on 21/23 AI levels; >48 on P3L4=54) | FIXED in C (`host/coop.c` `select_wire` + `enemy_freeze` + `0x642ed0` 60 fps smoothing); live P3L4 passed (`en=48`, `drop=0`, `0 ms` P2P); specific kill of enemy #49-54 UNKNOWN | Verified Desktop↔Phone (`--mobile`, 29 enemies) and `part3_level4` (54 enemies, `errP50=4.4 cm`); still verify killing an off-cap enemy #49-54 in live play. |
| 6 | Revive (hold Use within 1.5 m, host/coop_revive.c) and 30 s respawn | VERIFIED in Air M5 `--revive` E2E (down + held-Use revive + 30.6 s respawn + `both_down` retail reload + 3D `REVIVE · HOLD USE` beacon); real human play UNKNOWN | Play one human session in `part1_level1` where a player goes down in combat. |
| 7 | Whole campaign in co-op: only the prologue start and local chapter follows were played. A client-shot barrel and client explosions on host-only actors are local to the client (docs/coop.md "Still open"). | UNKNOWN | The in-engine bot (mp-bot branch, census r4: 4/25 real exits) could drive both peers through every chapter. |
| 17 | `--dmg bullet` friendly-fire occlusion in `tools/coop_dmg_scene.mjs` | FIXED (`clearLane()` steps Host >=1.8 m clear; verified Air M5 `--dmg bullet` PASS: `clientCommits=4, hostApplied=1, hostNative=0`) | Delete once `--dmg all` (`bullet`+`melee`+`grenade`) passes in one combined run. |

## 2. Robustness (still open)
| # | Item | Status | Check / fix idea |
|---|---|---|---|
| 12 | The audit claimed 3 peers can be admitted by concurrent joins (worker.js fetch). Rejected: the awaits there are storage-only, and Durable Object input gates hold other events during storage operations. | INFERENCE from Cloudflare's documented input gates, not tested | Test with 3 simultaneous joins against `wrangler dev` if it matters. |

## 3. Agent-facing confusion (remaining)
- `COOP_PROOF` and `COOP_REVIVE` log lines still print without an RN_* switch because `tools/coop_e2e.mjs` greps them; move
  them behind one switch together with the harness when convenient.
- `p1_vel`/`peer_vel` travel in every packet and are never read on receive.

## 4. Around co-op
- Generated `a_cheats.ras` edge-cache hazard: RESOLVED (2026-12-07). `host/files.c` synthesizes virtual `data/menu/menu.txt` directly from the user's `x_data.ras` in memory (`build/gen/menu_patch.inc`), and `a_cheats.ras` is no longer generated or listed by `serve.py`/`build_public.py`.
- Real phones (iPhone Safari, Android Chrome) never joined a room. Safari never ran co-op.
- Desktop `#menupad` touch arrow bar: RESOLVED (2026-12-07) — `web/input.js` skips `#menupad` on desktop.
