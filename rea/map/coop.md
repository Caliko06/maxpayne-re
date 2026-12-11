# Co-op Engine Addresses (`host/coop.c`)

## Presence mirroring (2026-12-05)

- `host/coop.c` samples the local player's weapon id (`X_Character+0x2a9`), shoot-dodge eligibility (`+0x29d = ST+0x6f`), and right-hand weapon animation (`[C+0x398]+0xc`, state `+0x1c3`). `rea/map/weapons_runtime.md` §2, §3 and §6 identifies the animation states and states that animation messages produce the shot counter, projectile, muzzle effect, and sound.
- `host/coop_presence.c` equips a changed remote weapon using the pool calls `0x729ed0`, `0x748310`, `0x748370`, `0x729bb0`, then `0x687310`. The previous remote path added a pool entry but omitted the final equip call.
- Fire, reload, crouch, aim and locomotion remain driven by the `coop_vcall` player-input interface. For shoot-dodge, `coop.c` reads held modifier `0x4cea50` and movement axes; when both are active it emits the DODGE input bit, which the P2 evaluator consumes through the same native dodge path. The engine's own animation message path runs once; the presence module never spawns a projectile or applies damage. Dodge eligibility and weapon animation id travel in an 8-byte extension appended after the enemy records. CoopBox v3 is 3700 B; the extension preserves all previous offsets.
- `rea/map/weapons_runtime.md` §2-5 and `rea/map/gameplay.md` §331-339 are the independent engine evidence for native fire/reload and shoot-dodge behavior. Verified on Air 2026-12-06 (`node tools/coop_e2e.mjs --presence`, part1_level1, desktop host + desktop client): client Digit4 -> host P2 `+0x2a9`=8 (Ingram) via `0x729ed0/0x748310/0x748370/0x729bb0/0x687310`; client LMB held -> host P2 weapon-state `+0x223` shots 0->2 with anim 1..3 and a muzzle flash in `out/coop_presence/fire.png` (engine path, no presence-side projectile or damage); `R` held 120 ms -> anim `+0x1c3`=5 (reload); LSHIFT+W -> wire `p1_btns=16` (DODGE) + axes [1,0] on the client, `rx btns=16` on the host, and P2 `ST+0x70` (`+0x29e`, set by `DodgeSpecific::onEnter 0x764840`) true in 55 of 61 10 ms samples, horizontal speed up to 4.4, dive-recovery pose in `shoot_dodge_3.png`. Guest fields are unaligned and guest 0 is `rn_telem.guest_mem` (Telem +120 from `_rn_telem_addr`): page probes must read through a DataView at that base. Not measured: double-damage on a live enemy (the module has no damage path), phone, death/down pose.

## Same-origin transport

- `tools/serve.py`, `Handler.do_GET`: WebSocket upgrades to `/ws/<room>` are TCP-tunneled to `127.0.0.1:RN_COOP_RELAY_PORT` (default `5189`). The relay still owns the RFC 6455 handshake and room protocol; ordinary GETs keep the existing static/game path. `Handler.end_headers` continues to emit COOP `same-origin`, COEP `require-corp`, and CORP `same-origin`.
- `web/coop.js`: absent explicit `coop_ws`, HTTPS selects `wss://${location.host}/ws/<room>`; HTTP keeps the direct local relay `ws://${location.hostname}:5189/ws/<room>`.

Every guest address and struct offset used by `host/coop.c`, verified against lifted C (`build/gen/`) and existing RE maps (`rea/map/player.md`, `rea/map/ai.md`, `rea/map/damage_path.md`, `rea/map/gameplay.md`).

## Level eligibility decision

`allow_coop_level()` accepts every non-empty level name. P2 creation remains gated by live gameplay mode, fade state `1`, player control, and a synchronized peer at the same level (`host/coop.c:124`, `host/coop.c:451`). The previous three-name blacklist was an unsupported assumption that dream-level scripting could not tolerate another character. Headless two-peer E2E directly observed P2 plus `COOP_ACTIVE` and applied snapshots on both peers in `part1_level6`, `part2_level0`, and `part3_level1`; screenshots: `out/coop_flow/part1_level6_host.png`, `part2_level0_host.png`, `part3_level1_host.png` (2026-12-05). This verifies chapter entry and state sync only, not each level's scripted story or combat.

Chapter-follow E2E used `MPFF.send(gm_init(part1_level2), s_modeswitch(game), skipcomic)` on the host after both peers had entered `part1_level1`. Both peers reported `part1_level2`, recreated P2, and stayed `COOP_ACTIVE`; screenshots: `out/coop_flow/transition_part1_level2_host.png` and `_client.png` (2026-12-05). This exercises chapter switching and client follow, not the actual in-level exit trigger or a multi-comic transition.

