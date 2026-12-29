// See jcoef.h. Entropy decoding of a baseline JPEG straight into the form the GPU reads: a block of this game's HD pictures holds one or two
// AC values, so 330 Mpx of level textures are 22 MB of file and ~80 MB of coefficients, against 1.3 GB of pixels.
#include <stdlib.h>
#include <string.h>
#include "jcoef.h"

typedef struct { uint16_t look[512]; int32_t maxcode[18], delta[17]; uint8_t val[256]; int n; } Huff;    // look: length << 8 | symbol
typedef struct { const uint8_t *p, *end; uint64_t buf; int bits; } Bits;                                // end: moves up to the marker once met
static const uint8_t zz[64] = { 0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63 };
static void huff(Huff *h, const uint8_t *bits, const uint8_t *val, int n) {
    memset(h, 0, sizeof *h);
    memcpy(h->val, val, (size_t)n); h->n = n;
    int32_t code = 0; int k = 0;
    for (int l = 1; l <= 16; l++) {
        h->delta[l] = k - code;
        for (int i = 0; i < bits[l - 1]; i++, k++, code++)
            if (l <= 9) for (int j = 0; j < 1 << (9 - l); j++) h->look[((code << (9 - l)) | j) & 511] = (uint16_t)(l << 8 | val[k]);
        h->maxcode[l] = bits[l - 1] ? code - 1 : -1;
        code <<= 1;
    }
    h->maxcode[17] = 0xfffff;
}
static inline void fill(Bits *b) {          // past the end or at a marker: zeros, as libjpeg's fill_bit_buffer
    while (b->bits <= 48) {
        uint32_t v = 0;
        if (b->p < b->end) {
            v = *b->p;
            if (v == 0xff) { if (b->p + 1 < b->end && b->p[1] == 0) b->p += 2; else { v = 0; b->end = b->p; } }
            else b->p++;
        }
        b->buf = b->buf << 8 | v; b->bits += 8;
    }
}
static inline int sym(Bits *b, const Huff *h) {
    if (b->bits < 16) fill(b);
    uint32_t e = h->look[(b->buf >> (b->bits - 9)) & 511];
    if (e) { b->bits -= (int)(e >> 8); return (int)(e & 255); }
    int l = 10;
    int32_t code = (int32_t)((b->buf >> (b->bits - 10)) & 1023);
    while (code > h->maxcode[l]) { if (++l > 16) return -1; code = (int32_t)((b->buf >> (b->bits - l)) & ((1u << l) - 1)); }
    b->bits -= l;
    int i = code + h->delta[l];
    return i >= 0 && i < h->n ? h->val[i] : -1;
}
static inline int32_t ext(Bits *b, int s) {
    if (b->bits < s) fill(b);
    b->bits -= s;
    int32_t r = (int32_t)((b->buf >> b->bits) & ((1u << s) - 1));
    return r < 1 << (s - 1) ? r - (1 << s) + 1 : r;
}
static int restart(Bits *b, const uint8_t *end) {
    while (b->p + 1 < end && !(b->p[0] == 0xff && (b->p[1] & 0xf8) == 0xd0)) b->p++;
    if (b->p + 1 >= end) return 0;
    b->p += 2; b->end = end; b->buf = 0; b->bits = 0;
    return 1;
}
int jc_info(const uint8_t *d, uint32_t len, JcInfo *o) {
    if (len < 4 || d[0] != 0xff || d[1] != 0xd8) return 0;
    for (uint32_t at = 2; at + 4 <= len;) {
        if (d[at] != 0xff) return 0;
        if (d[at + 1] == 0xff) { at++; continue; }
        uint32_t m = d[at + 1], n = (uint32_t)d[at + 2] << 8 | d[at + 3];
        const uint8_t *s = d + at + 4;
        if (n < 2 || at + 2 + n > len || m == 0xda) return 0;
        if (m == 0xc0 || m == 0xc1) {
            if (n < 8 || s[0] != 8 || n < 8u + 3u * s[5]) return 0;
            o->h = (uint32_t)s[1] << 8 | s[2]; o->w = (uint32_t)s[3] << 8 | s[4]; o->ncomp = s[5]; o->sampled = 0;
            for (uint32_t i = 1; i < o->ncomp; i++) if (s[7 + 3 * i] != s[7]) o->sampled = 1;
            return o->w && o->h;
        }
        if (m >= 0xc2 && m <= 0xcf && m != 0xc4) return 0;
        at += 2 + n;
    }
    return 0;
}
uint32_t *jc_unpack(const uint8_t *d, uint32_t len, uint32_t *words) {
    Huff *ht = calloc(8, sizeof *ht);       // dc 0..3, ac 4..7
    uint16_t q[4][64] = {{0}}, *ac = NULL;
    uint8_t cid[3] = {0}, cq[3] = {0}, cd[3] = {0}, ca[3] = {0};
    uint32_t W = 0, H = 0, hs = 0, vs = 0, at = 2, ri = 0, *out = NULL, *res = NULL, nac = 0, cap = 0, *tmp = NULL;
    if (!ht || len < 4 || d[0] != 0xff || d[1] != 0xd8) goto end;
    for (;;) {
        while (at + 1 < len && d[at] == 0xff && d[at + 1] == 0xff) at++;
        if (at + 4 > len || d[at] != 0xff) goto end;
        uint32_t m = d[at + 1], n = (uint32_t)d[at + 2] << 8 | d[at + 3];
        const uint8_t *s = d + at + 4, *e = d + at + 2 + n;
        if (n < 2 || at + 2 + n > len) goto end;
        at += 2 + n;
        if (m == 0xdb) while (s < e) {
            int id = *s & 15, wide = *s >> 4; s++;
            if (id > 3 || wide > 1 || s + 64 * (1 + wide) > e) goto end;
            for (int i = 0; i < 64; i++, s += 1 + wide) q[id][zz[i]] = (uint16_t)(wide ? s[0] << 8 | s[1] : s[0]);
        } else if (m == 0xc4) while (s < e) {
            if (s + 17 > e) goto end;
            int id = *s & 15, cl = *s >> 4, k = 0;
            for (int i = 1; i <= 16; i++) k += s[i];
            if (id > 3 || cl > 1 || k > 256 || s + 17 + k > e) goto end;
            huff(&ht[cl * 4 + id], s + 1, s + 17, k); s += 17 + k;
        } else if (m == 0xc0 || m == 0xc1) {
            if (e - s < 15 || s[0] != 8 || s[5] != 3) goto end;
            H = (uint32_t)s[1] << 8 | s[2]; W = (uint32_t)s[3] << 8 | s[4]; hs = s[7] >> 4; vs = s[7] & 15;
            for (int i = 0; i < 3; i++) { cid[i] = s[6 + 3 * i]; cq[i] = s[8 + 3 * i] & 3; if (s[7 + 3 * i] != s[7]) goto end; }
        } else if (m == 0xdd) { if (n != 4) goto end; ri = (uint32_t)s[0] << 8 | s[1]; }
        else if (m >= 0xc2 && m <= 0xcf) goto end;
        else if (m == 0xda) {
            if (!W || !H || n < 12 || s[0] != 3) goto end;
            for (int i = 0; i < 3; i++) { if (s[1 + 2 * i] != cid[i]) goto end; cd[i] = s[2 + 2 * i] >> 4 & 3; ca[i] = s[2 + 2 * i] & 3; }
            break;
        }
    }
    if (!hs || !vs || hs * vs > 4 || W > 8192 || H > 8192) goto end;
    {
        const uint32_t mx = (W + 8 * hs - 1) / (8 * hs), my = (H + 8 * vs - 1) / (8 * vs), bw = mx * hs, bh = my * vs, np = bw * bh, nb = hs * vs;
        // The halfwords come MCU by MCU; positions want theirs together, so an MCU of several positions is gathered per position first.
        cap = len + 4096; ac = malloc(2 * (size_t)cap); tmp = calloc(JC_RECS + 2 * ((size_t)np + 1), 4);
        if (!ac || !tmp) goto end;
        Bits b = { d + at, d + len, 0, 0 };
        int32_t dc[3] = {0};
        uint32_t left = ri, *rec = tmp + JC_RECS;
        uint16_t part[4][3][126]; int np1[4][3];
        // Rows of MCUs with vs > 1 visit positions out of raster order: starts are per position, ends are the next position's in *stream* order,
        // so the records are written in raster order and the stream is sorted below only when it has to be.
        uint32_t *st = NULL, *cnt = NULL;
        if (nb > 1) { st = malloc(4 * (size_t)np); cnt = malloc(4 * (size_t)np); if (!st || !cnt) { free(st); free(cnt); goto end; } }
        int ok = 1;
        for (uint32_t y = 0; y < my && ok; y++) for (uint32_t x = 0; x < mx && ok; x++) {
            if (ri && !left--) { if (!restart(&b, d + len)) { ok = 0; break; } dc[0] = dc[1] = dc[2] = 0; left = ri - 1; }
            int32_t dcs[4][3];
            for (int c = 0; c < 3 && ok; c++) for (uint32_t k = 0; k < nb && ok; k++) {
                const Huff *hd = &ht[cd[c]], *ha = &ht[4 + ca[c]];
                uint16_t *o = part[k][c]; int n = 0;
                int s = sym(&b, hd);
                if (s < 0 || s > 15) { ok = 0; break; }
                if (s) dc[c] += ext(&b, s);
                dcs[k][c] = dc[c];
                for (int i = 1; i < 64; i++) {
                    int rs = sym(&b, ha);
                    if (rs < 0) { ok = 0; break; }
                    int r = rs >> 4; s = rs & 15;
                    if (!s) { if (r != 15) break; i += 15; continue; }
                    i += r;
                    if (i > 63) { ok = 0; break; }
                    int32_t v = ext(&b, s);
                    uint16_t tag = (uint16_t)(zz[i] << 8 | c << 14);
                    if (v > -128 && v < 128) o[n++] = (uint16_t)(tag | (v & 255));
                    else { o[n++] = (uint16_t)(tag | 128); o[n++] = (uint16_t)v; }
                }
                np1[k][c] = n;
            }
            for (uint32_t k = 0; k < nb && ok; k++) {
                uint32_t p = (y * vs + k / hs) * bw + x * hs + k % hs, n0 = nac;
                if (nac + 400 > cap) { cap = cap * 2; uint16_t *t = realloc(ac, 2 * (size_t)cap); if (!t) { ok = 0; break; } ac = t; }
                for (int c = 0; c < 3; c++) { memcpy(ac + nac, part[k][c], 2 * (size_t)np1[k][c]); nac += (uint32_t)np1[k][c]; }
                if (nb > 1) { st[p] = n0; cnt[p] = nac - n0; }
                rec[2 * p] = n0 | (uint32_t)dcs[k][0] << 28;
                rec[2 * p + 1] = ((uint32_t)dcs[k][0] >> 4 & 255) | ((uint32_t)dcs[k][1] & 4095) << 8 | (uint32_t)dcs[k][2] << 20;
            }
        }
        if (ok && nac < 1u << 28) {
            uint32_t acw = JC_RECS + 2 * (np + 1), tot = acw + (nac + 1) / 2;
            out = realloc(tmp, 4 * (size_t)tot); if (out) tmp = NULL;
            if (out) {
                rec = out + JC_RECS; out[tot - 1] = 0;
                uint16_t *a = (uint16_t *)(out + acw); uint32_t n = nac;
                if (nb > 1) { n = 0; for (uint32_t p = 0; p < np; p++) { memcpy(a + n, ac + st[p], 2 * (size_t)cnt[p]); rec[2 * p] = (rec[2 * p] & 0xf0000000u) | n; n += cnt[p]; } }
                else memcpy(a, ac, 2 * (size_t)nac);
                rec[2 * np] = n; rec[2 * np + 1] = 0;
                uint32_t hd[8] = { W, H, bw, bh, acw, tot, 0, 0 };
                memcpy(out, hd, sizeof hd);
                for (int c = 0; c < 3; c++) for (int i = 0; i < 64; i++) out[8 + 64 * c + i] = q[cq[c]][i];
                *words = tot; res = out;
            }
        }
        free(st); free(cnt);
    }
end:
    free(ht); free(ac); free(tmp);
    return res;
}
