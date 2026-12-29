// Fixed-function vertex and pixel processing of Direct3D 8 as shader model 1 tokens (host/ffp.h),
// plus data-driven Uber-VS / Uber-PS WGSL emitters that collapse the combinatorial shader explosion.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ffp.h"
#include "gpu.h"
#include "sm1.h"

// ---- a tiny assembler: token encodings of the DirectX 9 "Shader Code Format" docs ------------------------------
typedef struct { uint32_t *t; uint32_t n, cap; } Asm;
static void put(Asm *a, uint32_t v) {
    if (a->n == a->cap) a->t = realloc(a->t, 4 * (a->cap = a->cap ? 2 * a->cap : 256));
    a->t[a->n++] = v;
}
static uint32_t regbits(int type) { return (uint32_t)(type & 7) << 28 | (uint32_t)(type >> 3 & 3) << 11; }
#define XYZW 0xe4u
#define SW(x, y, z, w) ((uint32_t)(x) | (uint32_t)(y) << 2 | (uint32_t)(z) << 4 | (uint32_t)(w) << 6)
#define RX SW(0, 0, 0, 0)
#define RY SW(1, 1, 1, 1)
#define RZ SW(2, 2, 2, 2)
#define RW SW(3, 3, 3, 3)
// Source modifiers (D3DSPSM_*) and destination flags.
enum { M_NONE = 0, M_NEG = 1, M_BIAS = 2, M_BX2 = 4, M_COMP = 6 };
typedef struct { int type, num; uint32_t swz; int mod, rel; } S;
typedef struct { int type, num, mask, sat, shift; } D;
static S s_(int type, int num) { return (S){type, num, XYZW, M_NONE, 0}; }
static S cr_(int num) { return (S){R_CONST, num, XYZW, M_NONE, 1}; }
static S sw(S s, uint32_t swz) { s.swz = swz; return s; }
static S md(S s, int mod) { s.mod = mod; return s; }
static D d_(int type, int num, int mask) { return (D){type, num, mask, 0, 0}; }
static void dst(Asm *a, D d) {
    put(a, 0x80000000u | regbits(d.type) | (uint32_t)d.mask << 16 | (d.sat ? 1u << 20 : 0) | (uint32_t)(d.shift & 15) << 24 | (uint32_t)d.num);
}
static void src(Asm *a, S s) {
    put(a, 0x80000000u | regbits(s.type) | (s.rel ? 1u << 13 : 0) | s.swz << 16 | (uint32_t)s.mod << 24 | (uint32_t)s.num);
}
static void op1(Asm *a, int op, D d, S x) { put(a, (uint32_t)op); dst(a, d); src(a, x); }
static void op2(Asm *a, int op, D d, S x, S y) { put(a, (uint32_t)op); dst(a, d); src(a, x); src(a, y); }
static void op3(Asm *a, int op, D d, S x, S y, S z) { put(a, (uint32_t)op); dst(a, d); src(a, x); src(a, y); src(a, z); }
static void dcl(Asm *a, int usage, int index, int reg) {
    put(a, OP_DCL); put(a, 0x80000000u | (uint32_t)usage | (uint32_t)index << 16); dst(a, d_(R_INPUT, reg, 15));
}
#define R(n) s_(R_TEMP, n)
#define V(n) s_(R_INPUT, n)
#define C(n) s_(R_CONST, n)
#define T(n) s_(R_TEXTURE, n)
#define DR(n, m) d_(R_TEMP, n, m)
enum { MX = 1, MY = 2, MZ = 4, MW = 8, MXYZ = 7, MALL = 15 };