## Guest Functions Called or Intercepted

| VA | Convention / Pop | Purpose | Source |
|---|---|---|---|
| `0x452cd0` | `__thiscall(GM)`, `ret 0x48` (18 dwords by-value) | `MP_GM::addCharToScene` — spawns second `X_Character` wrapper | `build/gen/maxpayne_exe_020.c` (`0x4530c2`: `esp+=4+72`) |
| `0x471550` | `__thiscall(0x8b84c0)`, 1 arg | Allocates object-table handle ID | `0x451ef0` caller sequence |
| `0x459570` | `__thiscall(nameStr)`, 2 args `(id, gen)` | Registers handle name (copies string via `0x471830`, does not retain ptr) | `build/gen/maxpayne_exe_020.c` + `0x47195b` |
| `0x459360` | `__thiscall(dst48)`, 1 arg `(src48)` | Copies 48-byte inline transform matrix | `0x4520e3` |
| `0x502eb0` | `__thiscall(wrapper+0x14)`, 2 args `(inputObj, gm+0x240)` | Initializes `MaxPayne_LocalCharacterInput` controller | `0x452126`, `rea/map/player.md` |
| `0x691750` | `__thiscall(actor)`, 1 arg `(&controller)` | Binds controller to `X_Character` | `0x452126` |
| `0x694ab0` / `0x694440` | `__thiscall(actor)`, 1 arg `(1)` | Enables player-style locomotion/combat flags (`C+0x7c0`) | `rea/map/player.md` |
| `0x729ed0` / `0x748310` / `0x748370` / `0x729bb0` / `0x687310` | `__thiscall` | Weapon pool lookup, grant, and equip (Beretta = `3`) | `0x699120`, `0x699570` |
| `0x695fb0` | `__thiscall(ch)`, `ret 0xc` (3 args) | `X_Character::setHealth(hp, deathType, ignoreDodgeIFrames)` — also revives when `hp > 0` (`0x69623d`) | `rea/map/damage_path.md` §5 |

## Downed/revive route (MaxPayne.exe v1.05)

Verified against the lifted C generated from the local retail binary (`build/gen/maxpayne_exe_149.c`): `0x695fb0` checks `C+0x454` at `0x6960b5`; when health is below 1 and the character is alive it substitutes `0.1` at `0x6960f2`. The zero-health branch at `0x696178` enters `0x6963f0` only when `0x6d6eb0` says the character is not already dying/dead. `0x6963f0` performs the original death path and sets the dying/dead property (`C+0x235`, via `0x6d6ec0`); `State_Death::evaluate` (`0x764b40`) reads that property and the death type (`C+0x2e5`). These are existing binary paths, not patches to the game image.

Decision: while the peer is synchronized, `host/coop_revive.c` enables the native immortal floor and marks `COOP_F_DOWNED` when HP reaches 0.1. It redirects the local player input interface at `GM+0x258` to the already-used co-op input table, which locks movement/actions and keeps crouch held. The downed owner consumes the peer's existing position, room, and Use button snapshots; holding Use within 1.5 m restores 25 HP through `0x695fb0`. If the peer is down/dead too, it clears immortality and invokes `setHealth(0)`. Air E2E observed both clients return to the same level with a live player 15 s later, through the unchanged retail death/reload path.
| `0x6973a0` | `__thiscall(ch)`, 3 args `(room, posPtr, rotPtr)` | Teleports character to room + transform | `rea/map/player.md` |
| `0x4f1eb0` | `__thiscall(ai+0x157)`, 1 arg `(targetChar)` | Sets AI target (`MT+0x3d8`); **never pass 0** (`0x642d40` derefs `target+0x60`) | `0x4ff340`, `rea/map/ai.md:31` |
| `0x4cea60` | `__thiscall(gm+0x258)`, `ret 0` | Slow-motion toggle pressed (NOT `0x4cea50` shoot-dodge modifier) | `build/gen/maxpayne_exe_054.c:11498` |
| `0x44ebb0` | `__thiscall(gm)`, 0 args | Toggles Bullet Time | `rea/map/gameplay.md:312` |
| `0x695eb0` | `__thiscall(victim)`, `ret 0x10` at `0x695fac` | causeDamageFromHit(damage, mode, attacker, bone): shared by projectile hits (`0x70a030`) and X_Character::hit explosions/melee (`0x697c5f`, `0x697c78`); mid-hooked entry and ret | Ghidra `read_function_instructions` + `procedure_callers` (`0x6976f0`, `0x7097d0`), capstone E8 scan, `rea/map/damage_path.md` |

