// The fingerprint of a 4 KB page for web/store.js (what changed since the last save). Built once; its bytes are in web/store.js:
//   clang --target=wasm32 -O3 -msimd128 -nostdlib -Wl,--no-entry,--import-memory,--shared-memory,--max-memory=4294967296,--strip-all -matomics -mbulk-memory
// 64 independent 32-bit lanes of xxHash32 rounds, folded to 53 bits so that it is a plain JS number; never 0.
#include <wasm_simd128.h>
#define R(v, n) wasm_v128_or(wasm_i32x4_shl(v, n), wasm_u32x4_shr(v, 32 - (n)))
#define P1 wasm_i32x4_splat((int)0x9E3779B1)
#define P2 wasm_i32x4_splat((int)0x85EBCA77)
#define STEP(a, k) a = wasm_i32x4_mul(R(wasm_i32x4_add(a, wasm_i32x4_mul(wasm_v128_load(p + (k)), P2)), 13), P1)
__attribute__((export_name("h"))) double h(const v128_t *p) {
    v128_t a = wasm_i32x4_const(1, 2, 3, 4), b = wasm_i32x4_const(5, 6, 7, 8), c = wasm_i32x4_const(9, 10, 11, 12), d = wasm_i32x4_const(13, 14, 15, 16);
    for (const v128_t *e = p + 256; p < e; p += 8) { STEP(a, 0); STEP(b, 1); STEP(c, 2); STEP(d, 3); STEP(a, 4); STEP(b, 5); STEP(c, 6); STEP(d, 7); }
    unsigned w[16];
    wasm_v128_store(w, a); wasm_v128_store(w + 4, b); wasm_v128_store(w + 8, c); wasm_v128_store(w + 12, d);
    unsigned long long x = 0x27D4EB2F165667C5ull;
    for (int k = 0; k < 16; k += 2) { x ^= (unsigned long long)w[k + 1] << 32 | w[k]; x *= 0x9E3779B185EBCA87ull; x ^= x >> 29; }
    return (double)((x >> 11) + 1);
}