// ---- vertex ------------------------------------------------------------------------------------------------------
// Temps: r0 position / scratch, r1 view normal, r2 view position, r3 diffuse sum, r4 specular sum, r5 ambient sum,
// r6 vector to the light, r7 lit() input, r8 lit() output, r9 distance terms, r10 attenuation x spot, r11 eye vector.
static S material(int src, int cst) { return src == 1 ? V(2) : src == 2 ? V(3) : C(cst); }
uint32_t *ffp_vs(const FfpVs *k, uint32_t *n, const char **why) {
    Asm a = {0};
    put(&a, 0xfffe0101u);                                   // vs_1_1
    dcl(&a, k->pos_usage, 0, 0);
    if (k->normal) dcl(&a, 3, 0, 1);                        // NORMAL
    if (k->diffuse) dcl(&a, 10, 0, 2);                      // COLOR0
    if (k->specular) dcl(&a, 10, 1, 3);                     // COLOR1
    for (int t = 0; t < k->ntex; t++) dcl(&a, 5, t, 4 + t); // TEXCOORDt
    if (k->skin >= 2) dcl(&a, 1, 0, 12);                    // BLENDWEIGHT0
    if (k->skin >= 1) dcl(&a, 2, 0, 13);                    // BLENDINDICES0 (UBYTE4N: bytes / 255)
    S k0 = sw(C(FC_K), RX), k1 = sw(C(FC_K), RZ);          // FC_K = (0, 0.5, 1, 2)
    D opos = d_(R_RASTOUT, 0, MALL);
    if (k->pos == 2) {
        // Pretransformed: screen x, y, window z and 1/w back to clip space for the viewport the backend applies.
        op3(&a, OP_MAD, DR(0, MX | MY), V(0), sw(C(FC_PRE), SW(0, 1, 0, 1)), sw(C(FC_PRE), SW(2, 3, 2, 3)));
        op3(&a, OP_MAD, DR(0, MZ), sw(V(0), RZ), sw(C(FC_PREZ), RX), sw(C(FC_PREZ), RY));
        op1(&a, OP_MOV, DR(0, MW), k1);
        op1(&a, OP_RCP, DR(1, MW), sw(V(0), RW));
        op2(&a, OP_MUL, opos, R(0), sw(R(1), RW));
    } else if (k->skin) {
        // Indexed vertex skinning (1..4 bones/vertex): blend directly into view space (r2 pos, r1 normal), then project.
        // FC_PRE = (765.0, 1.0, 1e-20, 0.0): v13 (b/255) * 765 = 3*b (exact integer palette offset for a0.x).
        static const uint32_t bswz[4] = {RX, RY, RZ, RW};
        op2(&a, OP_MUL, DR(6, MALL), V(13), sw(C(FC_PRE), RX));
        if (k->skin == 1) {
            op1(&a, OP_MOV, d_(R_ADDR, 0, MX), sw(R(6), RX));
            op2(&a, OP_M4x3, DR(2, MXYZ), V(0), cr_(FC_BONES));
            if (k->normal) op2(&a, OP_M3x3, DR(1, MXYZ), V(1), cr_(FC_BONES));
        } else {
            if (k->skin == 2) {
                op1(&a, OP_MOV, DR(7, MX), sw(V(12), RX));
                op2(&a, OP_SUB, DR(7, MY), k1, sw(V(12), RX));
            } else if (k->skin == 3) {
                op1(&a, OP_MOV, DR(7, MX | MY), V(12));
                op2(&a, OP_ADD, DR(7, MW), sw(V(12), RX), sw(V(12), RY));
                op2(&a, OP_SUB, DR(7, MZ), k1, sw(R(7), RW));
            } else {
                op1(&a, OP_MOV, DR(7, MXYZ), V(12));
                op2(&a, OP_ADD, DR(7, MW), sw(V(12), RX), sw(V(12), RY));
                op2(&a, OP_ADD, DR(7, MW), sw(R(7), RW), sw(V(12), RZ));
                op2(&a, OP_SUB, DR(7, MW), k1, sw(R(7), RW));
            }
            for (int b = 0; b < k->skin; b++) {
                op1(&a, OP_MOV, d_(R_ADDR, 0, MX), sw(R(6), bswz[b]));
                op2(&a, OP_M4x3, DR(0, MXYZ), V(0), cr_(FC_BONES));
                if (b == 0) op2(&a, OP_MUL, DR(2, MXYZ), R(0), sw(R(7), bswz[b]));
                else op3(&a, OP_MAD, DR(2, MXYZ), R(0), sw(R(7), bswz[b]), R(2));
                if (k->normal) {
                    op2(&a, OP_M3x3, DR(0, MXYZ), V(1), cr_(FC_BONES));
                    if (b == 0) op2(&a, OP_MUL, DR(1, MXYZ), R(0), sw(R(7), bswz[b]));
                    else op3(&a, OP_MAD, DR(1, MXYZ), R(0), sw(R(7), bswz[b]), R(1));
                }
            }
        }
        op1(&a, OP_MOV, DR(2, MW), k1);
        if (k->normal) {
            op2(&a, OP_DP3, DR(1, MW), R(1), R(1));
            op2(&a, OP_MAX, DR(1, MW), sw(R(1), RW), sw(C(FC_PRE), RZ));
            op1(&a, OP_RSQ, DR(1, MW), sw(R(1), RW));
            op2(&a, OP_MUL, DR(1, MXYZ), R(1), sw(R(1), RW));
        }
        op2(&a, OP_M4x4, opos, R(2), C(FC_WVP));
    } else {
        op2(&a, OP_M4x4, opos, V(0), C(FC_WVP));
    }
    int lit = (k->lighting || k->lights) && k->pos != 2;
    int has_lights = lit && k->lights != 0;
    if ((has_lights || k->fog == 1) && !k->skin) op2(&a, OP_M4x4, DR(2, MALL), V(0), C(FC_WV));
    if (has_lights) {
        if (k->normal) {
            if (!k->skin) {
                op2(&a, OP_M3x3, DR(1, MXYZ), V(1), C(FC_NRM));
                if (k->normalize) {
                    op2(&a, OP_DP3, DR(1, MW), R(1), R(1));
                    op1(&a, OP_RSQ, DR(1, MW), sw(R(1), RW));
                    op2(&a, OP_MUL, DR(1, MXYZ), R(1), sw(R(1), RW));
                }
            }
        } else op1(&a, OP_MOV, DR(1, MALL), k0);            // no normals: N = 0 (only ambient and emissive light)
        op1(&a, OP_MOV, DR(3, MALL), k0);
        if (k->specular_on) op1(&a, OP_MOV, DR(4, MALL), k0);
        op1(&a, OP_MOV, DR(5, MALL), k0);
        if (k->specular_on) {                               // eye vector: -P (local viewer) or (0, 0, -1)
            if (k->localviewer) {
                op2(&a, OP_DP3, DR(11, MW), R(2), R(2));
                op1(&a, OP_RSQ, DR(11, MW), sw(R(11), RW));
                op2(&a, OP_MUL, DR(11, MXYZ), md(R(2), M_NEG), sw(R(11), RW));
            } else {
                op1(&a, OP_MOV, DR(11, MALL), k0);
                op1(&a, OP_MOV, DR(11, MZ), md(k1, M_NEG));
            }
        }
        for (int i = 0; i < 8; i++) {
            if (!(k->lights >> i & 1)) continue;
            int b = FC_LIGHT + FC_LSTEP * i, kind = k->kind[i];
            if (kind == 3) {
                op1(&a, OP_MOV, DR(6, MXYZ), C(b + 4));
                if (k->specular_on) op1(&a, OP_MOV, DR(10, MX), k1);
            } else {
                // L = light position - P, d = |L|, attenuation 1 / (a0 + a1 d + a2 d^2), 0 past the range.
                op2(&a, OP_SUB, DR(6, MXYZ), C(b + 3), R(2));
                op2(&a, OP_DP3, DR(9, MW), R(6), R(6));              // d^2
                op1(&a, OP_RSQ, DR(9, MY), sw(R(9), RW));            // 1/d
                op2(&a, OP_MUL, DR(9, MX), sw(R(9), RW), sw(R(9), RY)); // d
                op2(&a, OP_MUL, DR(6, MXYZ), R(6), sw(R(9), RY));    // unit L
                op3(&a, OP_MAD, DR(10, MX), sw(C(b + 5), RY), sw(R(9), RX), sw(C(b + 5), RX));
                op3(&a, OP_MAD, DR(10, MX), sw(C(b + 5), RZ), sw(R(9), RW), sw(R(10), RX));
                op1(&a, OP_RCP, DR(10, MX), sw(R(10), RX));
                op2(&a, OP_SLT, DR(10, MY), sw(R(9), RX), sw(C(b + 5), RW));
                op2(&a, OP_MUL, DR(10, MX), sw(R(10), RX), sw(R(10), RY));
                if (kind == 2) {
                    // rho = -L . axis; spot = clamp((rho - cos phi/2) / (cos theta/2 - cos phi/2), 0, 1) ^ falloff
                    op2(&a, OP_DP3, DR(9, MZ), md(R(6), M_NEG), C(b + 4));
                    op2(&a, OP_ADD, DR(9, MZ), sw(R(9), RZ), md(sw(C(b + 6), RY), M_NEG));
                    op2(&a, OP_MUL, DR(9, MZ), sw(R(9), RZ), sw(C(b + 6), RW));
                    op2(&a, OP_MAX, DR(9, MZ), sw(R(9), RZ), k0);
                    op2(&a, OP_MIN, DR(9, MZ), sw(R(9), RZ), k1);
                    // Outside the cone spot is 0 whatever the falloff: log(0) * falloff 0 would give exp(0) = 1.
                    op2(&a, OP_SLT, DR(10, MY), k0, sw(R(9), RZ));        // r10.y (range mask, used above) = inside
                    op1(&a, OP_LOG, DR(9, MZ), sw(R(9), RZ));
                    op2(&a, OP_MUL, DR(9, MZ), sw(R(9), RZ), sw(C(b + 6), RZ));
                    op1(&a, OP_EXP, DR(9, MZ), sw(R(9), RZ));
                    op2(&a, OP_MUL, DR(10, MX), sw(R(10), RX), sw(R(9), RZ));
                    op2(&a, OP_MUL, DR(10, MX), sw(R(10), RX), sw(R(10), RY));
                }
            }
            // Diffuse (N.L)+; only emit OP_LIT (d3d_lit with pow + 2 branches) when specular is actually enabled.
            op2(&a, OP_DP3, DR(7, MX), R(1), R(6));
            if (k->specular_on) {
                op2(&a, OP_ADD, DR(0, MXYZ), R(6), R(11));
                op2(&a, OP_DP3, DR(0, MW), R(0), R(0));
                op1(&a, OP_RSQ, DR(0, MW), sw(R(0), RW));
                op2(&a, OP_MUL, DR(0, MXYZ), R(0), sw(R(0), RW));
                op2(&a, OP_DP3, DR(7, MY), R(1), R(0));
                op1(&a, OP_MOV, DR(7, MW), sw(C(FC_MSPEC), RW));     // material power rides in the specular w
                op1(&a, OP_LIT, DR(8, MALL), R(7));
                op2(&a, OP_MUL, DR(8, MY | MZ), R(8), sw(R(10), RX));
                op3(&a, OP_MAD, DR(3, MXYZ), C(b), sw(R(8), RY), R(3));
                op3(&a, OP_MAD, DR(4, MXYZ), C(b + 1), sw(R(8), RZ), R(4));
                op3(&a, OP_MAD, DR(5, MXYZ), C(b + 2), sw(R(10), RX), R(5));
            } else {
                op2(&a, OP_MAX, DR(8, MY), sw(R(7), RX), k0);
                if (kind == 3) {
                    op3(&a, OP_MAD, DR(3, MXYZ), C(b), sw(R(8), RY), R(3));
                    op2(&a, OP_ADD, DR(5, MXYZ), R(5), C(b + 2));
                } else {
                    op2(&a, OP_MUL, DR(8, MY), sw(R(8), RY), sw(R(10), RX));
                    op3(&a, OP_MAD, DR(3, MXYZ), C(b), sw(R(8), RY), R(3));
                    op3(&a, OP_MAD, DR(5, MXYZ), C(b + 2), sw(R(10), RX), R(5));
                }
            }
        }
        // diffuse = emissive + ambient material (global ambient + lights) + diffuse material x diffuse light
        S mdif = material(k->src_diffuse, FC_MDIF), mamb = material(k->src_ambient, FC_MAMB);
        S mspe = material(k->src_specular, FC_MSPEC), memi = material(k->src_emissive, FC_MEMI);
        op2(&a, OP_ADD, DR(5, MXYZ), R(5), C(FC_GAMB));
        op3(&a, OP_MAD, DR(5, MXYZ), R(5), mamb, memi);
        op3(&a, OP_MAD, d_(R_ATTROUT, 0, MXYZ), R(3), mdif, R(5));
        op1(&a, OP_MOV, d_(R_ATTROUT, 0, MW), sw(mdif, RW));
        if (k->specular_on) {
            op2(&a, OP_MUL, d_(R_ATTROUT, 1, MXYZ), R(4), mspe);
            op1(&a, OP_MOV, d_(R_ATTROUT, 1, MW), k0);
        } else if (k->out_d1) op1(&a, OP_MOV, d_(R_ATTROUT, 1, MALL), k0);
    } else if (lit) {
        // LIGHTING=1 with 0 enabled lights: pure ambient + emissive, no WV/NRM/light math.
        S mdif = material(k->src_diffuse, FC_MDIF), mamb = material(k->src_ambient, FC_MAMB);
        S memi = material(k->src_emissive, FC_MEMI);
        op3(&a, OP_MAD, d_(R_ATTROUT, 0, MXYZ), C(FC_GAMB), mamb, memi);
        op1(&a, OP_MOV, d_(R_ATTROUT, 0, MW), sw(mdif, RW));
        if (k->out_d1) op1(&a, OP_MOV, d_(R_ATTROUT, 1, MALL), k0);
    } else {
        op1(&a, OP_MOV, d_(R_ATTROUT, 0, MALL), k->diffuse ? V(2) : k1);    // no diffuse color: opaque white
        if (k->specular) op1(&a, OP_MOV, d_(R_ATTROUT, 1, MALL), V(3));
        else if (k->out_d1) op1(&a, OP_MOV, d_(R_ATTROUT, 1, MALL), k0);
    }
    if (k->fog == 1) op3(&a, OP_MAD, d_(R_RASTOUT, 1, MX), sw(R(2), RZ), sw(C(FC_FOG), RX), sw(C(FC_FOG), RY));
    else if (k->fog == 2) op1(&a, OP_MOV, d_(R_RASTOUT, 1, MX), k->specular ? sw(V(3), RW) : k1);
    // Texture coordinates ("Texture Coordinate Processing", DirectX 8.1 docs): the set or the generated vector, then
    // the stage's D3DTS_TEXTUREn when TEXTURETRANSFORMFLAGS has a count. The input of a transform is the set padded
    // with 1 after its last component ((u, v) -> (u, v, 1, 0)); generated vectors are (x, y, z, 1) in view space.
    int slot = 0;
    for (int t = 0; t < k->nstages; t++) {
        uint32_t set = k->tci[t] & 0xffff, gen = k->tci[t] >> 16;
        int count = k->ttff[t] & 7, proj = k->ttff[t] & 0x10;
        D ot = d_(R_TEXCRDOUT, t, MALL);
        S in = k0;
        if (gen == 1 || gen == 2) {
            if (k->pos == 2 || (gen == 1 && !k->normal)) { *why = "texture coordinate generation without a position or normal"; free(a.t); return NULL; }
            if (gen == 2) {
                if (k->skin) op1(&a, OP_MOV, DR(0, MALL), R(2));
                else op2(&a, OP_M4x4, DR(0, MALL), V(0), C(FC_WV));                 // CAMERASPACEPOSITION
            } else {                                                                // CAMERASPACENORMAL
                if (k->skin) op1(&a, OP_MOV, DR(0, MXYZ), R(1));
                else {
                    op2(&a, OP_M3x3, DR(0, MXYZ), V(1), C(FC_NRM));
                    if (k->normalize) {
                        op2(&a, OP_DP3, DR(0, MW), R(0), R(0));
                        op1(&a, OP_RSQ, DR(0, MW), sw(R(0), RW));
                        op2(&a, OP_MUL, DR(0, MXYZ), R(0), sw(R(0), RW));
                    }
                }
                op1(&a, OP_MOV, DR(0, MW), k1);
            }
            in = R(0);
        } else if (gen) { *why = "texture coordinate generation (D3DTSS_TCI_CAMERASPACEREFLECTIONVECTOR)"; free(a.t); return NULL; }
        else if (set < k->ntex) {
            int dim = k->tdim[set] ? k->tdim[set] : 2;
            if (!count || dim == 4) in = V(4 + (int)set);
            else {
                op1(&a, OP_MOV, DR(0, MALL), k0);
                op1(&a, OP_MOV, DR(0, (1 << dim) - 1), V(4 + (int)set));
                op1(&a, OP_MOV, DR(0, 1 << dim), k1);
                in = R(0);
            }
        }
        if (!count) { op1(&a, OP_MOV, ot, in); continue; }
        if (slot == FC_TEXMN) { *why = "more than two texture transforms"; free(a.t); return NULL; }
        int m = FC_TEXM + 4 * slot++;
        if (!proj || count == 4) { op2(&a, OP_M4x4, ot, in, C(m)); continue; }
        // PROJECTED: the pixel stage divides by the last of the count components; it reads the divisor from w.
        op2(&a, OP_M4x4, DR(7, MALL), in, C(m));
        op1(&a, OP_MOV, ot, sw(R(7), count == 3 ? SW(0, 1, 2, 2) : count == 2 ? SW(0, 1, 1, 1) : RX));
    }
    put(&a, 0x0000ffffu);
    *n = a.n;
    return a.t;
}