## Key Struct Offsets & Low-Memory Regions

- `theApp` `0x8a6338` → `+0xc8` ModeSwitch → `+0x80` GameMode (`GM`).
- `GM`: `+0x63` time scale, `+0x67` real dt, `+0x145/+0x149` room vector, `+0x240` input ctx, `+0x24c/+0x250` AI vector, `+0x258` `MaxPayne_PlayerInput`, `+0x1074` active camera/world, `+0x1080` player wrapper (`+8` = `X_Character*`), `+0x1084` player skin desc, `+0x12f0` BT meter, `+0x12f4` BT active.
- `X_Character`: `+0x4e` rot3x3, `+0x66/+0x6e` forward X/Z, `+0x72` pos3, `+0x7e` room ptr (`room+8` → `db+0x184` room id), `+0x198` object handle index (`0x8b84cd` 13-byte name table), `+0x21c` off-camera sim flag, `+0x235` dead flag, `+0x29d` (`0x22e+0x6f`) shoot-dodge flag, `+0x2a9` active weapon id, `+0x2b3` HP, `+0x398` arsenal (`+0xc` weapon state: `+0x1c3` anim state, `+0x1cb` clip, `+0x223` shot counter), `+0x41e` vel3, `+0x454` immortal (HP floors at `0.1`), `+0x456` invulnerable (skips HP write, keeps hit FX), `+0x498` view (`+0x20` pitch).
- `AI` (`AP`): `+0x157` `MT` subobject, `+0x52f` (`MT+0x3d8`) target char ptr, `+0x533` enemy char ptr, `+0x57d` nonreactive byte.
- Low-memory regions (safely below `STACK_LO = 0x300000`, above `JUMP_ADDR = 0x13100`): `0x13800..0x138c8` synthetic 50-slot vtable targets (`0x7cf974` verified with capstone), `0x15000..0x15300` `INPUT_TABLE` / `INPUT_OBJECT` / `SCRATCH`.

## Net quality notes (lane coop-netq)

- `X_Character::0x6973a0` (teleport) lifts the character by its half-extent: teleporting P2 to the partner's y every frame made P2's y climb ~0.7 m/frame-run (measured: P2 y 1.18 -> 1.87 while the partner stood at -0.51). The per-frame correction therefore writes only `C+0x72` (x) and `C+0x7a` (z) (`rea/map/player.md:31`: world position = translation of the 3x4 transform at `C+0x4e`) and leaves y to the engine's own gravity; `0x6973a0` stays for >2 m or room changes.
- `C+0x41e` (the "vel3" copied into `p1_vel`) reads 0.000 for a walking player in every sample (`out/coop_netq/vel0.*.json`), so the wire carries no usable velocity; `web/coop.js lead()` derives it from consecutive packet positions.

## Character damage choke point (PC v1.05)

