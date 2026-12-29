// difftest.py RN_DT_WASM=1: the objects the web build links (x2w_rs .o + fallback C), with this in place of host/.
// Guest memory is one block; every region keeps a copy of its input, so a run answers with the pages it changed.
#define rn_call rn_call_native
#include "difftest_rt.c"
#undef rn_call
#include <stdlib.h>
#include <emscripten.h>

typedef struct { uint32_t addr, arg; void (*fn)(Ctx *); } Slot;
static Slot tab[1 << 18];
extern const uint32_t __start_x2w_tabs[], __stop_x2w_tabs[];
static uint32_t slot(uint32_t a) {
    uint32_t i = (a * 2654435761u) >> 14;
    while (tab[i].addr && tab[i].addr != a) i = (i + 1) & 0x3ffff;
    return i;
}
// Same segment layout as host/dispatch.c x2w_tabs_load.
__attribute__((constructor)) static void tabs(void) {
    for (uint32_t k = 0; k < rn_fn_count; k++) tab[slot(rn_fn_addr[k])] = (Slot){rn_fn_addr[k], 0, rn_fn_ptr[k]};
    for (int pass = 0; pass < 2; pass++)
        for (const uint32_t *p = __start_x2w_tabs; p < __stop_x2w_tabs;) {
            uint32_t *ht = (uint32_t *)p[0], bits = p[1], groups = p[2], m = (1u << bits) - 1;
            if (!pass) memset(ht, 0xff, 8u << bits);
            for (p += 3; groups--;) {
                void (*enter)(Ctx *) = (void (*)(Ctx *))p[0];
                uint32_t n = p[1];
                for (p += 2; n--; p += 2) {
                    if (!pass) continue;
                    uint32_t h = (p[0] * 2654435761u) >> (32 - bits);
                    while (ht[2 * h] != 0xffffffffu && ht[2 * h] != p[0]) h = (h + 1) & m;
                    ht[2 * h] = p[0]; ht[2 * h + 1] = p[1];
                    if (enter) { Slot *s = &tab[slot(p[0])]; s->fn = enter; s->arg = p[1]; }
                }
            }
        }
}

static Ctx ctx;
EM_JS(void, dt_throw, (void), { throw new Error("dt-stop"); });
static void stop(Ctx *c, uint32_t t, uint32_t halt, const char *why) { c->halt = halt; c->halt_at = t; c->why = why; dt_throw(); }
void rn_call(Ctx *c, uint32_t t) {
    if (t >= 0xe0000000u) stop(c, t, 2, "import");
    Slot *s = &tab[slot(t)];
    if (!t || s->addr != t || !s->fn) stop(c, t, 1, "no lifted function");
    if (s->arg) ((void (*)(Ctx *, uint32_t))s->fn)(c, s->arg); else s->fn(c);
}
void rn_ret_slow(Ctx *c, uint32_t at) { if (!c->halt) stop(c, at, 1, "return address changed"); }
WEAK int coop_hero_contact(Ctx *c) { (void)c; return 0; }

static uint8_t *mem, *want[16];
static uint32_t msz, rb[16], rs[16], nr, dirty[1 << 17];
EMSCRIPTEN_KEEPALIVE uint8_t *dt_init(uint32_t sz) { msz = sz; mem = aligned_alloc(65536, sz); memset(mem, 0, sz); return mem; }
EMSCRIPTEN_KEEPALIVE uint8_t *dt_region(uint32_t b, uint32_t sz) { rb[nr] = b; rs[nr] = sz; return want[nr++] = calloc(1, sz); }
EMSCRIPTEN_KEEPALIVE Ctx *dt_ctx(void) { return &ctx; }
EMSCRIPTEN_KEEPALIVE uint32_t *dt_dirty(void) { return dirty; }
EMSCRIPTEN_KEEPALIVE void dt_reset(void) { for (uint32_t k = 0; k < nr; k++) memcpy(mem + rb[k], want[k], rs[k]); }
EMSCRIPTEN_KEEPALIVE void dt_run(uint32_t e) { ctx.mem = mem; ctx.memsz = msz; rn_call(&ctx, e); }
EMSCRIPTEN_KEEPALIVE const char *dt_why(void) { return ctx.why ? ctx.why : ""; }
// Pages that differ from the input.
EMSCRIPTEN_KEEPALIVE uint32_t dt_diff(void) {
    uint32_t n = 0;
    for (uint32_t k = 0; k < nr; k++)
        for (uint32_t o = 0; o < rs[k]; o += 4096)
            if (memcmp(mem + rb[k] + o, want[k] + o, 4096)) dirty[n++] = rb[k] + o;
    return n;
}
int main(void) { return 0; }
