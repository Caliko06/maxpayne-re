// The CPU we present: a Pentium 4 (Northwood, 3.2 GHz, 2003) with an FPU, a TSC and MMX, no SSE/3DNow, so the
// game's CPU checks take its x87 and MMX code paths. MMX is needed: without it rlmfc R_Memory::copy (0x10016730) moves
// 32-byte blocks with fld/fstp qword, and the x87 quiets every signaling-NaN bit pattern it carries (corrupt JPEGs). Its graphics preset reads the brand index: 0x41eff0 scores the
// machine as 0.8 min(cpu, gpu) + 0.2 max; 0x41e9b0 maps EBX & 0xf (table 0x41ea50) to a class, brand 0 = score 0
// and the lowest preset; brand 9 (Pentium 4) scores (MHz - 800) / 2400 with the MHz it times from rdtsc against
// QueryPerformanceCounter (0x41eae0), so rn_rdtsc runs at 3.2 GHz. difftest gives Unicorn the same answers.
#include "rt.h"
#include <stddef.h>

_Thread_local uint32_t rn_mxcsr = 0x1f80u;
uint32_t x2w_mxcsr_get(void) { return rn_mxcsr; }
void x2w_mxcsr_set(uint32_t v) { rn_mxcsr = v; }
double x2w_exp2m1(double v) { return exp2(v) - 1.0; }

#if defined(__wasm32__)
_Static_assert(offsetof(Ctx, r) == 0 && offsetof(Ctx, mem) == 32 && offsetof(Ctx, memsz) == 36 &&
               offsetof(Ctx, ret) == 40 && offsetof(Ctx, fs) == 56 &&
               offsetof(Ctx, cf) == 60 && offsetof(Ctx, zf) == 64 && offsetof(Ctx, sf) == 68 &&
               offsetof(Ctx, of) == 72 && offsetof(Ctx, pf) == 76 && offsetof(Ctx, af) == 84 &&
               offsetof(Ctx, fcw) == 92 && offsetof(Ctx, fsw) == 96 && offsetof(Ctx, ftop) == 100 && offsetof(Ctx, ftag) == 104 &&
               offsetof(Ctx, st) == 112 && offsetof(Ctx, xmm) == 256 && _Alignof(Ctx) == 16,
               "Ctx layout differs from tools/recomp/x2w_rs/src/obj.rs");
#endif

void rn_cpu_ident(uint32_t leaf, uint32_t out[4]) {   // eax, ebx, ecx, edx
    out[0] = out[1] = out[2] = out[3] = 0;
    if (leaf == 0) { out[0] = 1; out[1] = 0x756e6547; out[3] = 0x49656e69; out[2] = 0x6c65746e; }   // "GenuineIntel"
    if (leaf == 1) { out[0] = 0x0f29; out[1] = 0x09; out[3] = 0x00800111; }   // family 15 model 2; brand 9; FPU, TSC, CX8, MMX
}

void rn_cpuid(Ctx *c, uint32_t *a, uint32_t *b, uint32_t *cc, uint32_t *d) {
    uint32_t r[4];
    (void)c;
    rn_cpu_ident(*a, r);
    *a = r[0]; *b = r[1]; *cc = r[2]; *d = r[3];
}

void x2w_cpuid(Ctx *c) {
    uint32_t r[4];
    rn_cpu_ident(c->r[EAX], r);
    c->r[EAX] = r[0]; c->r[EBX] = r[1]; c->r[ECX] = r[2]; c->r[EDX] = r[3];
}