- `0x695b10` (`causeDamage`) subtracts damage from current HP and calls `0x695fb0` at `0x695dc7`. Explosions enter through `0x6976f0 -> 0x695eb0 -> 0x695b10`; melee's direct intra-image call to `0x695b10` therefore still reaches `setHealth` even though it bypasses the projectile vtable hook `0x7097d0`.
- `0x695fb0` (`X_Character::setHealth`) is the damage choke point. Ghidra's body spans `0x695fb0..0x69627e`; it tests invulnerability at `0x696071`, applies immortality at `0x6960f2`, and its successful damage writes converge at `0x69625b` before `0x6d71a0` stores HP at `0x696269`. The invulnerable early return skips that write. Other `0x6d71a0` callers include a max-health-clamped health adjustment (`0x695900`) and death bookkeeping (`0x6963f0`); these are separate from the damage calculation path.
- Ghidra lists direct callers `0x68f510`, `0x695a80`, and `0x695b10`, with an explicit limitation that one direct caller reference is omitted. An independent Capstone scan of `.text` found all four direct `E8` targets: `0x68f5a6`, `0x695b04`, `0x695dc7`, and `0x699af4`; the last lies outside a Ghidra-classified procedure. This corroborates the shared entry and exposes the incomplete caller inventory. Indirect callers remain unenumerated.
- Decision: host-side mid-hooks at `0x695fb0` (capture victim, old HP, requested pre-clamp HP), `0x69625b` (report committed HP), and `0x69627e` (pop per-call capture, including no-write early returns). This preserves vanilla guest arithmetic and captures overkill before the client immortal floor (`0.1`) erases it. A redirect/replace of `0x695b10` would miss callers that invoke `setHealth` directly; a `rn_call` hook would miss direct same-image calls. Adding these `MID_HOOKS` changes the lifter stamp and requires a relift. Measured on the warm Air M5 clone with `RN_RELIFT=1`: `33.25 s` real, 63,347 functions in 338 files, so the hook's relift cost is acceptable.
- The hook routes client enemy HP loss to `EVT_ENEMY_DMG` and host P2 HP loss to `EVT_PEER_DMG`. It ignores health writes produced by co-op snapshot application, preventing a client echo. Projectile callback event emission is removed so a projectile event is not counted again at `setHealth`.
- Evidence: Ghidra 12.2 `read_function_instructions(0x695fb0)` and `procedure_callers(0x695fb0)`; Capstone 5.0.7 over the same MaxPayne.exe (MD5 `cda1650af370e50f12e500831a834783`) confirms the entry, commit, return, and four direct call instructions. Runtime/difftest/E2E evidence is recorded in the branch report; until those pass, online melee/explosive replication remains unverified.
- 2026-12-06 attacker hook: `0x695eb0` (entry, args at `[esp+4]` damage, `+8` mode, `+0xc` attacker; `ret 0x10` at `0x695fac`) is mid-hooked (`coop_hit_begin/end`). Ghidra 12.2 body `0x695eb0..0x695fae`, callers `0x6976f0` and `0x7097d0`; capstone E8 scan: call sites `0x70a030`, `0x697c5f`, `0x697c78`. Falls (`0x68dd52`) and C_CauseDamage (`0x699d54`) call `0x695b10` directly and skip it. Runtime (RN_DMG, run7): bullet commit shows `via_hit=1 att=17cba200 local=17cba200` so the attacker argument is the X_Character pointer. The Client sends `EVT_ENEMY_DMG` only when `attacker == local hero`. `0x7097d0` interception and `coop_projectile_hit` are deleted: its friendly-fire and "P2 hits an enemy on the Host" suppression now live in `coop_hit_gate` at `0x695eb0`, which also covers explosions and melee. Measured trap: the Host's P2 replica of a Client grenade hurt P2 itself (60 -> 16) and returned it as `EVT_PEER_DMG`; every Host hit with attacker == P2 is now cancelled.
- Weapon ids (client `p1_weapon`): ingram 8, baseball bat 2, grenade 13, beretta 3. Number keys do not switch weapons in the headless harness (all 10 keys left id 8, run5); `C_RemoveAllWeapons(w)` + `c_pickupweapon(w)` equips `w` (run7).

## Hero against hero collision (PC v1.05, 2026-12-10)
- 0x694ef0 = X_Character vtable 0x7d59d0 slot 6 (the one reference, at 0x7d59e8): sphere sweep of self (ecx) against another
  character (third argument, [ebp+0x10]). It skips dead pairs (0x6d6eb0) and scales the movement vector; `ret 0x18`.
- 0x695490 = X_Character::collectContacts' character-collider dispatch (called at 0x695755). It independently checks that
  neither character is dead, then calls 0x63fc40 to append the pair to the contact manifold (`ret 0x10`). The manifold
  solver separates P1/P2 after movement, so skipping only 0x694ef0 still leaves the observed ~1 m stop. Host hook
  `coop_hero_contact` skips only the owner/P2 pair; other character contacts remain intact. Evidence: Ghidra 12.2
  `procedure_pseudo_code`/`procedure_assembly` at 0x695490 show the dead checks, second stack argument +0x8, and call to
  0x63fc40; independent `objdump -D -Mintel` of MaxPayne.exe MD5 `cda1650af370e50f12e500831a834783` confirms the same
  instructions at 0x695490..0x6954df, including `ret 0x10`. Caller 0x6954f0 identifies character colliders and calls
  0x695490 at 0x695755.
- C+0x22c ("DO collisions", msg 0x69b9d0) is not it: it only gates 0x694fe0 and 0x695390 (dynamic objects).
- The client's hero arrives on the host's own spot, and the sweep then holds both bodies. HOST_FUNCS 0x694ef0 ->
  host/coop.c `coop_hero_sweep` skips it for the co-op pair only (p2 and its owner); enemies and NPCs still collide.
  HOST_FUNCS 0x695490 -> `coop_hero_contact` also skips that pair in the later contact manifold; all other pairs still
  reach the original functions.
- Measured without the hook (part1_level1, tools/coop_e2e.mjs --through): spawn gap 0.00 m; walking back at the host from
  1.91 m stops at 1.50 m.
