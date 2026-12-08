// BRIDGE: observe every successful X_Character health write (0x69625b), including direct intra-image damage calls.
#include "host.h"

typedef struct {
    uint32_t actor, sp, mode, via_hit, attacker;
    float before, requested;
    const char *src;
} DamageFrame;

static inline uint32_t ldu(Ctx *c, uint32_t a) { uint32_t v; memcpy(&v, c->mem + a, 4); return v; }

static __thread DamageFrame frames[16];
static __thread unsigned depth, overflow;

// X_Character::causeDamageFromHit 0x695eb0 (damage, mode, attacker, bone): the one entry shared by projectile hits
// (0x70a030) and explosions/melee (0x697c5f, 0x697c78); its 3rd argument is the attacker. Falls (0x68dd52 -> 0x695b10) and
// C_CauseDamage (0x699d54 -> 0x695b10) skip it, so a setHealth under a live 0x695eb0 frame is damage somebody dealt.
static __thread struct { uint32_t sp, attacker, victim; uint8_t saved, gated; } hits[8];
int coop_hit_gate(Ctx *c, uint32_t victim, uint32_t attacker);
static __thread unsigned hit_depth, hit_over;

void coop_hit_begin(Ctx *c) {
    uint32_t sp = c->r[ESP];
    while (hit_depth && hits[hit_depth - 1].sp <= sp) { // frame left by a halted/longjmp'd call: restore and drop
        --hit_depth;
        if (hits[hit_depth].gated) c->mem[hits[hit_depth].victim + 0x456] = hits[hit_depth].saved;
    }
    if (hit_depth == 8) { ++hit_over; return; }
    uint32_t victim = c->r[ECX], attacker = sp >= LOW && sp <= c->memsz - 16 ? ldu(c, sp + 12) : 0; /* 0x695eb0 arg3 */
    hits[hit_depth].sp = sp;
    hits[hit_depth].attacker = attacker;
    hits[hit_depth].victim = victim;
    hits[hit_depth].gated = coop_hit_gate(c, victim, attacker);
    if (hits[hit_depth].gated) { hits[hit_depth].saved = c->mem[victim + 0x456]; c->mem[victim + 0x456] = 1; } /* coop_hit_gate checked victim's span */
    ++hit_depth;
}

void coop_hit_end(Ctx *c) { /* 0x695fac ret 0x10 */
    if (hit_over) { --hit_over; return; }
    if (!hit_depth || hits[hit_depth - 1].sp != c->r[ESP]) return;
    --hit_depth;
    if (hits[hit_depth].gated) c->mem[hits[hit_depth].victim + 0x456] = hits[hit_depth].saved;
}

void coop_damage_health(Ctx *c, uint32_t actor, float before, float requested, float after, const char *src, uint32_t mode, uint32_t via_hit, uint32_t attacker);

// Name the damage source by the return addresses the call chain left on the guest stack (log label only; the
// replication itself does not depend on it). Return addresses = call site + 5, call sites from a capstone scan of
// .text for E8 -> 0x695eb0 (0x70a030 projectile hit, 0x697c5f / 0x697c78 X_Character::hit explosion and melee) and
// E8 -> 0x695b10 (0x68dd52 fall, 0x699d54 C_CauseDamage).
static const char *source_of(Ctx *c, uint32_t sp) {
    for (uint32_t at = sp + 4, n = 0; n < 96 && at >= LOW && at <= c->memsz - 4; at += 4, ++n) {
        switch (ldu(c, at)) {
        case 0x70a035: return "bullet";
        case 0x697c64: case 0x697c7d: return "explosion";
        case 0x68dd57: return "fall";
        case 0x699d59: return "script";
        }
    }
    return "other";
}

void coop_dmg_begin(Ctx *c) {
    uint32_t actor = c->r[ECX], sp = c->r[ESP];
    // A frame at or below this sp was left by a halted/longjmp'd 0x695fb0 (its end hook never ran): drop it, as
    // coop_hit_begin does, or 16 leaked frames would overflow and skip every later commit.
    while (depth && frames[depth - 1].sp <= sp) --depth;
    if (depth == sizeof frames / sizeof frames[0]) { ++overflow; return; }
    DamageFrame *f = &frames[depth++];
    f->actor = actor;
    f->sp = sp;
    f->before = actor >= LOW && actor <= c->memsz - 0x2b7 ? ldf(c, actor + 0x2b3 /* X_Character health */) : 0;
    f->requested = sp >= LOW && sp <= c->memsz - 12 ? ldf(c, sp + 4) : f->before;
    f->mode = sp >= LOW && sp <= c->memsz - 12 ? ldu(c, sp + 8) : 0; /* 0x695fb0 arg2: death type (4 blast, 2 fire, 0 melee/plain) */
    f->src = source_of(c, sp);
    // Damage somebody dealt: a live 0x695eb0 frame above this one whose victim (its ECX) is this actor.
    f->via_hit = hit_depth && !hit_over && hits[hit_depth - 1].sp > sp && hits[hit_depth - 1].victim == actor;
    f->attacker = f->via_hit ? hits[hit_depth - 1].attacker : 0;
}

void coop_dmg_commit(Ctx *c) {
    if (!depth || overflow) return;
    DamageFrame *f = &frames[depth - 1];
    uint32_t actor = c->r[ESI], sp = c->r[ESP];
    if (f->actor != actor || sp < LOW || sp > c->memsz - 0x20) return;
    float after = ldf(c, sp + 0x1c); // /* 0x69625b */ final health after clamps and immortal floor
    coop_damage_health(c, actor, f->before, f->requested, after, f->src, f->mode, f->via_hit, f->attacker);
}

void coop_dmg_end(Ctx *c) {
    if (overflow) { --overflow; return; }
    if (depth && frames[depth - 1].sp == c->r[ESP]) --depth;
}