// ---- pixel -------------------------------------------------------------------------------------------------------
// D3DTA_* argument: register, then the COMPLEMENT (0x10) and ALPHAREPLICATE (0x20) modifiers.
static S arg(uint32_t ta, int stage, int alpha) {
    S r;
    switch (ta & 15) {
    case 0: r = V(0); break;                                // DIFFUSE
    case 1: r = stage ? R(0) : V(0); break;                 // CURRENT (stage 0: the diffuse color)
    case 2: r = T(stage); break;                            // TEXTURE
    case 3: r = C(0); break;                                // TFACTOR
    case 4: r = V(1); break;                                // SPECULAR
    case 5: r = R(1); break;                                // TEMP
    default: r = V(0);
    }
    if ((ta & 0x20) || alpha) r = sw(r, RW);
    if (ta & 0x10) r = md(r, M_COMP);
    return r;
}
// One operation of a stage into register rd (mask: rgb or alpha). 0 = done, else unsupported.
static int stage_op(Asm *a, uint32_t op, uint32_t a0, uint32_t a1, uint32_t a2, int stage, int rd, int mask, int alpha) {
    D d = DR(rd, mask);
    d.sat = 1;                                              // the stage result is clamped to [0, 1]
    S x = arg(a1, stage, alpha), y = arg(a2, stage, alpha), z = arg(a0, stage, alpha);
    S half = sw(C(1), RY), one = sw(C(1), RZ);
    switch (op) {
    case 2: op1(a, OP_MOV, d, x); return 0;                 // SELECTARG1
    case 3: op1(a, OP_MOV, d, y); return 0;                 // SELECTARG2
    case 4: op2(a, OP_MUL, d, x, y); return 0;              // MODULATE
    case 5: d.shift = 1; op2(a, OP_MUL, d, x, y); return 0; // MODULATE2X
    case 6: d.shift = 2; op2(a, OP_MUL, d, x, y); return 0; // MODULATE4X
    case 7: op2(a, OP_ADD, d, x, y); return 0;              // ADD
    case 8: op2(a, OP_ADD, d, x, md(y, y.mod ? y.mod : M_BIAS)); return y.mod ? 1 : 0;   // ADDSIGNED: x + y - 0.5
    case 9: d.shift = 1; op2(a, OP_ADD, d, x, md(y, M_BIAS)); return y.mod ? 1 : 0;      // ADDSIGNED2X
    case 10: op2(a, OP_SUB, d, x, y); return 0;             // SUBTRACT
    case 11: op3(a, OP_MAD, d, x, md(y, M_COMP), y); return y.mod ? 1 : 0;               // ADDSMOOTH: x + y - xy
    case 12: case 13: case 14: case 16: {                   // BLEND{DIFFUSE,TEXTURE,FACTOR,CURRENT}ALPHA
        S f = sw(op == 12 ? V(0) : op == 13 ? T(stage) : op == 14 ? C(0) : stage ? R(0) : V(0), RW);
        op3(a, OP_LRP, d, f, x, y);
        return 0;
    }
    case 15: op3(a, OP_MAD, d, y, md(sw(T(stage), RW), M_COMP), x); return 0;           // BLENDTEXTUREALPHAPM
    case 18: op3(a, OP_MAD, d, sw(x, RW), y, x); return 0;                               // MODULATEALPHA_ADDCOLOR
    case 19: op3(a, OP_MAD, d, x, y, sw(x, RW)); return 0;                               // MODULATECOLOR_ADDALPHA
    case 20: op3(a, OP_MAD, d, md(sw(x, RW), M_COMP), y, x); return 0;                   // MODULATEINVALPHA_ADDCOLOR
    case 21: op3(a, OP_MAD, d, md(x, M_COMP), y, sw(x, RW)); return 0;                   // MODULATEINVCOLOR_ADDALPHA
    case 24: op2(a, OP_DP3, DR(rd, 15), md(x, M_BX2), md(y, M_BX2)); return x.mod || y.mod; // DOTPRODUCT3 (all channels)
    case 25: op3(a, OP_MAD, d, x, y, z); return 0;          // MULTIPLYADD: a1 * a2 + a0
    case 26: op3(a, OP_LRP, d, z, x, y); return 0;          // LERP: a0 * a1 + (1 - a0) * a2
    }
    (void)half; (void)one;
    return 1;
}
uint32_t *ffp_ps(const FfpPs *k, uint32_t *n, const char **why) {
    Asm a = {0};
    put(&a, 0xffff0101u);                                   // ps_1_1
    // A PROJECTED stage carries D3DSI_TEXLD_PROJECT (bit 16) on its tex: the sample divides by the coordinate's w.
    for (int s = 0; s < k->n; s++) if (k->st[s].tex) { put(&a, OP_TEX | (k->st[s].proj ? 1u << 16 : 0)); dst(&a, d_(R_TEXTURE, s, MALL)); }
    // c1 = (0, 0.5, 1, 2), defined here.
    put(&a, OP_DEF); dst(&a, d_(R_CONST, 1, MALL));
    float kv[4] = {0, .5f, 1, 2};
    for (int i = 0; i < 4; i++) { uint32_t b; memcpy(&b, &kv[i], 4); put(&a, b); }
    op1(&a, OP_MOV, DR(0, MALL), V(0));                     // CURRENT starts as the diffuse color
    for (int s = 0; s < k->n; s++) {
        const FfpStage *t = &k->st[s];
        if (t->cop == 1) break;                             // DISABLE ends the cascade
        int rd = t->result == 5 ? 1 : 0;                    // RESULTARG: CURRENT or TEMP
        if (stage_op(&a, t->cop, t->ca0, t->ca1, t->ca2, s, rd, MXYZ, 0)) { *why = "a texture stage COLOROP"; free(a.t); return NULL; }
        uint32_t aop = t->aop == 1 ? 3 : t->aop;            // ALPHAOP DISABLE keeps the alpha (SELECTARG2 = CURRENT)
        uint32_t aa2 = t->aop == 1 ? 1 : t->aa2;
        if (stage_op(&a, aop, t->aa0, t->aa1, aa2, s, rd, MW, 1)) { *why = "a texture stage ALPHAOP"; free(a.t); return NULL; }
    }
    if (k->specular_add) { D d = DR(0, MXYZ); d.sat = 1; op2(&a, OP_ADD, d, R(0), V(1)); }
    put(&a, 0x0000ffffu);
    *n = a.n;
    return a.t;
}

