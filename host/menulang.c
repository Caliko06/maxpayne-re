// The original menu, drawn by the game in any shipped language (menulang.h).
// Text: menu.txt names its strings through stringdefines.h (GCID_*, LNID_*). Other files share that header (HUD, levels), so it
// stays as it is and only the in-memory menu.txt (host/files.c) gets the translated strings.
// Letters: a menu string is one byte per glyph. The retail strips hold CP1252 0x20..0xFF. Any language that needs other letters
// sends a "_cp" line ("<2 hex><utf8>...") mapping extra Unicode code points onto 0x80..0xFF slots, plus "big X"/"small X" rules:
// '=X' (retail glyph), '~X' (mirrored), '+bm' (retail base letter b + diacritic mark m), or '<w>:<ink digits>' (bitmap).
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "host.h"
#include "menulang.h"
#include "menulang_en.h"

typedef struct { const char *k, *v; } Pair;
static Pair *pairs;
static int npairs, has_font, has_big_font;
static uint32_t cp1252[256], cp[256];

static const uint16_t CP1252_80[32] = {
    0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
    0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
};

static void cp_init(void) {
    for (int i = 0; i < 256; i++)
        cp1252[i] = (i < 0x80 || i >= 0xa0) ? (uint32_t)i : CP1252_80[i - 0x80];
    memcpy(cp, cp1252, sizeof cp);
}

static uint32_t utf8_next(const uint8_t **p) {
    const uint8_t *r = *p;
    uint32_t u = *r++;
    int more = u >= 0xf0 ? 3 : u >= 0xe0 ? 2 : u >= 0xc0 ? 1 : 0;
    if (more) u &= 0x3fu >> more;
    while (more-- && (*r & 0xc0) == 0x80) u = u << 6 | (*r++ & 0x3f);
    *p = r;
    return u;
}

