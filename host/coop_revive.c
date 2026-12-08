// BRIDGE: downed/revive state around the original player death path (0x695fb0 / 0x6963f0).
#include <math.h>
#include "host.h"

extern const uint32_t coop_input_table; /* host/coop.c INPUT_TABLE: P2's MaxPayne_PlayerInput vtable */
int rn_personal_god(void); /* host/cheats.c: explicit God Mode flag, separate from revive floor C+0x454 */
#define REVIVE_DOWNED 16u
#define REVIVE_DEAD 8u
#define RESPAWN_SECS 30.f /* OWNER rule: a downed player gets up by the partner after 30 s; only both down reloads. */

static uint32_t local_input, original_vtable, tracked_gm, tracked_ch;
static uint8_t saved_floor;   /* C+0x454 as it was before co-op held it: F3 god mode (C_SetImmortal) stays on */
static int downed;
static float down_secs;
uint32_t coop_revive_locked_input;

static uint32_t get(Ctx *c, uint32_t addr) {
    return addr >= LOW && addr <= c->memsz - 4 ? ld(c, addr, 4) : 0;
}

static float health(Ctx *c, uint32_t ch) {
    return ldf(c, ch + 0x2b3); /* 0x695fb0 stores character health at C+0x2b3. */
}

static void set_health(Ctx *c, uint32_t ch, float hp) {
    uint32_t bits;
    memcpy(&bits, &hp, sizeof bits);
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = ch;
    call_guest(c, 0x695fb0, 3, (uint32_t[]){bits, 0, 1}); /* 0x695fb0: setHealth(hp, deathType, ignoreIFrames). */
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
}

static void release_floor(Ctx *c, uint32_t ch) {
    if (ch && ch == tracked_ch) c->mem[ch + 0x454] = rn_personal_god() ? 1 : saved_floor; /* 0x695fb0: immortal health floor */
}

static void restore_input(Ctx *c) {
    if (local_input >= LOW && local_input <= c->memsz - 4 && original_vtable)
        st(c, local_input, original_vtable, 4);
    local_input = original_vtable = tracked_gm = tracked_ch = 0;
    coop_revive_locked_input = 0;
    downed = 0;
    down_secs = 0;
}

