// cc -O3 -Ihost tools/jtex_dump.c host/jcoef.c -o build/jtex_dump && build/jtex_dump <file.ldb> <out.bin> [max]
// Every JPEG inside a file, as tools/jtex_bench.mjs wants it: u32 count, then per picture u32 jpeg bytes, u32 words, jpeg (4-aligned), words.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "jcoef.h"
int main(int c, char **v) {
    FILE *f = fopen(v[1], "rb"), *o = fopen(v[2], "wb"); uint32_t max = c > 3 ? (uint32_t)atoi(v[3]) : 1u << 30;
    fseek(f, 0, SEEK_END); uint32_t n = (uint32_t)ftell(f); rewind(f); uint8_t *d = malloc(n + 4); if (fread(d, 1, n, f) != n) return 1;
    uint32_t cnt = 0, no = 0, z = 0; double ms = 0, px = 0, jb = 0, wb = 0; fwrite(&cnt, 4, 1, o);
    for (uint32_t i = 0; i + 4 < n && cnt < max; i++) {
        if (d[i] != 0xff || d[i + 1] != 0xd8 || d[i + 2] != 0xff) continue;
        JcInfo in; if (!jc_info(d + i, n - i, &in)) { no++; continue; }
        uint32_t e = i + 2;                                         // to EOI: over the segments, then the scan
        while (d[e] == 0xff && d[e + 1] != 0xda) e += 2 + ((uint32_t)d[e + 2] << 8 | d[e + 3]);
        for (e += 2; e + 1 < n && !(d[e] == 0xff && d[e + 1] == 0xd9); e++) {}
        e += 2; uint32_t len = e - i, w = 0;
        struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a);
        uint32_t *p = jc_unpack(d + i, len, &w); clock_gettime(CLOCK_MONOTONIC, &b);
        if (!p) { no++; i = e - 1; continue; }
        ms += (double)(b.tv_sec - a.tv_sec) * 1e3 + (double)(b.tv_nsec - a.tv_nsec) / 1e6; px += (double)in.w * in.h; jb += len; wb += 4.0 * w;
        fwrite(&len, 4, 1, o); fwrite(&w, 4, 1, o); fwrite(d + i, 1, len, o); fwrite(&z, 1, (4 - (len & 3)) & 3, o); fwrite(p, 4, w, o);
        free(p); cnt++; i = e - 1;
    }
    rewind(o); fwrite(&cnt, 4, 1, o); fclose(o);
    printf("%u pictures (%u not taken), %.1f Mpx, %.1f MB jpeg -> %.1f MB coefficients in %.0f ms on one core\n", cnt, no, px / 1e6, jb / 1e6, wb / 1e6, ms);
}