static int hexval(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int code_in(const uint32_t *tab, uint32_t u) {
    if (u < 0x80) return (int)u;
    for (int c = 0x80; c < 256; c++) if (tab[c] == u) return c;
    return '?';
}

static void encode_with(char *s, const uint32_t *tab) {
    const uint8_t *r = (const uint8_t *)s;
    uint8_t *w = (uint8_t *)s;
    while (*r) *w++ = (uint8_t)code_in(tab, utf8_next(&r));
    *w = 0;
}

static const char *find(const char *k, size_t n) {
    for (int i = 0; i < npairs; i++)
        if (!strncmp(pairs[i].k, k, n) && !pairs[i].k[n]) return pairs[i].v;
    return NULL;
}

void menulang_init(void) {
    const char *env = getenv("RN_MENU");            // "key\tvalue\n" lines, UTF-8
    if (pairs || !env || !*env) return;
    cp_init();
    char *t = strdup(env);
    int lines = 1;
    if (!t) return;
    for (const char *p = t; *p; p++) lines += *p == '\n';
    pairs = calloc((size_t)lines, sizeof *pairs);
    if (!pairs) { free(t); return; }
    // Pass 1: apply "_cp" slot overrides before encoding any keys or values.
    for (const char *l = t; l && *l;) {
        const char *e = strchr(l, '\n');
        if (!strncmp(l, "_cp\t", 4)) {
            const uint8_t *r = (const uint8_t *)(l + 4);
            const uint8_t *end = e ? (const uint8_t *)e : r + strlen((const char *)r);
            while (r + 2 < end) {
                int hi = hexval(r[0]), lo = hexval(r[1]);
                if (hi < 0 || lo < 0) break;
                r += 2;
                int slot = (hi << 4) | lo;
                uint32_t u = utf8_next(&r);
                if (slot >= 0x80 && slot < 256 && u) cp[slot] = u;
            }
        }
        l = e ? e + 1 : NULL;
    }
    // Pass 2: split lines and encode into the strip's 1-byte code page.
    for (char *l = t; l && *l;) {
        char *e = strchr(l, '\n'), *v;
        if (e) *e++ = 0;
        v = strchr(l, '\t');
        if (v && v != l && v[1]) {
            *v++ = 0;
            if (!strcmp(l, "_cp")) { l = e; continue; }
            int is_big = !strncmp(l, "big ", 4);
            int glyph = is_big || !strncmp(l, "small ", 6);
            encode_with(l, cp);
            // '=X', '~X' and '+bm' name source glyphs in the retail CP1252 strip, never overridden slots.
            encode_with(v, glyph && (*v == '=' || *v == '~' || *v == '+') ? cp1252 : cp);
            pairs[npairs].k = l;
            pairs[npairs++].v = v;
            if (glyph) has_font = 1;
            if (is_big) has_big_font = 1;
        }
        l = e;
    }
    rn_log("menu: %d translated strings%s", npairs, has_font ? ", own letters" : "");
}

int menulang_active(void) { return npairs > 0; }

const char *menu_tr(const char *en) {
    const char *v = npairs ? find(en, strlen(en)) : NULL;
    return v ? v : en;
}

const char *menulang_tr_en(const char *en) {
    if (!npairs || !en || !*en) return NULL;
    const char *v = find(en, strlen(en));
    if (v) return v;
    int lo = 0, hi = (int)(sizeof MENULANG_EN / sizeof *MENULANG_EN) - 1;
    while (lo <= hi) {
        int mid = (lo + hi) >> 1;
        int cmp = strcmp(en, MENULANG_EN[mid].en);
        if (cmp == 0) return find(MENULANG_EN[mid].k, strlen(MENULANG_EN[mid].k));
        if (cmp < 0) hi = mid - 1; else lo = mid + 1;
    }
    return NULL;
}

const char *menulang_tr_key_ci(const char *key) {
    if (!npairs || !key || !*key) return NULL;
    for (int i = 0; i < npairs; i++)
        if (!strcasecmp(pairs[i].k, key)) return pairs[i].v;
    return NULL;
}

static int word(int c) { return c == '_' || (c >= '0' && c <= '9') || ((c | 32) >= 'a' && (c | 32) <= 'z'); }

uint8_t *menulang_menu(const uint8_t *in, size_t n, size_t *out_n) {
    if (!npairs) return NULL;
    uint8_t *out = NULL;
    size_t w = 0;
    for (int pass = 0; pass < 2; pass++) {          // measure, then write
        w = 0;
#define PUT(p, l) do { size_t l_ = (l); if (out) memcpy(out + w, (p), l_); w += l_; } while (0)
        for (size_t i = 0; i < n;) {
            size_t s = i, e;
            const char *v = NULL;
            if (in[i] == '"') {                     // a whole "text" on one line that is a key; [Message] strings are not
                for (e = i + 1; e < n && in[e] != '"' && in[e] != '\n'; e++) {}
                if (e < n && in[e] == '"' && e > i + 1) v = find((const char *)in + i + 1, e - i - 1);
                i = v ? e + 1 : i + 1;
            } else if (word(in[i])) {
                while (i < n && word(in[i])) i++;
                if (i - s > 5 && (!memcmp(in + s, "GCID_", 5) || !memcmp(in + s, "LNID_", 5))) v = find((const char *)in + s, i - s);
            } else i++;
            if (v) { PUT("\"", 1); PUT(v, strlen(v)); PUT("\"", 1); }
            else PUT(in + s, i - s);
        }
#undef PUT
        if (!out && !(out = malloc(w + 1))) return NULL;
    }
    out[w] = 0;
    *out_n = w;
    return out;
}

uint8_t *menulang_defines(const uint8_t *in, size_t n, size_t *out_n) {
    if (!npairs) return NULL;
    uint8_t *out = NULL;
    size_t w = 0;
    for (int pass = 0; pass < 2; pass++) {
        w = 0;
#define PUT(p, l) do { size_t l_ = (l); if (out) memcpy(out + w, (p), l_); w += l_; } while (0)
        for (size_t i = 0; i < n;) {
            size_t s = i;
            const char *v = NULL;
            if (in[i] == '/' && i + 1 < n && in[i + 1] == '/') {
                while (i < n && in[i] != '\n') i++;
            } else if (in[i] == '"') {
                i++;
                while (i < n && in[i] != '"' && in[i] != '\n') {
                    if (in[i] == '\\' && i + 1 < n) i++;
                    i++;
                }
                if (i < n && in[i] == '"') i++;
            } else if (word(in[i])) {
                while (i < n && word(in[i])) i++;
                if (i - s > 5 && (!memcmp(in + s, "SGID_", 5) || !memcmp(in + s, "GNID_", 5)))
                    v = find((const char *)in + s, i - s);
            } else i++;
            if (v) { PUT("\"", 1); PUT(v, strlen(v)); PUT("\"", 1); }
            else PUT(in + s, i - s);
        }
#undef PUT
        if (!out && !(out = malloc(w + 1))) return NULL;
    }
    out[w] = 0;
    *out_n = w;
    return out;
}

uint8_t *menulang_stringtable(const uint8_t *in, size_t n, size_t *out_n) {
    if (!npairs) return NULL;
    uint8_t *out = NULL;
    size_t w = 0;
    for (int pass = 0; pass < 2; pass++) {
        w = 0;
#define PUT(p, l) do { size_t l_ = (l); if (out) memcpy(out + w, (p), l_); w += l_; } while (0)
        for (size_t i = 0; i < n;) {
            size_t ls = i, le = i;
            while (le < n && in[le] != '\n') le++;
            if (le < n) le++;
            size_t p = ls;
            while (p < le && (in[p] == ' ' || in[p] == '\t')) p++;
            const char *v = NULL;
            size_t q0 = 0, q1 = 0;
            if (p < le && in[p] == '[') {
                size_t ks = ++p;
                while (p < le && in[p] != ']' && in[p] != '\r' && in[p] != '\n') p++;
                if (p < le && in[p] == ']' && p > ks) {
                    size_t kn = p - ks;
                    p++;
                    while (p < le && (in[p] == ' ' || in[p] == '\t')) p++;
                    if (p + 6 <= le && !memcmp(in + p, "String", 6)) {
                        p += 6;
                        while (p < le && (in[p] == ' ' || in[p] == '\t')) p++;
                        if (p < le && in[p] == '=') {
                            p++;
                            while (p < le && (in[p] == ' ' || in[p] == '\t')) p++;
                            if (p < le && in[p] == '"') {
                                q0 = p++;
                                while (p < le && in[p] != '"' && in[p] != '\r' && in[p] != '\n') p++;
                                if (p < le && in[p] == '"') {
                                    q1 = p;
                                    v = find((const char *)in + ks, kn);
                                }
                            }
                        }
                    }
                }
            }
            if (v) {
                PUT(in + ls, q0 + 1 - ls);
                PUT(v, strlen(v));
                PUT(in + q1, le - q1);
            } else {
                PUT(in + ls, le - ls);
            }
            i = le;
        }
#undef PUT
        if (!out && !(out = malloc(w + 1))) return NULL;
    }
    out[w] = 0;
    *out_n = w;
    return out;
}

// ---- the rebuilt strips ---------------------------------------------------------------------------------------------------------
int menulang_has_font(void) { return has_font; }
int menulang_has_hud_font(void) { return has_big_font; }

const char *const menu_font_names[MENU_FONTS] = {
    "menu_font_univers.tga", "menu_font_univers_bright.tga", "menu_font_univers_alpha.tga",
    "menu_font_univers_verysmall.tga", "menu_font_univers_verysmall_alpha.tga"};

const char *const hud_font_names[HUD_FONTS] = {
    "Hud_Universal_Medium.tga", "Hud_Universal_Medium_alpha.tga"};

// The strips are uncompressed 24-bit TGA, bottom row first.
typedef struct { int w, h; const uint8_t *px; } Strip;
static int strip_of(Strip *s, const uint8_t *b, size_t n) {
    if (n < 18 || b[1] || b[2] != 2 || b[16] != 24 || (b[17] & 0x20)) return -1;
    s->w = b[12] | b[13] << 8;
    s->h = b[14] | b[15] << 8;
    s->px = b + 18 + b[0];
    return s->w < 64 || s->h < 4 || s->h > 64 || (size_t)(18 + b[0]) + (size_t)s->w * (size_t)s->h * 3 > n ? -1 : 0;
}
static const uint8_t *px_at(const Strip *s, int x, int y) { return s->px + ((size_t)(s->h - 1 - y) * (size_t)s->w + (size_t)x) * 3; }

// Diacritic shapes for '+bm' (retail base letter b + mark m), ink in ninths ('0'..'9').
typedef struct { int w, h; const char *bits; } Mark;
static Mark mark_of(int m, int small) {
    if (!small) {
        switch (m) {
        case '\'': return (Mark){4, 3, "0099" "0990" "9900"};             // acute: ć ń ś ź
        case 'v':  return (Mark){5, 3, "90009" "99099" "09990"};          // caron: č ě ň ř
        case 'u':  return (Mark){5, 3, "90009" "95059" "09990"};          // breve: ğ
        case '.':  return (Mark){2, 2, "99" "99"};                        // dot: İ ż
        case 'o':  return (Mark){4, 4, "0990" "9009" "9009" "0990"};      // ring: ů
        case ',':  return (Mark){4, 3, "0090" "0099" "9990"};             // cedilla: ş
        case ';':  return (Mark){4, 3, "0900" "9009" "0990"};             // ogonek: ą ę
        case '/':  return (Mark){5, 5, "00099" "00990" "09900" "99000" "90000"}; // stroke: ł Ł
        case 'a':  return (Mark){3, 5, "990" "990" "090" "900" "000"};    // Czech apostrophe-caron: ď ť
        default:   return (Mark){0, 0, ""};
        }
    }
    switch (m) {
    case '\'': return (Mark){2, 2, "09" "90"};
    case 'v':  return (Mark){3, 2, "909" "090"};
    case 'u':  return (Mark){4, 2, "9009" "0990"};
    case '.':  return (Mark){2, 2, "99" "99"};
    case 'o':  return (Mark){3, 3, "090" "909" "090"};
    case ',':  return (Mark){3, 3, "090" "009" "990"};
    case ';':  return (Mark){3, 3, "900" "909" "099"};
    case '/':  return (Mark){4, 3, "0099" "0990" "9900"};
    case 'a':  return (Mark){2, 3, "99" "09" "90"};
    default:   return (Mark){0, 0, ""};
    }
}

// Vertical box-resample of a 'big' (27px) glyph bitmap into Hud_Universal_Medium (23px: cap y=6..18, x-height y=10..18).
static int hud_ink_at(const char *bits, int have, int w, int x, int y) {
    if (x < 0 || x >= w || y < 2 || y >= 23) return 0;
    int bh = w > 0 ? (have + w - 1) / w : 0;
    double rf0 = (y - 5.0) * 21.0 / 13.0, rf1 = (y - 4.0) * 21.0 / 13.0;
    int r0 = (int)(rf0 >= 0.0 ? rf0 : rf0 - 1.0);
    int r1 = (int)(rf1 >= 0.0 ? rf1 : rf1 - 1.0);
    double acc = 0.0, wsum = 0.0;
    for (int r = r0; r <= r1; r++) {
        double lo = rf0 > (double)r ? rf0 : (double)r;
        double hi = rf1 < (double)(r + 1) ? rf1 : (double)(r + 1);
        double wt = hi - lo;
        if (wt > 0.0) {
            int val = (r >= 0 && r < bh && r * w + x < have) ? (bits[r * w + x] - '0') : 0;
            acc += wt * (double)val;
            wsum += wt;
        }
    }
    int v = wsum > 0.0 ? (int)(acc / wsum + 0.5) : 0;
    return v < 0 ? 0 : v > 9 ? 9 : v;
}

uint8_t *menulang_font(int idx, const uint8_t *tga, size_t n, const uint8_t *color, size_t color_n, size_t *out_n) {
    static const uint8_t INK[3] = {188, 193, 186}, HOT[3] = {247, 247, 237}, RIM[3] = {120, 144, 136}, TIP[3] = {181, 187, 178};   // BGR
    static const uint8_t HUD[3] = {217, 218, 216};                                                                                 // Hud_Universal_Medium BGR
    enum { GAP = 4 };
    Strip src, key;
    if (!has_font || strip_of(&src, tga, n) || strip_of(&key, color, color_n) || src.w != key.w || src.h != key.h) return NULL;
    // P_Font::validate (0x10101e60): run n of non-black pixels in row 0 is glyph n; its cell is the run plus one column, rows 2..h-1.
    int x0[257], run[256], k = 0;
    for (int x = 0; x < key.w && k < 256;) {
        const uint8_t *p = px_at(&key, x, 0);
        if (!(p[0] | p[1] | p[2])) { x++; continue; }
        x0[k] = x;
        while (x < key.w && (p = px_at(&key, x, 0), p[0] | p[1] | p[2])) x++;
        run[k] = x - x0[k];
        k++;
    }
    if (k != 256) return NULL;
    x0[256] = key.w;
    const char *def[256] = {0};
    int small = (idx == 3 || idx == 4), hud = (idx >= 5), cols[256], total = x0[32], h = src.h;
    for (int c = 32; c < 256; c++) {
        char name[8] = "big ";
        if (small) strcpy(name, "small ");
        size_t l = strlen(name);
        name[l] = (char)c;
        const char *d = c >= 128 ? find(name, l + 1) : NULL;
        cols[c] = x0[c + 1] - x0[c];
        if (d && (*d == '=' || *d == '~')) cols[c] = run[(uint8_t)d[1]] + 1 + GAP;
        else if (d && *d == '+' && d[1] && d[2]) {
            int bw = run[(uint8_t)d[1]] + 1;
            int ew = d[2] == 'a' ? (small ? 2 : 3) : (d[2] == '/' && d[1] == 'l') ? 2 : 0;
            cols[c] = bw + ew + GAP;
        } else if (d) cols[c] = atoi(d) + GAP;
        if (d && (cols[c] <= GAP + 1 || cols[c] > 64)) return NULL;
        def[c] = d;
        total += cols[c];
    }
    size_t bytes = 18 + (size_t)total * (size_t)h * 3;
    uint8_t *out = calloc(1, bytes);
    if (!out) return NULL;
    memcpy(out, tga, 18);
    out[0] = 0;
    out[12] = (uint8_t)total;
    out[13] = (uint8_t)(total >> 8);
#define OUT(x, y) (out + 18 + ((size_t)(h - 1 - (y)) * (size_t)total + (size_t)(x)) * 3)
    if (idx == 3)                                   // the hint line's colour strip is one flat colour, its letters are in the alpha
        for (int y = 1; y < h; y++) for (int x = 0; x < total; x++) memcpy(OUT(x, y), TIP, 3);
    for (int y = 0; y < h; y++) for (int x = 0; x < x0[32]; x++) memcpy(OUT(x, y), px_at(&src, x, y), 3);
    for (int c = 32, at = x0[32]; c < 256; at += cols[c++]) {
        const char *d = def[c];
        if (!d) {
            for (int y = 0; y < h; y++) for (int x = 0; x < cols[c]; x++) memcpy(OUT(at + x, y), px_at(&src, x0[c] + x, y), 3);
            continue;
        }
        int w = cols[c] - GAP;
        for (int x = 0; x < w - 1; x++) memset(OUT(at + x, 0), 255, 3);
        if (*d == '=' || *d == '~') {               // a letter the game already has, or its mirror image
            int from = x0[(uint8_t)d[1]];
            for (int y = 1; y < h; y++) for (int x = 0; x < w; x++)
                memcpy(OUT(at + x, y), px_at(&src, from + (*d == '~' ? w - 1 - x : x), y), 3);
            continue;
        }
        if (*d == '+') {                            // retail base letter + diacritic mark
            uint8_t base = (uint8_t)d[1], mark = (uint8_t)d[2];
            int from = x0[base], bw = run[base] + 1;
            int xoff = (mark == '/' && base == 'l') ? 1 : 0;
            int upper = base >= 'A' && base <= 'Z';
            int top = mark == '\'' || mark == 'v' || mark == 'u' || mark == '.' || mark == 'o';
            int squeeze = !small && !hud && upper && top;
            int ytop = mark == 'o' ? 7 : 6;
            for (int y = 2; y < h; y++) {
                if (mark == '-' && y < (small ? 8 : 10)) continue;
                int sy = y;
                if (squeeze) {
                    if (y < ytop || y > 24) continue;
                    sy = 2 + (y - ytop) * 22 / (24 - ytop);
                }
                for (int x = 0; x < bw; x++)
                    memcpy(OUT(at + xoff + x, y), px_at(&src, from + x, sy), 3);
            }
            Mark mk = mark_of(mark, small);
            if (mk.w > 0) {
                int mx = (w - mk.w) / 2, my = 2;
                if (mark == ',') my = small ? 15 : hud ? 19 : 24;
                else if (mark == ';') { mx = w - mk.w; my = small ? 15 : hud ? 19 : 24; }
                else if (mark == 'a') { mx = bw; my = small ? 4 : 5; }
                else if (mark == '/') { mx = base == 'L' ? 0 : (w - mk.w) / 2; my = small ? 8 : (base == 'L' ? 10 : 11); }
                else if (top) my = upper ? 2 : (small ? (mark == 'o' ? 4 : 5) : (mark == 'o' ? 5 : 6));
#define MK_AT(x, y) ((x) >= mx && (x) < mx + mk.w && (y) >= my && (y) < my + mk.h ? mk.bits[((y) - my) * mk.w + ((x) - mx)] - '0' : 0)
                for (int y = 2; y < h; y++) for (int x = 0; x < w; x++) {
                    int ink = MK_AT(x, y), rim = 0;
                    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) { int v = MK_AT(x + i, y + j); if (v > rim) rim = v; }
                    if (!rim) continue;
                    uint8_t *o = OUT(at + x, y);
                    for (int b = 0; b < 3; b++) {
                        uint8_t v = (uint8_t)(idx == 0 ? ink * INK[b] / 9 : idx == 1 ? (rim * RIM[b] + ink * (HOT[b] - RIM[b])) / 9
                                    : idx == 2 ? rim * 255 / 9 : idx == 3 ? TIP[b] : idx == 4 ? ink * 255 / 9
                                    : idx == 5 ? ink * HUD[b] / 9 : rim * 255 / 9);
                        if (idx == 3) o[b] = TIP[b];
                        else if (v > o[b]) o[b] = v;
                    }
                }
#undef MK_AT
            }
            continue;
        }
        const char *bits = strchr(d, ':');
        int have = bits ? (int)strlen(++bits) : 0;
#define INK_AT(x, y) (hud ? hud_ink_at(bits, have, w, (x), (y)) : ((x) >= 0 && (x) < w && (y) >= 2 && ((y) - 2) * w + (x) < have ? bits[((y) - 2) * w + (x)] - '0' : 0))
        for (int y = 2; y < h; y++) for (int x = 0; x < w; x++) {
            int ink = INK_AT(x, y), rim = 0;        // ninths; the original outline = the ink grown by one pixel
            for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) { int v = INK_AT(x + i, y + j); if (v > rim) rim = v; }
            uint8_t *o = OUT(at + x, y);
            for (int b = 0; b < 3; b++)
                o[b] = (uint8_t)(idx == 0 ? ink * INK[b] / 9 : idx == 1 ? (rim * RIM[b] + ink * (HOT[b] - RIM[b])) / 9
                               : idx == 2 ? rim * 255 / 9 : idx == 3 ? TIP[b] : idx == 4 ? ink * 255 / 9
                               : idx == 5 ? ink * HUD[b] / 9 : rim * 255 / 9);
        }
#undef INK_AT
    }
#undef OUT
    *out_n = bytes;
    return out;
}
