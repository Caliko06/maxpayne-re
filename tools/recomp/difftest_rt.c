// difftest runtime: the lifted images as a library. Imports stop the run so Unicorn and the lifted code
// can be compared at the same point; host/cpu.c answers cpuid for both.
#include <stdarg.h>
#include <stdio.h>
#include "rt.h"

extern const uint32_t rn_fn_count;
extern const uint32_t rn_fn_addr[];
extern void (*const rn_fn_ptr[])(Ctx *);

void rn_call(Ctx *c, uint32_t t) {
    if (t >= 0xe0000000u) { c->halt = 2; c->halt_at = t; c->why = "import"; return; }
    uint32_t lo = 0, hi = rn_fn_count;
    while (lo < hi) {
        uint32_t mid = (lo + hi) / 2;
        if (rn_fn_addr[mid] < t) lo = mid + 1; else hi = mid;
    }
    if (lo < rn_fn_count && rn_fn_addr[lo] == t) { rn_fn_ptr[lo](c); return; }
    c->halt = 1; c->halt_at = t; c->why = "no lifted function";
}
uint64_t rn_rdtsc(Ctx *c) { (void)c; return 0x123456789abcull; }

// Random test data without signaling-NaN floats/doubles (QEMU 5 keeps an sNaN on fld; the SDM quiets it).
#ifdef RN_REF_MAP
unsigned char rn_ref_unmapped[1u << 20];
#endif

// Dwords with a bit of `mask` set (1: half, 7: 7 of 8) become pointers into [lo, lo + span), so a function can follow pointer
// fields past the first level.
void rn_mix_pointers(uint8_t *p, uint32_t n, uint32_t lo, uint32_t span, uint32_t mask) {
    for (uint32_t o = 0; o + 4 <= n; o += 4) {
        uint32_t v;
        memcpy(&v, p + o, 4);
        if (v & mask) {
            v = lo + (v >> 2) % span;
            v &= ~3u;
            memcpy(p + o, &v, 4);
        }
    }
}

void rn_quiet_snans(uint8_t *p, uint32_t n) {
    for (uint32_t o = 0; o + 4 <= n; o += 4) {
        uint32_t v;
        memcpy(&v, p + o, 4);
        if ((v & 0x7f800000u) == 0x7f800000u && (v & 0x7fffffu) && !(v & 0x400000u)) p[o + 2] |= 0x40;
        if (o % 8 == 4) {
            uint64_t q;
            memcpy(&q, p + o - 4, 8);
            if ((q & 0x7ff0000000000000ull) == 0x7ff0000000000000ull && (q & 0xfffffffffffffull) && !(q & 0x8000000000000ull))
                p[o + 2] |= 0x08;
        }
    }
}

// patches.HOST_FUNCS answer "not handled" here: the oracle compares the lifted bodies. Weak, so RN_DT_HOST=1 (difftest.py)
// links host/fast.c over them and compares the host function at the lifted entry instead.
#define WEAK __attribute__((weak))
WEAK int rn_d3dx_convert(Ctx *c) { (void)c; return 0; }
WEAK int rn_ftol(Ctx *c) { (void)c; return 0; }
WEAK int rn_jpeg_idct(Ctx *c) { (void)c; return 0; }
WEAK int rn_jpeg_onepass(Ctx *c) { (void)c; return 0; }
WEAK int rn_jpeg_ycc(Ctx *c) { (void)c; return 0; }
WEAK int rn_jpeg_h2v1(Ctx *c) { (void)c; return 0; }
WEAK int rn_jpeg_row(Ctx *c) { (void)c; return 0; }
WEAK int rn_jpeg_huff(Ctx *c) { (void)c; return 0; }
WEAK int rn_copy_with_scale(Ctx *c) { (void)c; return 0; }
WEAK int rn_grey_alpha(Ctx *c) { (void)c; return 0; }
WEAK int rn_bilinear_scale(Ctx *c) { (void)c; return 0; }
WEAK int rn_new_pixels(Ctx *c) { (void)c; return 0; }
WEAK int rn_memory_copy(Ctx *c) { (void)c; return 0; }
WEAK int rn_jzero_far(Ctx *c) { (void)c; return 0; }
WEAK int rn_speed_log(Ctx *c) { (void)c; return 0; }
WEAK int rn_ldb_import(Ctx *c) { (void)c; return 0; }
WEAK int rn_map_readback(Ctx *c) { (void)c; return 0; }   // host/d3d8 stand-in: the lifted body is what difftest compares
WEAK int rn_longjmp(Ctx *c) { (void)c; return 0; }
WEAK int rn_cheats_key(Ctx *c) { (void)c; return 0; }
WEAK int coop_hero_sweep(Ctx *c) { (void)c; return 0; }
WEAK int rn_menu_item_select(Ctx *c) { (void)c; return 0; }
WEAK int rn_menu_item_enabled(Ctx *c) { (void)c; return 0; }
WEAK int rn_menu_set_toggle(Ctx *c) { (void)c; return 0; }
WEAK int rn_menu_get_toggle(Ctx *c) { (void)c; return 0; }
WEAK int rn_menu_submenu_enabled(Ctx *c) { (void)c; return 0; }
// Co-op event hooks are disabled in randomized Unicorn function comparisons; E2E exercises the real host bridge.
void coop_hit_begin(Ctx *c) { (void)c; }
void coop_hit_end(Ctx *c) { (void)c; }
void coop_dmg_begin(Ctx *c) { (void)c; }
void coop_dmg_commit(Ctx *c) { (void)c; }
void coop_dmg_end(Ctx *c) { (void)c; }
void rn_spin(void) {}   // the reference has no other thread
// What host/fast.c reaches outside a host function under test (RN_DT_HOST=1): a guest call stops the run like an import.
uint32_t call_guest_cdecl(Ctx *c, uint32_t fn, int n, const uint32_t *args) { (void)n; (void)args; c->halt = 2; c->halt_at = fn; c->why = "import"; return 0; }
void gil_slice(void) {}
void rn_threads_live(int d, const char *who) { (void)d; (void)who; }
void rn_log(const char *fmt, ...) { va_list a; va_start(a, fmt); vfprintf(stderr, fmt, a); va_end(a); fputc('\n', stderr); }