// ---- data-driven Uber-FFP WGSL emitters (zero combinatorial permutation explosion) -------------------------------
typedef struct { char *p; size_t n, cap; } UBuf;
static void uemit(UBuf *b, const char *fmt, ...) {
    va_list ap;
    for (;;) {
        va_start(ap, fmt);
        int k = vsnprintf(b->p + b->n, b->cap - b->n, fmt, ap);
        va_end(ap);
        if (k < 0) return;
        if (b->n + (size_t)k < b->cap) { b->n += (size_t)k; return; }
        b->cap = b->cap ? b->cap * 2 : 4096;
        while (b->n + (size_t)k >= b->cap) b->cap *= 2;
        b->p = realloc(b->p, b->cap);
    }
}

// Uber-VS: keyed ONLY by vertex input layout (pos_usage, normal, diffuse, specular, ntex, skin_attrs).
// Reads per-draw flags packed in u.c[11] (FC_K):
//   x (vf0): bits 0..1 pos_mode (1=XYZRHW), 2..4 skin (0..4), 5 lighting, 6..9 nlights (0..8), 10 specular_on,
//            11 localviewer, 12 normalize, 13..14 fog (0..2), 15..16 src_dif, 17..18 src_amb, 19..20 src_spec,
//            21..22 src_emi, 23..25 nstages
//   y (vf1): 8 x 2-bit light kinds (1=point, 2=spot, 3=dir)
//   z (vf2): stage 0 (low 16) + stage 1 (high 16): bits 0..2 set, 3..4 gen, 5..7 dim, 8..10 ttff_cnt, 11 proj, 12 mslot
char *ffp_uber_vs_wgsl(uint8_t pos_usage, uint8_t normal, uint8_t diffuse, uint8_t specular,
                       uint8_t ntex, uint8_t skin_attrs, uint32_t inputs[16]) {
    memset(inputs, 0, 16 * sizeof(uint32_t));
    inputs[0] = (1u << 31) | ((uint32_t)pos_usage << 8) | 0u;
    if (normal) inputs[1] = (1u << 31) | (3u << 8) | 0u;
    if (diffuse) inputs[2] = (1u << 31) | (10u << 8) | 0u;
    if (specular) inputs[3] = (1u << 31) | (10u << 8) | 1u;
    for (int t = 0; t < ntex && t < 4; t++) inputs[4 + t] = (1u << 31) | (5u << 8) | (uint32_t)t;
    if (skin_attrs >= 2) inputs[12] = (1u << 31) | (1u << 8) | 0u;
    if (skin_attrs >= 1) inputs[13] = (1u << 31) | (2u << 8) | 0u;

    UBuf b = {malloc(8192), 0, 8192};
    b.p[0] = 0;
    uemit(&b,
        "struct U { c: array<vec4f, %d>, pc: array<vec4f, 8>, hp: vec4f, fogc: vec4f, af: vec4u, ar: vec4f };\n"
        "@group(0) @binding(0) var<uniform> u: U;\n"
        "fn d3d_inf() -> f32 { return bitcast<f32>(0x7f800000u | u.af.z); }\n"
        "fn d3d_rcp(x: f32) -> f32 { if (x == 1.0) { return 1.0; } if (x == 0.0) { return d3d_inf(); } return 1.0 / x; }\n",
        GPU_NVC);
    if (pos_usage != 9) {
        uemit(&b,
            "fn d3d_rsq(x0: f32) -> f32 { let x: f32 = abs(x0); if (x == 1.0) { return 1.0; } if (x == 0.0) { return d3d_inf(); } return inverseSqrt(x); }\n"
            "fn d3d_log(x: f32) -> f32 { if (x == 0.0) { return -3.4028234e38; } return log2(abs(x)); }\n"
            "fn d3d_lit(s: vec4f) -> vec4f { var d: vec4f = vec4f(1.0, 0.0, 0.0, 1.0); let p: f32 = clamp(s.w, -127.9961, 127.9961);"
            " if (s.x > 0.0) { d.y = s.x; if (s.y > 0.0) { d.z = pow(s.y, p); } } return d; }\n"
            "fn mat_src(s: u32, cst: vec4f, v2: vec4f, v3: vec4f) -> vec4f { if (s == 1u) { return v2; } if (s == 2u) { return v3; } return cst; }\n");
    }
    uemit(&b,
        "struct VO { @builtin(position) pos: vec4f, @location(0) d0: vec4f, @location(1) d1: vec4f,"
        " @location(2) t0: vec4f, @location(3) t1: vec4f, @location(4) fog: f32 };\n"
        "struct VI { @builtin(vertex_index) vid: u32");
    for (int k = 0; k < 16; k++) if (inputs[k]) uemit(&b, ", @location(%d) v%d: vec4f", k, k);
    uemit(&b, " };\n");

    // Helper for texture coordinate stage computation (keeps main compact and readable).
    uemit(&b,
        "fn calc_tc(tc: u32, vp: vec4f, vn: vec3f, has_vp: bool, has_vn: bool, v0: vec4f, v1: vec4f,"
        " t0: vec4f, t1: vec4f, t2: vec4f, t3: vec4f, ntex: u32, norm_n: bool) -> vec4f {\n"
        "  let tset: u32 = tc & 7u;\n"
        "  let gen: u32 = (tc >> 3u) & 3u;\n"
        "  let dim: u32 = (tc >> 5u) & 7u;\n"
        "  let cnt: u32 = (tc >> 8u) & 7u;\n"
        "  let proj: u32 = (tc >> 11u) & 1u;\n"
        "  let mslot: u32 = (tc >> 12u) & 1u;\n"
        "  var inp: vec4f = vec4f(0.0);\n"
        "  if (gen == 2u) {\n"
        "    if (has_vp) { inp = vp; }\n"
        "    else { inp = vec4f(dot(v0, u.c[4]), dot(v0, u.c[5]), dot(v0, u.c[6]), dot(v0, u.c[7])); }\n"
        "  } else if (gen == 1u) {\n"
        "    var gn: vec3f = vn;\n"
        "    if (!has_vn) {\n"
        "      gn = vec3f(dot(v1.xyz, u.c[8].xyz), dot(v1.xyz, u.c[9].xyz), dot(v1.xyz, u.c[10].xyz));\n"
        "      if (norm_n) { gn = gn * inverseSqrt(max(dot(gn, gn), 1e-20)); }\n"
        "    }\n"
        "    inp = vec4f(gn, 1.0);\n"
        "  } else if (tset < ntex) {\n"
        "    var tv: vec4f = t0;\n"
        "    if (tset == 1u) { tv = t1; } else if (tset == 2u) { tv = t2; } else if (tset == 3u) { tv = t3; }\n"
        "    if (cnt == 0u || dim == 4u) { inp = tv; }\n"
        "    else if (dim == 1u) { inp = vec4f(tv.x, 1.0, 0.0, 0.0); }\n"
        "    else if (dim == 3u) { inp = vec4f(tv.xyz, 1.0); }\n"
        "    else { inp = vec4f(tv.xy, 1.0, 0.0); }\n"
        "  }\n"
        "  if (cnt == 0u) { return inp; }\n"
        "  let m: i32 = 76 + 4 * i32(mslot);\n"
        "  var r: vec4f = vec4f(dot(inp, u.c[m]), dot(inp, u.c[m + 1]), dot(inp, u.c[m + 2]), dot(inp, u.c[m + 3]));\n"
        "  if (proj != 0u && cnt < 4u) {\n"
        "    if (cnt == 3u) { r = vec4f(r.x, r.y, r.z, r.z); }\n"
        "    else if (cnt == 2u) { r = vec4f(r.x, r.y, r.y, r.y); }\n"
        "    else { r = vec4f(r.x, r.x, r.x, r.x); }\n"
        "  }\n"
        "  return r;\n"
        "}\n");

    uemit(&b, "@vertex fn main(i: VI) -> VO {\n  var o: VO;\n");
    uemit(&b, "  let vf0: u32 = bitcast<u32>(u.c[11].x);\n");
    uemit(&b, "  let vf1: u32 = bitcast<u32>(u.c[11].y);\n");
    uemit(&b, "  let vf2: u32 = bitcast<u32>(u.c[11].z);\n");
    uemit(&b, "  let v1: vec4f = %s;\n", normal ? "i.v1" : "vec4f(0.0)");
    uemit(&b, "  let v2: vec4f = %s;\n", diffuse ? "i.v2" : "vec4f(1.0)");
    uemit(&b, "  let v3: vec4f = %s;\n", specular ? "i.v3" : "vec4f(0.0)");
    uemit(&b, "  let vt0: vec4f = %s;\n", ntex > 0 ? "i.v4" : "vec4f(0.0)");
    uemit(&b, "  let vt1: vec4f = %s;\n", ntex > 1 ? "i.v5" : "vec4f(0.0)");
    uemit(&b, "  let vt2: vec4f = %s;\n", ntex > 2 ? "i.v6" : "vec4f(0.0)");
    uemit(&b, "  let vt3: vec4f = %s;\n", ntex > 3 ? "i.v7" : "vec4f(0.0)");
    uemit(&b, "  var vp: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);\n  var vn: vec3f = vec3f(0.0);\n");
    uemit(&b, "  var has_vp: bool = false;\n  var has_vn: bool = false;\n");
    uemit(&b, "  let fog_mode: u32 = (vf0 >> 13u) & 3u;\n");
    uemit(&b, "  let norm_n: bool = ((vf0 >> 12u) & 1u) != 0u;\n");

    if (pos_usage == 9) {
        // Pretransformed XYZRHW (2D HUD / overlays)
        uemit(&b,
            "  let px: f32 = i.v0.x * u.c[18].x + u.c[18].z;\n"
            "  let py: f32 = i.v0.y * u.c[18].y + u.c[18].w;\n"
            "  let pz: f32 = i.v0.z * u.c[19].x + u.c[19].y;\n"
            "  let rhw: f32 = d3d_rcp(i.v0.w);\n"
            "  o.pos = vec4f(px, py, pz, 1.0) * rhw;\n"
            "  o.d0 = v2;\n"
            "  o.d1 = v3;\n"
            "  if (fog_mode == 2u) { o.fog = %s; } else { o.fog = 1.0; }\n",
            specular ? "clamp(v3.w, 0.0, 1.0)" : "1.0");
    } else {
        if (skin_attrs > 0) {
            uemit(&b, "  let skin: u32 = (vf0 >> 2u) & 7u;\n");
            uemit(&b, "  if (skin > 0u) {\n");
            uemit(&b, "    let bi: vec4f = i.v13 * u.c[18].x;\n");
            uemit(&b, "    if (skin == 1u) {\n");
            uemit(&b, "      let idx0: i32 = clamp(84 + i32(floor(bi.x + 0.5)), 0, 241);\n");
            uemit(&b, "      vp = vec4f(dot(i.v0, u.c[idx0]), dot(i.v0, u.c[idx0 + 1]), dot(i.v0, u.c[idx0 + 2]), 1.0);\n");
            if (normal) uemit(&b, "      vn = vec3f(dot(v1.xyz, u.c[idx0].xyz), dot(v1.xyz, u.c[idx0 + 1].xyz), dot(v1.xyz, u.c[idx0 + 2].xyz));\n");
            uemit(&b, "    }");
            if (skin_attrs >= 2) {
                uemit(&b,
                    " else {\n"
                    "      var bw: vec4f = vec4f(0.0);\n"
                    "      if (skin == 2u) { bw = vec4f(i.v12.x, 1.0 - i.v12.x, 0.0, 0.0); }\n"
                    "      else if (skin == 3u) { bw = vec4f(i.v12.x, i.v12.y, 1.0 - (i.v12.x + i.v12.y), 0.0); }\n"
                    "      else { bw = vec4f(i.v12.x, i.v12.y, i.v12.z, 1.0 - (i.v12.x + i.v12.y + i.v12.z)); }\n"
                    "      var sp: vec3f = vec3f(0.0);\n"
                    "      for (var bk: u32 = 0u; bk < 4u; bk = bk + 1u) {\n"
                    "        if (bk >= skin) { break; }\n"
                    "        var b_i: f32 = bi.x; var b_w: f32 = bw.x;\n"
                    "        if (bk == 1u) { b_i = bi.y; b_w = bw.y; }\n"
                    "        else if (bk == 2u) { b_i = bi.z; b_w = bw.z; }\n"
                    "        else if (bk == 3u) { b_i = bi.w; b_w = bw.w; }\n"
                    "        let idx: i32 = clamp(84 + i32(floor(b_i + 0.5)), 0, 241);\n"
                    "        sp = sp + vec3f(dot(i.v0, u.c[idx]), dot(i.v0, u.c[idx + 1]), dot(i.v0, u.c[idx + 2])) * b_w;\n");
                if (normal) uemit(&b,
                    "        vn = vn + vec3f(dot(v1.xyz, u.c[idx].xyz), dot(v1.xyz, u.c[idx + 1].xyz), dot(v1.xyz, u.c[idx + 2].xyz)) * b_w;\n");
                uemit(&b,
                    "      }\n"
                    "      vp = vec4f(sp, 1.0);\n"
                    "    }\n");
            } else {
                uemit(&b, "\n");
            }
            if (normal) uemit(&b, "    vn = vn * inverseSqrt(max(dot(vn, vn), u.c[18].z));\n    has_vn = true;\n");
            uemit(&b, "    has_vp = true;\n");
            uemit(&b, "    o.pos = vec4f(dot(vp, u.c[0]), dot(vp, u.c[1]), dot(vp, u.c[2]), dot(vp, u.c[3]));\n");
            uemit(&b, "  } else {\n");
            uemit(&b, "    o.pos = vec4f(dot(i.v0, u.c[0]), dot(i.v0, u.c[1]), dot(i.v0, u.c[2]), dot(i.v0, u.c[3]));\n");
            uemit(&b, "  }\n");
        } else {
            uemit(&b, "  o.pos = vec4f(dot(i.v0, u.c[0]), dot(i.v0, u.c[1]), dot(i.v0, u.c[2]), dot(i.v0, u.c[3]));\n");
        }

        // Lighting
        uemit(&b,
            "  let lit: bool = ((vf0 >> 5u) & 1u) != 0u;\n"
            "  let nlights: u32 = (vf0 >> 6u) & 15u;\n"
            "  let spec_on: bool = ((vf0 >> 10u) & 1u) != 0u;\n"
            "  let loc_v: bool = ((vf0 >> 11u) & 1u) != 0u;\n"
            "  if (((lit && nlights > 0u) || fog_mode == 1u) && !has_vp) {\n"
            "    vp = vec4f(dot(i.v0, u.c[4]), dot(i.v0, u.c[5]), dot(i.v0, u.c[6]), dot(i.v0, u.c[7]));\n"
            "    has_vp = true;\n"
            "  }\n"
            "  if (lit && nlights > 0u) {\n");
        if (normal) {
            uemit(&b,
                "    if (!has_vn) {\n"
                "      vn = vec3f(dot(v1.xyz, u.c[8].xyz), dot(v1.xyz, u.c[9].xyz), dot(v1.xyz, u.c[10].xyz));\n"
                "      if (norm_n) { vn = vn * d3d_rsq(dot(vn, vn)); }\n"
                "      has_vn = true;\n"
                "    }\n");
        }
        uemit(&b,
            "    var dif_s: vec3f = vec3f(0.0);\n"
            "    var spc_s: vec3f = vec3f(0.0);\n"
            "    var amb_s: vec3f = vec3f(0.0);\n"
            "    var eye: vec3f = vec3f(0.0, 0.0, -1.0);\n"
            "    if (spec_on && loc_v) { eye = -vp.xyz * d3d_rsq(dot(vp.xyz, vp.xyz)); }\n"
            "    for (var li: u32 = 0u; li < 8u; li = li + 1u) {\n"
            "      if (li >= nlights) { break; }\n"
            "      let lb: i32 = 20 + 7 * i32(li);\n"
            "      let kind: u32 = (vf1 >> (li * 2u)) & 3u;\n"
            "      var L: vec3f = vec3f(0.0);\n"
            "      var att: f32 = 1.0;\n"
            "      if (kind == 3u) {\n"
            "        L = u.c[lb + 4].xyz;\n"
            "      } else {\n"
            "        let lv: vec3f = u.c[lb + 3].xyz - vp.xyz;\n"
            "        let d2: f32 = dot(lv, lv);\n"
            "        let id: f32 = d3d_rsq(d2);\n"
            "        let dist: f32 = d2 * id;\n"
            "        L = lv * id;\n"
            "        let ac: vec4f = u.c[lb + 5];\n"
            "        att = d3d_rcp(ac.x + ac.y * dist + ac.z * d2);\n"
            "        if (dist >= ac.w) { att = 0.0; }\n"
            "        if (kind == 2u) {\n"
            "          let sc: vec4f = u.c[lb + 6];\n"
            "          let rho: f32 = dot(-L, u.c[lb + 4].xyz);\n"
            "          let sp: f32 = clamp((rho - sc.y) * sc.w, 0.0, 1.0);\n"
            "          if (sp > 0.0) { att = att * exp2(d3d_log(sp) * sc.z); } else { att = 0.0; }\n"
            "        }\n"
            "      }\n"
            "      let ndl: f32 = dot(vn, L);\n"
            "      if (spec_on) {\n"
            "        let hv: vec3f = L + eye;\n"
            "        let h: vec3f = hv * d3d_rsq(dot(hv, hv));\n"
            "        let lr: vec4f = d3d_lit(vec4f(ndl, dot(vn, h), 0.0, u.c[14].w));\n"
            "        dif_s = dif_s + u.c[lb].xyz * (lr.y * att);\n"
            "        spc_s = spc_s + u.c[lb + 1].xyz * (lr.z * att);\n"
            "        amb_s = amb_s + u.c[lb + 2].xyz * att;\n"
            "      } else {\n"
            "        let df: f32 = max(ndl, 0.0) * att;\n"
            "        dif_s = dif_s + u.c[lb].xyz * df;\n"
            "        amb_s = amb_s + u.c[lb + 2].xyz * att;\n"
            "      }\n"
            "    }\n"
            "    let mdif: vec4f = mat_src((vf0 >> 15u) & 3u, u.c[12], v2, v3);\n"
            "    let mamb: vec4f = mat_src((vf0 >> 17u) & 3u, u.c[13], v2, v3);\n"
            "    let mspe: vec4f = mat_src((vf0 >> 19u) & 3u, u.c[14], v2, v3);\n"
            "    let memi: vec4f = mat_src((vf0 >> 21u) & 3u, u.c[15], v2, v3);\n"
            "    o.d0 = vec4f(dif_s * mdif.xyz + (amb_s + u.c[16].xyz) * mamb.xyz + memi.xyz, mdif.w);\n"
            "    if (spec_on) { o.d1 = vec4f(spc_s * mspe.xyz, 0.0); } else { o.d1 = vec4f(0.0); }\n"
            "  } else if (lit) {\n"
            "    let mdif: vec4f = mat_src((vf0 >> 15u) & 3u, u.c[12], v2, v3);\n"
            "    let mamb: vec4f = mat_src((vf0 >> 17u) & 3u, u.c[13], v2, v3);\n"
            "    let memi: vec4f = mat_src((vf0 >> 21u) & 3u, u.c[15], v2, v3);\n"
            "    o.d0 = vec4f(u.c[16].xyz * mamb.xyz + memi.xyz, mdif.w);\n"
            "    o.d1 = vec4f(0.0);\n"
            "  } else {\n"
            "    o.d0 = v2;\n"
            "    o.d1 = v3;\n"
            "  }\n"
            "  if (fog_mode == 1u) { o.fog = clamp(vp.z * u.c[17].x + u.c[17].y, 0.0, 1.0); }\n"
            "  else if (fog_mode == 2u) { o.fog = %s; }\n"
            "  else { o.fog = 1.0; }\n",
            specular ? "clamp(v3.w, 0.0, 1.0)" : "1.0");
    }

    uemit(&b,
        "  let nstages: u32 = (vf0 >> 23u) & 7u;\n"
        "  if (nstages > 0u) { o.t0 = calc_tc(vf2 & 65535u, vp, vn, has_vp, has_vn, i.v0, v1, vt0, vt1, vt2, vt3, %uu, norm_n); }\n"
        "  else { o.t0 = vec4f(0.0); }\n"
        "  if (nstages > 1u) { o.t1 = calc_tc(vf2 >> 16u, vp, vn, has_vp, has_vn, i.v0, v1, vt0, vt1, vt2, vt3, %uu, norm_n); }\n"
        "  else { o.t1 = vec4f(0.0); }\n"
        "  o.d0 = clamp(o.d0, vec4f(0.0), vec4f(1.0));\n"
        "  o.d1 = clamp(o.d1, vec4f(0.0), vec4f(1.0));\n"
        "  o.pos.x = o.pos.x + u.hp.x * o.pos.w;\n"
        "  o.pos.y = o.pos.y - u.hp.y * o.pos.w;\n"
        "  return o;\n}\n",
        (unsigned)ntex, (unsigned)ntex);
    return b.p;
}