// Called once per active network frame after inbound peer damage is applied.
// Returns bit 0 when the local Max is downed (the wire reuses the existing flags word), bit 1 when the
// downed timer ran out and the caller should move the local Max next to the partner.
uint32_t coop_revive_tick(Ctx *c, uint32_t gm, uint32_t ch, int peer_synced,
                          uint32_t peer_flags, float peer_hp,
                          const float peer_pos[3], uint32_t peer_room, uint32_t own_room,
                          uint32_t peer_btns, float dt) {
    if (!peer_synced || !ch || ch < LOW || ch > c->memsz - 0x800 || gm < LOW || gm > c->memsz - 0x300) {
        if (ch >= LOW && ch <= c->memsz - 0x800) release_floor(c, ch);
        restore_input(c);
        return 0;
    }

    uint32_t input = gm + 0x258; /* 0x452120 reads the local MaxPayne_PlayerInput vtable here. */
    if (tracked_gm != gm || tracked_ch != ch) {
        restore_input(c);
        tracked_gm = gm;
        tracked_ch = ch;
        // Never capture personal God Mode's own C+0x454=1 as the retail script floor, or turning God Mode OFF would stay immortal in Solo.
        saved_floor = rn_personal_god() ? 0 : c->mem[ch + 0x454];
        local_input = input;
        original_vtable = get(c, local_input);
    }

    // Keep the original setHealth path from entering die() on the lethal hit. Its own code floors this at 0.1.
    c->mem[ch + 0x454] = 1; /* 0x6960b5 checks C+0x454; setHealth floors below 1 when this bit is set. */
    // Explicit personal God Mode (host/cheats.c): never drop to 0.1 HP, never enter Downed, never trigger both_down.
    if (rn_personal_god() && !c->mem[ch + 0x235]) {
        if (downed) {
            downed = 0;
            down_secs = 0;
            coop_revive_locked_input = 0;
            st(c, local_input, original_vtable, 4);
            rn_log("COOP_REVIVE god_recovered ch=%08x", ch);
        }
        if (health(c, ch) < 1.f) set_health(c, ch, 60.f);
        return 0;
    }
    float hp = health(c, ch);
    int is_down = (downed || hp <= 0.1001f) && !c->mem[ch + 0x235]; /* 0x6963f0 sets C+0x235 only after the death routine. */

    if (is_down) {
        if (!downed) { rn_log("COOP_REVIVE down ch=%08x hp=%.2f", ch, hp); down_secs = 0; }
        downed = 1;
        if (isfinite(dt) && dt > 0 && dt < 1) down_secs += dt;
        coop_revive_locked_input = local_input;
        st(c, local_input, coop_input_table, 4); /* Existing P2 input vtable uses this same interface table. */
        stf(c, ch + 0x41e, 0); /* 0x694540: velocity vector starts at C+0x41e. */
        stf(c, ch + 0x422, 0); /* C+0x422, second velocity component. */
        stf(c, ch + 0x426, 0); /* C+0x426, third velocity component. */
        if (hp > 0.1001f) set_health(c, ch, 0); /* Keep a latched down state below the retail regen threshold. */

        int peer_down = (peer_flags & (REVIVE_DOWNED | REVIVE_DEAD)) || peer_hp <= 0.1001f;
        if (peer_down) {
            // Both players are down: clear the floor explicitly (unless personal God) so a script-immortal capture cannot soft-lock death.
            c->mem[ch + 0x454] = rn_personal_god() ? 1 : 0;
            set_health(c, ch, 0);
            st(c, local_input, original_vtable, 4);
            coop_revive_locked_input = 0;
            downed = 0;
            rn_log("COOP_REVIVE both_down ch=%08x peer_flags=%x", ch, peer_flags);
            return 0;
        }

        if ((peer_flags & 1u) && peer_room == own_room && (peer_btns & 8u) && peer_pos) {
            float dx = ldf(c, ch + 0x72) - peer_pos[0];
            float dz = ldf(c, ch + 0x7a) - peer_pos[2]; /* C+0x7a = Z in position vector C+0x72. */
            if (dx * dx + dz * dz <= 2.25f) {
                set_health(c, ch, 25.f);
                release_floor(c, ch);
                downed = 0;
                st(c, local_input, original_vtable, 4);
                coop_revive_locked_input = 0;
                rn_log("COOP_REVIVE revived ch=%08x hp=%.2f", ch, health(c, ch));
                return 0;
            }
        }
        if (down_secs >= RESPAWN_SECS) {
            set_health(c, ch, 25.f);
            release_floor(c, ch);
            downed = 0;
            down_secs = 0;
            st(c, local_input, original_vtable, 4);
            coop_revive_locked_input = 0;
            rn_log("COOP_REVIVE respawn ch=%08x hp=%.2f", ch, health(c, ch));
            return 2;
        }
        return 1;
    }

    if (downed) {
        downed = 0;
        coop_revive_locked_input = 0;
        st(c, local_input, original_vtable, 4);
        rn_log("COOP_REVIVE recovered ch=%08x hp=%.2f", ch, hp);
    }
    return 0;
}

// Co-op switched off (role 0) or the game stopped: give the local Max its own input and health floor back.
// Guard against UAF after level teardown by checking that tracked_ch is still the live [gm+0x1080]+8 character.
void coop_revive_off(Ctx *c) {
    if (tracked_gm >= LOW && tracked_gm <= c->memsz - 0x1084u && tracked_ch >= LOW && tracked_ch <= c->memsz - 0x800u) {
        uint32_t pw = get(c, tracked_gm + 0x1080);
        uint32_t live = (pw >= LOW && pw <= c->memsz - 12u) ? get(c, pw + 8) : 0;
        if (live == tracked_ch) release_floor(c, tracked_ch);
    }
    restore_input(c);
}
