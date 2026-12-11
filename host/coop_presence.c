// BRIDGE: mirror the remote player's selected weapon while native controller input drives its animations.
#include "host.h"

static uint32_t get(Ctx *c, uint32_t addr) {
    return addr >= LOW && addr <= c->memsz - 4 ? ld(c, addr, 4) : 0;
}

static uint32_t call(Ctx *c, uint32_t fn, uint32_t self, int count, const uint32_t *args) {
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = self;
    uint32_t result = call_guest(c, fn, count, args);
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
    return result;
}

void coop_presence_apply(Ctx *c, uint32_t actor, int32_t weapon, uint32_t presence) {
    if (actor < LOW || actor > c->memsz - 0x800) return; /* X_Character span, as host/coop.c CH_SPAN */
    c->mem[actor + 0x29d] = (uint8_t)(presence & 1u); // 0x687f20: mirrored shoot-dodge state.
    if (weapon < 0 || weapon > 31 || (uint32_t)weapon == get(c, actor + 0x2a9)) return;

    uint32_t arsenal = get(c, actor + 0x398);
    uint32_t pool = call(c, 0x729ed0, arsenal, 1, (uint32_t[]){(uint32_t)weapon});
    if (!pool || c->halt || c->skipped) return;
    if (pool >= LOW && pool <= c->memsz - 0x1e) c->mem[pool + 0xc] = 1; // infinite, as host/coop.c give_weapon: the partner counts the ammo
    if (!(call(c, 0x748310, pool, 1, (uint32_t[]){(uint32_t)weapon}) & 0xff)) {
        call(c, 0x748370, pool, 2, (uint32_t[]){(uint32_t)weapon, 1});
        call(c, 0x729bb0, arsenal, 2, (uint32_t[]){(uint32_t)weapon, get(c, pool + 8)});
    }
    if (!c->halt && !c->skipped)
        call(c, 0x687310, actor, 1, (uint32_t[]){(uint32_t)weapon});
}