// Uber-PS: keyed ONLY by 2-bit tex_mask (0..3 -> 4 modules total for the entire game).
// Reads u.pc[0] = TEXTUREFACTOR, u.pc[1] = (nstages, specular_add, proj_mask, 0) as u32 bits,
// u.pc[2 + s] = (cop | aop<<8 | res<<16, ca1 | ca2<<8 | ca0<<16, aa1 | aa2<<8 | aa0<<16, 0) as u32 bits,
// plus u.fogc, u.af (x=alphafunc, y=fog_on), u.ar (x=alpharef).
char *ffp_uber_ps_wgsl(uint8_t tex_mask) {
    UBuf b = {malloc(8192), 0, 8192};
    b.p[0] = 0;
    uemit(&b,
        "struct U { c: array<vec4f, %d>, pc: array<vec4f, 8>, hp: vec4f, fogc: vec4f, af: vec4u, ar: vec4f };\n"
        "@group(0) @binding(0) var<uniform> u: U;\n", GPU_NVC);
    for (int k = 0; k < 2; k++) {
        if (tex_mask >> k & 1) {
            uemit(&b,
                "@group(1) @binding(%d) var s%d: sampler;\n"
                "@group(1) @binding(%d) var x%d: texture_2d<f32>;\n",
                2 * k, k, 2 * k + 1, k);
        }
    }
    uemit(&b,
        "struct VO { @builtin(position) pos: vec4f, @location(0) d0: vec4f, @location(1) d1: vec4f,"
        " @location(2) t0: vec4f, @location(3) t1: vec4f, @location(4) fog: f32 };\n"
        "fn d3d_cmp(f: u32, a: f32, r: f32) -> bool {\n"
        "  switch (f) {\n"
        "    case 1u: { return false; }\n"
        "    case 2u: { return a < r; }\n"
        "    case 3u: { return a == r; }\n"
        "    case 4u: { return a <= r; }\n"
        "    case 5u: { return a > r; }\n"
        "    case 6u: { return a != r; }\n"
        "    case 7u: { return a >= r; }\n"
        "    default: { return true; }\n"
        "  }\n"
        "}\n"
        "fn ffp_arg(ta: u32, d0: vec4f, d1: vec4f, r0: vec4f, r1: vec4f, tx: vec4f, tf: vec4f, st: u32, is_a: bool) -> vec4f {\n"
        "  var r: vec4f = d0;\n"
        "  let sel: u32 = ta & 15u;\n"
        "  if (sel == 1u) { if (st != 0u) { r = r0; } else { r = d0; } }\n"
        "  else if (sel == 2u) { r = tx; }\n"
        "  else if (sel == 3u) { r = tf; }\n"
        "  else if (sel == 4u) { r = d1; }\n"
        "  else if (sel == 5u) { r = r1; }\n"
        "  if (is_a || ((ta & 32u) != 0u)) { r = vec4f(r.w); }\n"
        "  if ((ta & 16u) != 0u) { r = vec4f(1.0) - r; }\n"
        "  return r;\n"
        "}\n"
        "fn ffp_op(op: u32, x: vec4f, y: vec4f, z: vec4f, d0: vec4f, r0: vec4f, tx: vec4f, tf: vec4f, st: u32) -> vec4f {\n"
        "  var r: vec4f = x;\n"
        "  switch (op) {\n"
        "    case 2u: { return clamp(x, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 3u: { return clamp(y, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 4u: { return clamp(x * y, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 5u: { return clamp(x * y * 2.0, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 6u: { return clamp(x * y * 4.0, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 7u: { return clamp(x + y, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 8u: { return clamp(x + y - vec4f(0.5), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 9u: { return clamp((x + y - vec4f(0.5)) * 2.0, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 10u: { return clamp(x - y, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 11u: { return clamp(x + y - x * y, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 12u: { return clamp(mix(y, x, d0.w), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 13u: { return clamp(mix(y, x, tx.w), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 14u: { return clamp(mix(y, x, tf.w), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 15u: { return clamp(y * (1.0 - tx.w) + x, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 16u: { let f: f32 = select(d0.w, r0.w, st != 0u); return clamp(mix(y, x, f), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 18u: { return clamp(vec4f(x.w) * y + x, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 19u: { return clamp(x * y + vec4f(x.w), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 20u: { return clamp(vec4f(1.0 - x.w) * y + x, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 21u: { return clamp((vec4f(1.0) - x) * y + vec4f(x.w), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 24u: { let dx: vec3f = x.xyz * 2.0 - vec3f(1.0); let dy: vec3f = y.xyz * 2.0 - vec3f(1.0); return clamp(vec4f(dot(dx, dy)), vec4f(0.0), vec4f(1.0)); }\n"
        "    case 25u: { return clamp(x * y + z, vec4f(0.0), vec4f(1.0)); }\n"
        "    case 26u: { return clamp(mix(y, x, z), vec4f(0.0), vec4f(1.0)); }\n"
        "    default: { return clamp(r, vec4f(0.0), vec4f(1.0)); }\n"
        "  }\n"
        "}\n"
        "@fragment fn main(i: VO) -> @location(0) vec4f {\n"
        "  let nstages: u32 = bitcast<u32>(u.pc[1].x);\n"
        "  let spec_add: u32 = bitcast<u32>(u.pc[1].y);\n"
        "  let proj_mask: u32 = bitcast<u32>(u.pc[1].z);\n");
    if (tex_mask & 1) {
        uemit(&b,
            "  var uv0: vec2f = i.t0.xy;\n"
            "  if ((proj_mask & 1u) != 0u) { uv0 = i.t0.xy / i.t0.w; }\n"
            "  let t0: vec4f = textureSample(x0, s0, uv0);\n");
    } else {
        uemit(&b, "  let t0: vec4f = vec4f(0.0);\n");
    }
    if (tex_mask & 2) {
        uemit(&b,
            "  var uv1: vec2f = i.t1.xy;\n"
            "  if ((proj_mask & 2u) != 0u) { uv1 = i.t1.xy / i.t1.w; }\n"
            "  let t1: vec4f = textureSample(x1, s1, uv1);\n");
    } else {
        uemit(&b, "  let t1: vec4f = vec4f(0.0);\n");
    }
    uemit(&b,
        "  let d0: vec4f = i.d0;\n"
        "  let d1: vec4f = i.d1;\n"
        "  let tf: vec4f = u.pc[0];\n"
        "  var r0: vec4f = d0;\n"
        "  var r1: vec4f = vec4f(0.0);\n"
        "  if (nstages > 0u) {\n"
        "    let p0: u32 = bitcast<u32>(u.pc[2].x);\n"
        "    let c0: u32 = bitcast<u32>(u.pc[2].y);\n"
        "    let a0: u32 = bitcast<u32>(u.pc[2].z);\n"
        "    let cx: vec4f = ffp_arg(c0 & 255u, d0, d1, r0, r1, t0, tf, 0u, false);\n"
        "    let cy: vec4f = ffp_arg((c0 >> 8u) & 255u, d0, d1, r0, r1, t0, tf, 0u, false);\n"
        "    let cz: vec4f = ffp_arg((c0 >> 16u) & 255u, d0, d1, r0, r1, t0, tf, 0u, false);\n"
        "    let cr: vec4f = ffp_op(p0 & 255u, cx, cy, cz, d0, r0, t0, tf, 0u);\n"
        "    let ax: vec4f = ffp_arg(a0 & 255u, d0, d1, r0, r1, t0, tf, 0u, true);\n"
        "    let ay: vec4f = ffp_arg((a0 >> 8u) & 255u, d0, d1, r0, r1, t0, tf, 0u, true);\n"
        "    let az: vec4f = ffp_arg((a0 >> 16u) & 255u, d0, d1, r0, r1, t0, tf, 0u, true);\n"
        "    let ar: vec4f = ffp_op((p0 >> 8u) & 255u, ax, ay, az, d0, r0, t0, tf, 0u);\n"
        "    let out0: vec4f = vec4f(cr.xyz, ar.w);\n"
        "    if ((p0 & 65536u) != 0u) { r1 = out0; } else { r0 = out0; }\n"
        "  }\n"
        "  if (nstages > 1u) {\n"
        "    let p1: u32 = bitcast<u32>(u.pc[3].x);\n"
        "    let c1: u32 = bitcast<u32>(u.pc[3].y);\n"
        "    let a1: u32 = bitcast<u32>(u.pc[3].z);\n"
        "    let cx: vec4f = ffp_arg(c1 & 255u, d0, d1, r0, r1, t1, tf, 1u, false);\n"
        "    let cy: vec4f = ffp_arg((c1 >> 8u) & 255u, d0, d1, r0, r1, t1, tf, 1u, false);\n"
        "    let cz: vec4f = ffp_arg((c1 >> 16u) & 255u, d0, d1, r0, r1, t1, tf, 1u, false);\n"
        "    let cr: vec4f = ffp_op(p1 & 255u, cx, cy, cz, d0, r0, t1, tf, 1u);\n"
        "    let ax: vec4f = ffp_arg(a1 & 255u, d0, d1, r0, r1, t1, tf, 1u, true);\n"
        "    let ay: vec4f = ffp_arg((a1 >> 8u) & 255u, d0, d1, r0, r1, t1, tf, 1u, true);\n"
        "    let az: vec4f = ffp_arg((a1 >> 16u) & 255u, d0, d1, r0, r1, t1, tf, 1u, true);\n"
        "    let ar: vec4f = ffp_op((p1 >> 8u) & 255u, ax, ay, az, d0, r0, t1, tf, 1u);\n"
        "    let out1: vec4f = vec4f(cr.xyz, ar.w);\n"
        "    if ((p1 & 65536u) != 0u) { r1 = out1; } else { r0 = out1; }\n"
        "  }\n"
        "  var c: vec4f = r0;\n"
        "  if (spec_add != 0u) { c = vec4f(clamp(c.xyz + d1.xyz, vec3f(0.0), vec3f(1.0)), c.w); }\n"
        "  if (u.af.y != 0u) { c = vec4f(mix(u.fogc.xyz, c.xyz, i.fog), c.w); }\n"
        "  if (u.af.x != 0u && !d3d_cmp(u.af.x, clamp(c.w, 0.0, 1.0), u.ar.x)) { discard; }\n"
        "  return c;\n"
        "}\n");
    return b.p;
}
