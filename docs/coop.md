# Max Payne Online Co-op

Two-player online co-op built on top of the static x86->C->WASM recompile (`host/coop.c`, `host/coop_dmg.c`, `host/coop_presence.c`, `host/coop_revive.c`, `host/cheats.c`, `host/files.c`, `web/coop.js`, `tools/coop_relay.mjs`, `tools/coop/worker.js`), without touching `host/*.h`.

From a player's point of view it sits directly inside Max Payne's native 2001 menu: open a public game for drop-in play, or share an invite link (`?coop=CODE`) that transfers a live savegame snapshot so your partner loads straight into your chapter and spawns next to you. Desktop and phone players cross-play together, Bullet Time is shared, and a downed player can be revived by holding Use nearby (or automatically stands back up after 30 s).

## Architecture & Authority

```text
Browser A (Host)                                    Browser B (Client)
web/coop.js <-> CoopBox v3 (3700 B)                 web/coop.js <-> CoopBox v3 (3700 B)
     |  30 Hz binary K_STATE + 8-event ring              |  30 Hz binary K_STATE + 8-event ring
     +----------> tools/coop_relay.mjs (:5189) <---------+
                  (or tools/coop/worker.js on Cloudflare DO;
                   upgrades to direct WebRTC DataChannel P2P)
```

