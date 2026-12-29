// RN_JTEX=1 (page ?jtex=1, off by default): a level's JPEG textures reach the renderer as coefficients (host/jcoef.h) and become BC7 with mips
// on the GPU (web/jtex.js). G_Image::loadBuffer gives the image its size and a pixel buffer that holds only a stub; the driver's fill
// 0x1042e7c0 turns the stub into a GPU_JTEX command at once, helper threads take the file apart, and the renderer waits for them. Whoever
// else touches the pixels (grey to alpha, scale, a texture of another size) gets them from the lifted decoder first (jtex_real).
// After a GPU loss or a wake the renderer makes the texture again from the JPEG file, its only copy.
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <pthread.h>
#include "rt.h"
#include "host.h"
#include "gpu.h"
#include "jcoef.h"
#include "jtex.h"
void f_10202db0(Ctx *c);
static int on(void) { static int v = -1; if (v < 0) { const char *e = getenv("RN_JTEX"); v = e && atoi(e) > 0; } return v; }
static int jtex_lowmem(void) {
    static int v = -1;
    if (v < 0) {
        const char *l = getenv("RN_LOWMEM"), *c = getenv("RN_COMPACT"), *g = getenv("RN_GROW");
        v = (l && *l && strcmp(l, "0") != 0) || (c && *c && strcmp(c, "0") != 0) || (g && *g && strcmp(g, "0") != 0);
    }
    return v;
}
static inline void guest_ret(Ctx *c, uint32_t pop) { c->ret = ld(c, c->r[ESP], 4); c->r[ESP] += 4 + pop; }
static inline int guest_ok(Ctx *c, uint64_t p, uint64_t n) { return p >= LOW && p + n <= c->memsz; }
typedef struct { uint8_t *d; uint32_t len, w, h, format; uint8_t *a; uint32_t alen; } Rec;      // a: a second JPEG whose grey is the alpha
#define NREC 64                                 // stubs live from a decode to the fill right after it
static Rec recs[NREC]; static uint32_t nrec;
static int scope, inside; static uint32_t taken, real;
void jtex_scope(int d) { scope += d; }
#define M0 0x5845544au
static Rec *stub_of(Ctx *c, uint32_t px) {
    if (!on() || !px || !guest_ok(c, px, 16) || ld(c, px, 4) != M0 || ld(c, px + 4, 4) != ~M0 || ld(c, px + 8, 4) != px) return NULL;
    uint32_t k = ld(c, px + 12, 4);
    return k < nrec && nrec - k <= NREC ? &recs[k % NREC] : NULL;
}
static void stub(Ctx *c, uint32_t px, uint32_t k) { st(c, px, M0, 4); st(c, px + 4, ~M0, 4); st(c, px + 8, px, 4); st(c, px + 12, k, 4); }
// A stub's pixel buffer, freed by G_Image itself: grphmfc 0x10203d20 (operator new through 0x10211404, ++*sm_iNewCount) without its fill of
// 0xff000000: 1.4 GB of writes a level for pixels nobody reads. jtex_real writes them all.
static uint32_t new_pixels(Ctx *c, uint32_t n) {
    uint32_t cx = c->r[ECX], size = 4 * n, p = call_guest_cdecl(c, 0x10211404u, 1, &size), cnt = ld(c, 0x10212088u, 4);
    if (p && guest_ok(c, cnt, 4)) st(c, cnt, ld(c, cnt, 4) + 1, 4);
    c->r[ECX] = cx;
    return p && guest_ok(c, p, size) ? p : 0;
}
// G_Image::loadBuffer 0x10202db0, thiscall (Format, char *data, int len), ret 0xc. Image: pixels +5, width +0x19, height +0x1d.
int rn_jtex_load(Ctx *c) {
    if (inside || scope <= 0 || !on()) return 0;
    uint32_t sp = c->r[ESP], self = c->r[ECX];
    if (!guest_ok(c, sp, 16) || !guest_ok(c, self, 0x21)) return 0;
    uint32_t data = ld(c, sp + 8, 4), len = ld(c, sp + 12, 4); JcInfo in;
    if (!guest_ok(c, data, len) || !jc_info(c->mem + data, len, &in) || in.ncomp != 3 || in.sampled || in.w < 4 || in.h < 4) return 0;
    if ((in.w & (in.w - 1)) || (in.h & (in.h - 1)) || in.w > 4096 || in.h > 4096) return 0;
    Rec *r = &recs[nrec % NREC];
    free(r->d); free(r->a); r->a = NULL; r->alen = 0; r->d = malloc(len);
    if (!r->d) return 0;
    memcpy(r->d, c->mem + data, len); r->len = len; r->w = in.w; r->h = in.h; r->format = ld(c, sp + 4, 4);
    uint32_t k = nrec++, px = new_pixels(c, in.w * in.h);
    if (c->halt || c->skipped) return 1;
    if (!px) return 0;
    stub(c, px, k);
    st(c, self + 5, px, 4); st(c, self + 0x19, in.w, 4); st(c, self + 0x1d, in.h, 4);
    guest_ret(c, 12);
    return 1;
}
// G_Image::construct(const G_Image &) 0x10202c60, thiscall, ret 4: destruct 0x10202d30, flag +4, a copy of the pixels. Of a stub: a stub.
int rn_jtex_copy(Ctx *c) {
    uint32_t sp = c->r[ESP], self = c->r[ECX];
    if (!on() || !guest_ok(c, sp, 8) || !guest_ok(c, self, 0x21)) return 0;
    uint32_t src = ld(c, sp + 4, 4);
    if (src == self || !guest_ok(c, src, 0x21)) return 0;
    uint32_t spx = ld(c, src + 5, 4); Rec *r = stub_of(c, spx);
    if (!r) return 0;
    uint32_t k = ld(c, spx + 12, 4), w = r->w, h = r->h;
    call_guest_cdecl(c, 0x10202d30u, 0, NULL);          // ecx still holds this
    if (c->halt || c->skipped) return 1;
    c->mem[self + 4] = 1;
    c->r[ECX] = self;
    uint32_t px = new_pixels(c, w * h);
    if (c->halt || c->skipped) return 1;
    if (!px) return 0;
    stub(c, px, k);
    st(c, self + 5, px, 4); st(c, self + 0x19, w, 4); st(c, self + 0x1d, h, 4);
    guest_ret(c, 4);
    return 1;
}
// e2mfc 0x10120e20 (dst, src, w, h), grey -> alpha (host/fast.c rn_grey_alpha), of two stubs: one stub with both files. The caller does its return.
int jtex_alpha(Ctx *c, uint32_t dst, uint32_t src, uint32_t w, uint32_t h) {
    Rec *d = stub_of(c, dst), *s = stub_of(c, src);
    if (!d || !s || d->a || s->a || d->w != w || d->h != h || s->w != w || s->h != h) return 0;
    Rec n = { malloc(d->len), d->len, w, h, d->format, malloc(s->len), s->len };
    if (!n.d || !n.a) { free(n.d); free(n.a); return 0; }
    memcpy(n.d, d->d, d->len); memcpy(n.a, s->d, s->len);
    Rec *r = &recs[nrec % NREC];                // a record of its own: a copy of the image without alpha may hold the old one
    free(r->d); free(r->a); *r = n;
    stub(c, dst, nrec++);
    return 1;
}
// The pixels of a stub, in place, by the lifted decoder on an image of our own.
static void decode_to(Ctx *c, Rec *r, const uint8_t *file, uint32_t len, uint32_t px);
void jtex_real(Ctx *c, uint32_t px) {
    Rec *r = stub_of(c, px);
    if (!r) return;
    Rec x = *r; r->d = NULL; r->a = NULL; r->len = 0;          // ours while guest code runs
    decode_to(c, &x, x.d, x.len, px);
    if (x.a && !c->halt) {
        uint32_t t = guest_alloc(4 * x.w * x.h), ecx = c->r[ECX], edx = c->r[EDX], eax = c->r[EAX];
        if (!t) rn_halt(c, "jtex: out of guest memory");
        else { decode_to(c, &x, x.a, x.alen, t); if (!c->halt) { uint32_t a[4] = { px, t, x.w, x.h }; call_guest(c, 0x10120e20u, 4, a); } guest_free(t); }
        c->r[ECX] = ecx; c->r[EDX] = edx; c->r[EAX] = eax;
    }
    if (r->d) { free(x.d); free(x.a); } else { r->d = x.d; r->a = x.a; r->len = x.len; }         // a copy of this image may still be a stub
}
static void decode_to(Ctx *c, Rec *r, const uint8_t *file, uint32_t len, uint32_t px) {
    uint32_t n = 4 * r->w * r->h, g = guest_alloc(0x40 + len), ecx = c->r[ECX], edx = c->r[EDX], eax = c->r[EAX];
    if (!g) { rn_halt(c, "jtex: out of guest memory"); return; }
    memset(c->mem + g, 0, 0x40); memcpy(c->mem + g + 0x40, file, len);
    uint32_t a[3] = { r->format, g + 0x40, len };
    inside++; c->r[ECX] = g; call_guest(c, 0x10202db0u, 3, a); inside--;
    uint32_t p = ld(c, g + 5, 4);
    if (p && guest_ok(c, p, n)) memcpy(c->mem + px, c->mem + p, n); else rn_halt(c, "jtex: the lifted decoder gave no pixels");
    if (!c->halt) { c->mem[g + 4] = 1; c->r[ECX] = g; call_guest_cdecl(c, 0x10202d30u, 0, NULL); }      // +4: destruct 0x10202d33 frees the pixels only with it
    guest_free(g); real++;
    c->r[ECX] = ecx; c->r[EDX] = edx; c->r[EAX] = eax;
}
// ---- jobs: word 0 state (0 open, 1 ready, 2 the renderer has its own copy of the file), words 1 and 2 coefficients and their count, 3 and 4 the
// file and its length, 5 to 8 the same four of the alpha file (0: none). The file is all the renderer keeps of the texture (web/gpu.js jtexPut)
typedef struct Job { uint32_t state, words, n; uint8_t *d; uint32_t len, awords, an; uint8_t *a; uint32_t alen; uint32_t est_bytes; struct Job *next, *all; } Job;
static Job *head, **tail = &head, *all; static int nthr;
static uint32_t live_jobs; static size_t live_bytes;
static pthread_mutex_t mx = PTHREAD_MUTEX_INITIALIZER; static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static void work(Job *j) {
    uint32_t n = 0, *w = jc_unpack(j->d, j->len, &n);
    j->words = (uint32_t)(uintptr_t)w; j->n = n;
    if (j->a) { n = 0; w = jc_unpack(j->a, j->alen, &n); j->awords = (uint32_t)(uintptr_t)w; j->an = n; if (!w) { free((void *)(uintptr_t)j->words); j->words = 0; } }
    __atomic_store_n(&j->state, 1, __ATOMIC_RELEASE);
#if defined(__EMSCRIPTEN__) && !defined(RN_LITE)      // lite has no threads: the build stopped here
    __builtin_wasm_memory_atomic_notify((int *)&j->state, 1);
#endif
}
static void *jtex_main(void *a) {
    (void)a;
    pthread_mutex_lock(&mx);
    for (;;) { Job *j = head; if (!j) { pthread_cond_wait(&cv, &mx); continue; }
        head = j->next; if (!head) tail = &head;
        pthread_mutex_unlock(&mx); work(j); pthread_mutex_lock(&mx); }
    return NULL;
}
static void reap(void) {
    for (Job **p = &all, *j; (j = *p); ) if (__atomic_load_n(&j->state, __ATOMIC_ACQUIRE) == 2) {
        *p = j->all;
        if (live_jobs > 0) live_jobs--;
        live_bytes = live_bytes > j->est_bytes ? live_bytes - j->est_bytes : 0;
        free((void *)(uintptr_t)j->words); free((void *)(uintptr_t)j->awords); free(j->d); free(j->a); free(j);
    } else p = &j->all;
}
// Driver 0x1042e7c0 (its lifted entry is the thunk 0x104014d8), stdcall (texture, G_Image, P_Map, cube face or 0x7fffffff), ret 0x10.
int rn_jtex_fill(Ctx *c) {
    if (!on()) return 0;
    uint32_t sp = c->r[ESP];
    if (!guest_ok(c, sp, 20)) return 0;
    uint32_t tex = ld(c, sp + 4, 4), img = ld(c, sp + 8, 4), map = ld(c, sp + 12, 4), face = ld(c, sp + 16, 4);
    if (!guest_ok(c, img, 0x21) || !guest_ok(c, map, 0xb8)) return 0;
    Rec *r = stub_of(c, ld(c, img + 5, 4));
    if (!r) return 0;
    uint32_t w, h, levels, fmt, id = late_tex_id(c, tex, &w, &h, &levels, &fmt), style = ld(c, map + 0x8c, 4);
    if (!id || fmt != (r->a ? 21u : 22u) || w != r->w || h != r->h || face != 0x7fffffffu || ld(c, map + 0xb4, 4) || style == 1 || style == 2 || style == 5) { jtex_real(c, ld(c, img + 5, 4)); return 0; }
    reap();
    // Cap live in-flight jtex jobs and estimated coefficient footprint so slow GPUs / Firefox / 32-bit Chrome never OOM the wasm heap.
    const uint32_t max_jobs = jtex_lowmem() ? 16u : 64u;
    const size_t max_bytes = jtex_lowmem() ? (16u << 20) : (48u << 20);
    uint32_t est = r->len + r->alen + (w * h * (r->a ? 4u : 3u));
    if (live_jobs >= max_jobs || (live_jobs > 0 && live_bytes + est > max_bytes)) { jtex_real(c, ld(c, img + 5, 4)); return 0; }
    Job *j = calloc(1, sizeof *j);
    uint8_t *jd = j ? malloc(r->len) : NULL;
    uint8_t *ja = (jd && r->a) ? malloc(r->alen) : NULL;
    if (!j || !jd || (r->a && !ja)) { free(ja); free(jd); free(j); jtex_real(c, ld(c, img + 5, 4)); return 0; }
    j->d = jd; memcpy(j->d, r->d, r->len); j->len = r->len;
    if (r->a) { j->a = ja; memcpy(j->a, r->a, r->alen); j->alen = r->alen; }
    j->est_bytes = est; j->all = all; all = j;
    live_jobs++; live_bytes += est;
    pthread_mutex_lock(&mx);
    for (; nthr < 2; nthr++) {
        void rn_threads_live(int d, const char *who);
        pthread_t t;
        pthread_attr_t a;
        pthread_attr_init(&a);
        pthread_attr_setstacksize(&a, 256 << 10);
        rn_threads_live(1, "jtex");
        int bad = pthread_create(&t, &a, jtex_main, NULL);
        pthread_attr_destroy(&a);
        if (!bad) pthread_detach(t); else rn_threads_live(-1, "jtex");
    }
    *tail = j; tail = &j->next;
    pthread_cond_signal(&cv); pthread_mutex_unlock(&mx);
    uint32_t cmd[5] = { id, w, h, levels, (uint32_t)(uintptr_t)j };
    gpu_cmd(GPU_JTEX, 5, cmd);
    late_tex_put(c, id, 1);
    if (++taken % 100 == 0) rn_log("jtex: %u textures as BC7, %u through the old decoder", taken, real);
    d3d_load_checkpoint();
    c->r[EAX] = 0;
    guest_ret(c, 0x10);
    return 1;
}
