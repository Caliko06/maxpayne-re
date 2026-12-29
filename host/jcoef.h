// A baseline JPEG taken apart for the GPU: entropy decoding only, no pixels. web/jtex.js does the rest (IDCT, colour, mips, BC7).
#pragma once
#include <stddef.h>
#include <stdint.h>
// One picture, u32 words: [0] W [1] H [2] blocks per row [3] block rows [4] word of the AC halfwords [5] words in all [6] 0 [7] 0,
// [8..200) three quantizer tables (Y Cb Cr, natural order), then 2 words per 8x8 position + one closing pair:
//   word 0 = first AC halfword (28 bits) | Y DC low 4 bits << 28;  word 1 = Y DC high 8 | Cb DC 12 << 8 | Cr DC 12 << 20   (two's complement)
// then the AC halfwords of the position: value 8 bits (signed) | natural position 6 << 8 | component 2 << 14; value -128: the next halfword is it.
#define JC_HEAD 8
#define JC_RECS 200
typedef struct { uint32_t w, h, ncomp, sampled; } JcInfo;           // sampled: a component has another size than Y (not for jc_unpack)
int jc_info(const uint8_t *d, uint32_t len, JcInfo *o);             // 1 = baseline 8-bit with a known size
uint32_t *jc_unpack(const uint8_t *d, uint32_t len, uint32_t *words);   // malloc'd; NULL = not a file it takes (another path decodes it)