- **Host (`role=1`)**: Authoritative for enemy AI, enemy positions/HP/deaths, AI retargeting (`0x4f1eb0`), Bullet Time state, and `level` ownership. Cancels every hit its P2 avatar deals (`C+0x456` held around `0x695eb0`, host/coop.c `coop_hit_gate`: the Client's own game dealt that bullet, explosion or melee and reports it once via `EVT_ENEMY_DMG`). Emits `EVT_PEER_DMG` when an enemy's hit lands on Host's P2.
- **Client (`role=2`)**: Owns its own Max HP (`p1_hp`), follows Host's `level` via `MPFF.send`, marks local enemies nonreactive (`ai+0x57d=1`) and immortal (`enemy+0x454=1`, clearing immortality when Host reports death) while synced, unfreezes enemies immediately on disconnect/level-mismatch, and emits `EVT_ENEMY_DMG` + `EVT_BT_TOGGLE` in the 8-entry event ring.
- **Local (`RN_COOP=local`, `role=3`)**: Single-process native smoke mode (autonomous P2 bot + synthetic revive). Not used on the web.
- **Down/revive**: While a ready peer is connected, the local Max uses the retail `setHealth` immortal floor (`C+0x454`) to stop at 0.1 HP before `die()` sets `C+0x235`. DOWNED stays latched until a revive, the 30 s timed respawn (the downed player stands up at the partner's position with 25 HP; `RESPAWN_SECS` in `host/coop_revive.c`) or a both-down death, even if another engine system raises HP. The existing flags word carries `COOP_F_DOWNED=16`; the downed input vtable is routed through the co-op input table, which holds crouch and zeros movement/actions. A living peer revives by holding Use within 1.5 m in the same room. When both peers are down, each drops immortality and calls the retail `setHealth(0)` death path.
- **Persistent-Runtime Join-in-Progress & Compressed `K_SNAP`**: Joining a live chapter from inside an already-running runtime (native `Quick Join`, `Open Games`, or a typed code) stays in the same WASM runtime with **zero page reload**: `WELCOME` immediately starts warm `/level_hint.tsv` prefetch (`host/files.c` lock-free `_rn_prefetch_buf`/`_rn_prefetch_go` polled on the game thread by `files_prefetch_poll()` -> `pre_level_ex`) while `K_SNAPREQ` requests the host's live autosave. `K_SNAP` negotiates browser-native `deflate-raw` compression (`K_SNAPREQ[2]=1` / `K_SNAP[1]|=0x80`, backward-compatible with older peers), uses a 3 s host micro-cache (cleared on host death) + 2 s cooldown, pumps at `128 KiB / 4 ms`, and slides its deadline per received chunk. The received save is staged thread-safely in RAM (`host/files.c` `_rn_snap_buf` + `_rn_snap_stage(13)` freeing staging buffer -> `snap_apply_pending()` on the game thread, never written to OPFS) and loaded directly via `S_LoadGame(13)` (`host/jump.c` handles `S_LoadGame` from Menu, live play, or Graphic Novel via auto-comic-skip on `sys`; `web/ffwd.js` `chapterPick` covers `S_LoadGame`; `host/coop.c` re-arms `arrive_pending` on `new_level` or `join_hold`). Switching lobbies (`joinRoom`) cancels any in-flight `reloadSoloChapter` + `JumpBox` batch immediately instead of blocking behind it. Prefetch workers park on `pthread_cond_t pre_cv` (spawned once per session, zero `rnPool` churn), deduplicate 1 MB `/game-z/*.gz` pieces via `warm_mark` + `rnZw`, yield to `guest_reading`, and use `Module.rnZcap = 24` desktop / `8` phone; idle desktop Menus speculatively pre-warm the top open `[Playing]` lobby via `spec:<level>`.
- **Native Menu & Strangers Drop-in Lifecycle (`MenuBridge v3`, 1500 B)**: Solo boots offline with zero WebSocket connections and, while visible in Menu mode (`!document.hidden`), polls `/ws/lobbies` over HTTP at most once every 4 s (`1 s` minimum on explicit `Open Games` entry, immediate reset on `LEAVE`, and `quickJoin` refreshes when stale >1.5 s). Hosting defaults to **Public (`isPublic = true`)** on normal Solo boot (while `?coop=CODE` invite URLs remain private unless toggled ON). Everything co-op offers in the menu is a line of the game's own menu (`tools/ras.py` `menu_patch_pages`): Co-op (page 20) = 100 `Quick Join` / `Invite <CODE>` / `Game <CODE>`, 21 Open Games (110..115 rooms, 116 Refresh), 102 `Join by Code` / host with a partner `Kick Partner`, 101 `Host Game` / `End Co-op` / `Leave Game`, 103 Select Chapter, toggle 21 Ready, page 26 Host Options (toggles 20, 22, 23). The entry keeps its word; `host/cheats.c` `draw_note` puts the state beside it and beside the page's headline in the small hint font (`3 open`, `14 online`, `1/2`, `2/2 ready`). The page draws only captions: the code field and the invite link. Look at it: `node tools/menu_shot.mjs`. Virtual `data/menu/menu.txt` is synthesized in `host/files.c` from the user's `x_data.ras`, eliminating the `a_cheats.ras` edge-cache hazard.
- **Online count**: a visible page adds `?p=<random id, memory only>` to `GET /ws/lobbies` (menu polls, else one beat per 60 s); the answer's `online` = pages seen in the last 150 s, the player included. Shown from 2 up; a relay without the field shows nothing. Map + one storage key, one write per 5 s at most (`CoopDirectory.presence`).
- **Quick Join with no open game** opens the player's own public game (`quick: true`). Two quick rooms meet: the one with the newer `since` joins the older; rooms opened by hand or already in a chapter never move (`quickMeet` in `web/coop.js`). Proof with real pages: `node tools/online_shot.mjs`.
- **2-Game Split, Kick-Ban (`4005`) & Explicit Host End (`4006`)**: Manual `Kick Partner` (`reason: 'host'`) adds the partner's anonymous `cid` (`localStorage`-backed soft browser-storage deterrent, max 32 FIFO, mirrored in `sessionStorage` `mp.coop.banned`, not cryptographic identity enforcement) to that room epoch's ban list (`4005 banned`; AFK kicks do not ban) and immediately reopens the public room `1/2` in `/ws/lobbies`; Host stays in their current game with zero reload while Partner drops to Solo and cleanly reloads the same chapter (`gm_init` + loadout, no page reload). Voluntary Partner `Leave Game` likewise keeps Host uninterrupted (`1/2` reopened) and cleanly reloads Partner into Solo. Explicit Host `End Co-op` sends `host_end`, closes the room from `/ws/lobbies`, keeps Host in Solo uninterrupted, and closes Partner with `4006 host_ended` for an immediate Solo chapter reload (no 60 s wait).
- **AFK Auto-Kick (90 s default, Host-configurable)**: Only ticks when both peers are actively synced in live gameplay (`mode===3`, same chapter, not paused/comic/loading/downed). Warns P2 with a live graphic-novel countdown caption, then kicks with `4003 kicked_afk` (no `cid` ban) so P2 drops cleanly to Solo and the room immediately reopens `1/2` in `/ws/lobbies`.
- **Persistent Cheats & Real God Mode (`host/cheats.c`)**: `God Mode`, `All Weapons`, `Infinite Ammo`, `Bullet Time`, and `Walk Through Walls` persist across chapters but not across page reloads (a save that carried one loads without it), have no keys (menu or launcher only), show a fixed badge while on, support Individual (default) or Host `Share Cheats`, and keep personal God Mode (`rn_personal_god()`) separate from co-op revive's `C+0x454` floor so God Mode never enters Downed and releasing it never leaves a Solo player stuck immortal.
- **Zero-Bloat Remedy Noir HUD (`web/coop.js`)**: Over the menu, one page card in solo (`#coop-lobby`: players online, open games with JOIN, quick join, open, code; the OWNER wants it, 2026-12-24); a room's state is native lines. Live play shows only brief graphic-novel `#coop-cap` event captions (`#b2bdbb` comic paper), the miniature Remedy Partner Silhouette (`#coop-hp`) anchored in Max's 4:3 HUD space on desktop and bottom-center on phone (filling bottom-up in crimson with damage), and the 3D `#coop-wp` partner/revive waypoint. Zero desktop `#menupad`.
- **Presence extension (8 B)**: Appended after the enemy array in each `K_STATE`: shoot-dodge flag and current weapon animation id. Existing packet offsets stay fixed.
- **Transport (Hybrid WebRTC P2P UDP + WS Failover)**: Boots immediately over the WebSocket relay (0 ms wait), signals `rtc_offer`/`rtc_answer`/`rtc_ice` through the allowlisted relay (`tools/coop_relay.mjs` / `tools/coop/worker.js`), and upgrades `K_STATE`/`K_PING`/`K_PONG` to a direct unreliable/unordered `RTCDataChannel({ ordered: false, maxRetransmits: 0 })` to eliminate TCP head-of-line blocking and relay edge latency (`?coop_p2p=0` forces WS). Automatic <1.5 s watchdog failover returns seamlessly to WS if UDP drops.
- **60 fps Smooth Kinematics & 3D Diegetic Waypoint**: `host/coop.c` computes true 60 Hz displacement velocity in `tx.p1_vel`, drives living client enemies smoothly every frame via `0x642ed0` (room-local matrix+pos+dirty flags without `0x6973a0`'s lift/relink; hard teleport only >2 m or on room change), and maps partner coordinates across rooms via cached portal BFS (`GM+0x104` enabled exits). `host/d3d8.c` (`_rn_coop_cam`) + `MaxPayne_PlayerCamera` (`GM+0x1074`) supply exact View & Projection matrices for `web/coop.js`'s 3D Noir partner chevron, off-screen directional arrow, and pulsing crimson `REVIVE · HOLD USE` beacon (`#screen` `object-fit:contain` DPR-exact on Desktop & Phone). Verify all three with `node tools/coop_e2e.mjs --game <game dir> --breakthrough --impair 150,30,5`.
- **Event Ring (`tx_evts[8]` / `rx_evts[8]`, 16 B each)**: Bounded 8-slot sliding window piggybacked on every `K_STATE` packet (lossy if >8 events fire between received snapshots; deduplicated by monotonic `seq` per `session_id`):
  - `EVT_ENEMY_DMG = 1` (Client → Host: `target_id = enemy FNV hash`, `value = damage`)
  - `EVT_PEER_DMG = 2` (Host → Client: `value = damage` taken by Host's P2 → applied to Client `ch`)
  - `EVT_BT_TOGGLE = 3` (Client → Host: slow-motion toggle pressed `0x4cea60`)

## Mobile 1:1 Parity & Explicit Trade-offs

Phones (`compact` 512 MB / `ultralite` 384 MB, 30 fps, touch HUD) share the exact same `CoopBox` v3 ABI and cross-play directly with Desktop (`full` 1920 MB, 60 fps) or other phones. Explicit mobile budgets (never hidden):

| Dimension | Desktop (`full`/`medium`) | Phone/Tablet (`compact`/`ultralite`, `RN_COMPACT=1`) |
|---|---|---|
| Network sync rate | `30 Hz` (`33 ms`) | `15 Hz` (`66 ms`, matches 30 fps pacing 1:2, cuts radio/CPU 50%) |
| Wire enemy cap | `48` enemies/snapshot | `16` enemies/snapshot (all enemies still get event damage & retarget) |
| Off-camera wakeup / retarget | `10 m` radius / every `15` frames | `8 m` radius / every `20` frames |
| HUD & Invite | Native `Co-op` menu + `#coop-hp` partner silhouette anchored beside Bullet Time hourglass | Native `Co-op` menu + bottom-center `#coop-hp` (zero `#touch` overlap on `844×390` & `667×375`) + `navigator.share` + `visibilitychange` fast reconnect |

Verify Desktop↔Phone cross-play:
```bash
node tools/coop_e2e.mjs --game <game dir> --mobile --secs 240
```

Presence mirror (weapon switch, fire, reload, shoot-dodge), one desktop pair:
```bash
node tools/coop_e2e.mjs --game <game dir> --presence --relay <p> --host <p+1> --client <p+2> --secs 300
```
Screenshots land in `out/coop_presence/`.

## Key Contracts (Mechanically Enforced)

Run before any build or E2E:

```bash
node tools/check_coop.mjs          # C<->JS CoopBox v3 ABI, wiring, damage MID_HOOKS wiring, relay<->DO parity, web/coop.js harness
python3 tools/check_contracts.py   # repo-wide contract gate (includes check_coop.mjs)
```

- **Zero-relift rule**: Never edit `host/*.h` for co-op (invalidates ~391 `.o` objects in `build/wobj/`). Keep `CoopBox` self-contained in `host/coop.c` and verify layout changes with `node tools/check_coop.mjs`.
- **Damage (one point for every source)**: `host/coop_dmg.c` hooks `0x695eb0` (attacker = 3rd arg) and `0x695fb0/0x69625b/0x69627e` (setHealth commit). Bullets, grenades/M79/molotov/barrels (explosions) and melee all pass `0x695eb0`; the Client sends `EVT_ENEMY_DMG` only for a commit under a `0x695eb0` frame whose attacker is its own hero, so falls, scripts and the enemy mirror's teleport landings never cross the wire. The old `0x7097d0` intercept is gone. Proof: `node tools/coop_e2e.mjs --dmg --level part1_level1 ...` (setup by console lines and god mode, strikes are real input); `RN_DMG=1` logs `COOP_DMG commit|remote_set|gate` on both peers.
- **Open items, with evidence and checks: docs/coop_open.md.** **Still open (UNKNOWN / not covered)**: damage a Client explosion deals to *Host-only* actors that do not exist on the Client; scripted explosions run on both peers (Client sends no event for them, correct) but a Client-shot barrel is local to the Client. Dream-level scripted combat and cutscenes are not covered by a full play-through; P2 spawn is verified in all three dream levels.

## Story Flow Verification

`host/coop.c` spawns P2 in any non-empty level when the game is active, controls are enabled, and the peer is synced. `web/coop.js` relays the host's chapter change and the client follows with the same `gm_init` + mode switch path used for direct chapter selection. Verify both paths:

```bash
node tools/coop_e2e.mjs --game <game dir> --level part1_level1 --transition part1_level2 --secs 240 --relay 5293 --host 5193 --client 5194
node tools/coop_e2e.mjs --game <game dir> --level part1_level6 --spawn-only --secs 120 --relay 5293 --host 5193 --client 5194
```

Repeat the spawn-only command with `part2_level0` and `part3_level1`. The spawn-only mode verifies P2 and active snapshot sync; it does not validate story scripting, combat, or level exits inside those chapters.

## Ports, Build & Verification

| Purpose | Port / Path | Notes |
|---|---|---|
| Local Node relay | `5189` (`node tools/coop_relay.mjs 5189`) | Plain `http://` pages auto-connect to `ws://<host>:5189/ws/<room>` |
| Same-origin relay tunnel | `GET /ws/<room>` on `serve.py` | HTTPS pages auto-connect with `wss://<origin>/ws/<room>`; `RN_COOP_RELAY_PORT` selects the local relay (default `5189`). COOP/COEP/CORP remain on the page server. |
| Co-op 2-browser E2E | Relay `5299`, Host `5193`, Client `5194` | `serve.py` requires `5190–5199` for `RN_SWEEP_DIR` (shares range with sweeps). Never uses `5181`. |
| Remote build offload (optional) | `tools/air.sh` (`AIR_HOST` in `tools/local.env`) | Optional second-machine offload for heavy WASM links and 2-browser E2E runs (`AIR_REPO` picks an isolated repo path). |
| Cloudflare Worker DO | `tools/coop/worker.js` | Live relay for `maxpayne.cc`; `tools/coop/deploy.sh` requires `MP_OWNER_GO=1` and `--owner-go`. |

**Fast native smoke (~3 s build):**
```bash
.venv/bin/python tools/recomp/build.py native
RN_COOP=local RN_SECS=25 RN_NOMOVIES=1 RN_SAVE=/tmp/coop-save \
  RN_JUMP="maxpayne_gamemode->gm_init(part1_level1);|x_modeswitch->s_modeswitch(game);|!@skipcomic" \
  ./build/maxpayne <game dir>
```

**Down/revive E2E:**
```bash
node tools/coop_e2e.mjs --game <game dir> --revive --relay 5349 --host 5340 --client 5341
```
This checks client down, input lock, host approach and held-Use revive, a second down that nobody revives (respawn by the host after 30 s), then waits for both players to return alive to the same level through the retail death/reload path. It saves 1000 px screenshots under `out/coop_revive/`.

**Incremental WASM build + 2-browser Chrome E2E:**
```bash
RN_WEBLINK=-O2 RN_BR=0 .venv/bin/python tools/recomp/build.py web
node tools/coop_e2e.mjs --game <game dir>
```

Network quality runs accept an RTT, RTT jitter, and app-frame loss percentage. Delay and jitter are split across both
directions, preserve WebSocket frame order, and are disabled by default. `--cut-ms 5000` closes both peers and rejects
reconnects for five seconds. `--trace-out out/coop_netq/<tag>` dumps the raw per-frame traces. With `--impair` the client
binds slow-motion to `T` (test-port registry only, restored on exit) so the event ring carries real events:
```bash
node tools/coop_e2e.mjs --game <game dir> --relay 5330 --host 5331 --client 5332 --impair 150,30,2 --cut-ms 5000
```
The `NETQ` lines come from an in-page sampler that reads both players' guest positions straight from wasm memory every
4 ms (same wall clock on both pages): P2 error = distance (XZ) from P2 to the partner's true position at the same instant;
"frame step" = distance P2 moves between two game frames; "snaps" = frame steps > 0.25 m.

### Net quality design (delivery only)

Measured desktop↔desktop on `part1_level1` (4 short walks per condition, XZ error of P2 vs partner's true position):

| Condition | Version | P2 error p50 / p95 / max | Frame step p95 / max | Snaps >0.25 m |
|---|---|---|---|---|
| 0 ms | before | 0.16 / 0.47 / 0.59 m | 0.42 / 0.59 m | 25 of 426 frames (5.9%) |
| 0 ms | after | 0.07 / 0.27 / 0.76 m | 0.13 / 0.24 m | 0 of 202 |
| 150 ms RTT + 30 ms jitter + 2% loss | before | 0.27 / 0.58 / 0.87 m | 0.44 / 1.16 m | 15 of 266 (5.6%) |
| 150/30/2 | after | 0.18 / 0.60 / 0.91 m | 0.17 / 0.26 m | 2 of 226 (0.9%) |
| 150/30/2 | soft correction without `lead()` | 0.40 / 0.95 / 1.03 m | 0.14 / 0.26 m | 1 of 100 |
| 150/30/20% loss | after | 0.18 / 0.90 / 1.06 m | 0.18 / 0.33 m | 1 of 112 |

Events (16 slow-motion toggles on the client, `--impair`): 16 sent / 16 received / 0 lost at 0 ms, 2% and 20% loss (709 frames dropped
by the relay in the 20% run). Reconnect after a 5 s relay cut: both peers back in 7.8 s (7.6-7.8 s in every run). The p95 error at
150 ms is the start of a walk (the partner accelerates to ~5 m/s and P2 only learns of it one trip later: 0.4 m at rtt/2 plus a
tick); dead reckoning cannot predict a start, so that part is the physical floor.

- **Position**: P2 is simulated from the partner's axes, so it drifts; it used to be corrected by a hard teleport at >0.5 m
  (a 0.5 m jump every ~0.5 s). Now `host/coop.c` closes 30% of the horizontal gap per frame outside a 6 cm deadband
  (direct write of C+0x72/+0x7a) and keeps the teleport only for >2 m or a room change. `web/coop.js` `lead()` advances the
  partner's position by rtt/2 using the velocity of consecutive packets (sender clock deltas).
- **Events**: the 8-slot ring is re-sent whole in every K_STATE packet, so a lost packet costs nothing unless 8+ events fire
  between two *received* packets; no ack/resend layer was added (measured 16/16 at 2% and 20% loss).
- **Reconnect**: a reconnect keeps the relay-assigned role (an auto-role peer used to ask for no role, so whoever came back
  first became host and the pair could swap or hit `role taken` forever), and `role taken` after a welcomed session is
  retried instead of final (the relay keeps a dead socket's role until its heartbeat, up to 30 s).

## GPU loss in a room
`web/resume.js` `lost()` calls `web/coop.js` `away()`: the page leaves like a closed tab (no `host_end`), so the engine lets go of the stand-in and the
frozen enemies before the save, the relay frees the role, and the partner plays on. sessionStorage `mp.resume.coop` (`MPResume.back`) carries room, role,
level, epoch and lobby switches over the reload; the new page is in the room before its engine starts.
- Host: its own save, or the level that was loading, from its start without the comic. It announces the SAME `levelEpoch`: a lower one makes the partner load the level again.
- Client: its own save, then the usual arrival beside the partner if over 3 m away. Nothing to save: it joins the host's world (K_SNAP), without the click.
- 4001/4002 are retried for 45 s (a dead socket can hold the role for 30 s). No pause on return.
- Limits: a host away over 60 s finds its client gone solo (`HOST_GONE_MS`); a public room can give the client's place to a stranger meanwhile; the
  relay clears kick-bans when a host returns; a host that vanishes in the middle of a load makes the client load that level twice;
  a client lands exactly on a partner who has stood still (host/coop.c `stand_at_partner`: no trail yet), so one body fills the other's camera until someone moves.
- Test: `tools/rescue/coop_all.sh <package>`; page changes alone need no package build: `tools/rescue/swap_page.py <package>`.

## Proven Failure Modes & Harness Rules

- **Guest memory base in browser probes**: Never read guest addresses at `HEAPU8[0]`. Read `rn_telem.guest_mem` (`Telem +120` from `_rn_telem_addr()`) via `DataView`, because `c->mem` is `malloc`'d inside WASM.
- **Clean test-port save dir**: Native-menu E2E suites (`tools/coop_menu_e2e.mjs`) must clear the test port's `save-<port>` directory (never `5181`) before boot. Any leftover `.mps` enables `Resume Game` at Root index `0` and shifts `Co-op` and sibling `ArrowDown` indices by `+1`.
- **Chapter reload settling vs `mode === 3`**: `mode === 3` after `MPFF.send` can fire before `JumpBox` finishes (`reloadSoloChapter()` / chapter loads / `S_LoadGame(13)`). Wait for `JumpBox` `seq === done && fade === 1 && (flags & 2)`; switching rooms via `joinRoom()` cancels any in-flight `soloReload` and active `JumpBox` batch immediately.
- **Coalesced lobby polling + cache**: Background `/ws/lobbies` polls (`refreshLobbies`, asked for by the native menu) share a `>= 3500 ms` throttle and pause on `document.hidden` (`MCMD_OPEN_LOBBIES` uses `>= 1000 ms`, `LEAVE` resets the timer, and `quickJoin` refreshes when >1500 ms stale); `CoopDirectory` (`tools/coop/worker.js`) caches `GET /ws/lobbies` (`LOBBY_CACHE_MS = 2500`, invalidated on `PUT`/`DELETE`) to avoid per-poll storage reads.
- **Zero gameplay HUD bloat**: Never render persistent overlays during live play (`mode === 3`).

**Playing manually (2 tabs or LAN):**
Start `node tools/coop_relay.mjs 5189` and `python3 tools/serve.py <game dir> 5186`. Plain HTTP connects to `ws://<host>:5189`; through a TLS front such as Tailscale Serve, HTTPS uses the same origin at `wss://<host>/ws/<room>`. Open `http://127.0.0.1:5186/?coop=PLAY1&level=part1_level1`, then open the game menu and copy the partner invite URL (auto-joins as Client and follows Host's chapter).

**One tailnet HTTPS origin:**
```bash
node tools/coop_relay.mjs 5189 >/tmp/maxpayne-coop-relay.log 2>&1 & python3 tools/serve.py <game dir> 5186 >/tmp/maxpayne-coop-web.log 2>&1 & tailscale serve --bg --https=443 http://127.0.0.1:5186
```
Open the `https://<device>.<tailnet>.ts.net/` URL printed by Tailscale, then use **Invite**. This exposes one HTTPS origin to the tailnet; relay traffic upgrades at `/ws/<room>` on that origin.
