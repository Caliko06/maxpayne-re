// A moment: the whole running game copied, and put back later without loading anything (death, quick load).
// Guest memory is one block and only the GIL holder runs guest code, so at one fixed place of the main loop (the top of a
// turn, moment_top) the world is: guest memory + the host tables that describe it. Each host file saves its own tables
// (<file>_moment). The page keeps the guest copy outside the wasm memory.
// What may not go back: the wasm frames of every guest thread. They hold registers in wasm locals, so a restore needs each thread
// at the same call with the same stack as at the save; until then it waits for the next frame (box.why says what differs).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "host.h"
#include "images.h"
#include "menulang.h"
#include "moment.h"
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/threading.h>
#include "gpu.h"
#define MAXSPAN 64
typedef struct { uint32_t at, size; } Span;      // guest address, bytes
static Span span[MAXSPAN];
static int nspan;
static uint32_t *main_stack, main_esp;           // the main thread's stack from ESP up, as saved
static Ctx main_ctx;
static int live;
static MomentBox box;
EMSCRIPTEN_KEEPALIVE uint32_t rn_moment_box(void) { return (uint32_t)(uintptr_t)&box; }

EM_JS(int, mom_alloc, (uint32_t n), {
  try { if (!Module.rnMom || Module.rnMom.length < n) Module.rnMom = new Uint8Array(n); return 1; } catch (e) { return 0; }
});
EM_JS(void, mom_free, (void), { Module.rnMom = null; });
EM_JS(void, mom_save, (uint32_t p, uint32_t n, uint32_t off), { Module.rnMom.set(HEAPU8.subarray(p >>> 0, (p >>> 0) + n), off); });
EM_JS(void, mom_load, (uint32_t p, uint32_t n, uint32_t off), { HEAPU8.set(Module.rnMom.subarray(off, off + n), p >>> 0); });
// Measure only: 4 KB pages of a span that differ from the copy.
EM_JS(uint32_t, mom_diff, (uint32_t p, uint32_t n, uint32_t off), {
  const W = 1024, a = new Int32Array(HEAPU8.buffer, p >>> 0, n >>> 2), b = new Int32Array(Module.rnMom.buffer, off, n >>> 2);
  let d = 0;
  for (let i = 0; i < a.length; i += W) { const e = Math.min(i + W, a.length); for (let k = i; k < e; k++) if (a[k] !== b[k]) { d++; break; } }
  return d;
});

static void add(uint32_t at, uint32_t end) { if (end > at && nspan < MAXSPAN) { at &= ~4095u; span[nspan++] = (Span){at, (end - at + 4095u) & ~4095u}; } }
static void spans(Ctx *c, uint32_t brk, uint32_t vtop) {
    nspan = 0;
    add(TEB_ADDR, 0x20000u);
    add(STACK_LO, STACK_HI);
    for (uint32_t k = 0; k < rn_image_count; k++) add(rn_images[k].base, rn_images[k].base + rn_images[k].size);
    add(win32_heap_base(), brk);
    add(vtop, c->memsz);
}
static uint32_t total(void) { uint32_t n = 0; for (int k = 0; k < nspan; k++) n += span[k].size; return n; }

static int save(Ctx *c) {
    if (rn_grow) return MOM_GROW;
    uint32_t brk, vtop;
    win32_extent(&brk, &vtop);
    if (live) { d3d8_moment(c, MOM_DROP); win32_moment(c, MOM_DROP); live = 0; }
    int r = threads_moment(c, MOM_CHECK_SAVE);
    if (r) return r;
    spans(c, brk, vtop);
    uint32_t words = (STACK_HI - c->r[ESP]) / 4;
    uint32_t *ms = realloc(main_stack, 4 * words);
    if (!ms || !mom_alloc(total())) return MOM_MEMORY;
    main_stack = ms; main_esp = c->r[ESP]; main_ctx = *c;
    memcpy(main_stack, G(main_esp), 4 * words);
    if (d3d8_moment(c, MOM_SAVE) || win32_moment(c, MOM_SAVE)) return MOM_MEMORY;
    threads_moment(c, MOM_SAVE);
    dsound_moment(c, MOM_SAVE);                  // locks the mixer
    uint32_t off = 0;
    for (int k = 0; k < nspan; k++) { mom_save((uint32_t)(uintptr_t)G(span[k].at), span[k].size, off); off += span[k].size; }
    dsound_moment(c, MOM_UNLOCK);
    dinput8_moment(MOM_SAVE); input_moment(MOM_SAVE);
    box.bytes = total();
    live = 1;
    return 0;
}
static int restore(Ctx *c) {
    if (!live) return MOM_NONE;
    if (c->r[ESP] != main_esp || ld(c, main_esp, 4) != main_stack[0]) return MOM_SITE;
    int r = threads_moment(c, MOM_CHECK);
    if (r) return r;
    uint32_t words = (STACK_HI - main_esp) / 4, differ = 0;
    for (uint32_t k = 0; k < words; k++) {
        uint32_t now = ld(c, main_esp + 4 * k, 4);
        if (now != main_stack[k] && differ++ < 24) rn_log("moment: main stack %08x: saved %08x now %08x", main_esp + 4 * k, main_stack[k], now);
    }
    box.stack_diff = differ;
    d3d8_moment(c, MOM_BEFORE);                  // GPU objects made since the save go
    dsound_moment(c, MOM_LOCK);
    uint32_t brk, vtop, b0, v0;
    win32_extent(&brk, &vtop);
    win32_moment(c, MOM_RESTORE);
    win32_extent(&b0, &v0);
    uint32_t off = 0;
    for (int k = 0; k < nspan; k++) { mom_load((uint32_t)(uintptr_t)G(span[k].at), span[k].size, off); off += span[k].size; }
    if (brk > b0) memset(G((b0 + 4095u) & ~4095u), 0, brk > ((b0 + 4095u) & ~4095u) ? brk - ((b0 + 4095u) & ~4095u) : 0);     // fresh heap reads as zero, as it did
    dsound_moment(c, MOM_RESTORE);               // and unlocks
    threads_moment(c, MOM_RESTORE);
    uint8_t *mem = c->mem; uint32_t mb = c->mb;
    *c = main_ctx; c->mem = mem; c->mb = mb;
    d3d8_moment(c, MOM_RESTORE);
    dinput8_moment(MOM_RESTORE); input_moment(MOM_RESTORE);
    return 0;
}
// ---- a world for another process ---------------------------------------------------------------------------------------------
// The guest's main loop is `do frame while (al)` (exe 0x40bcf6..0x40bd06), so a new process needs no wasm frame of the old one: with the
// memory and the host tables in place it calls the frame function in the same loop (born_run). web/born.js keeps the world in the
// browser's storage: op 6 freezes the game at the top of a frame, the page copies the spans, the tables and the GPU's objects, and the game goes on.
int rn_born_load;
static uint8_t *sn; static size_t sn_n, sn_cap; static int sn_bad;
void files_reclaim_mem(void);
void snap(void *p, size_t n) {
    if (rn_born_load) { if (sn_n + n > sn_cap) { sn_bad = 1; memset(p, 0, n); return; } memcpy(p, sn + sn_n, n); sn_n += n; return; }
    if (sn_n + n > sn_cap) {
        size_t cap = 2 * (sn_n + n) + (1u << 20);
        uint8_t *q = realloc(sn, cap);
        if (!q) { files_reclaim_mem(); q = realloc(sn, cap); }
        if (!q) { cap = sn_n + n + (256u << 10); q = realloc(sn, cap); }
        if (!q) { sn_bad = 1; return; }
        sn = q; sn_cap = cap;
    }
    memcpy(sn + sn_n, p, n); sn_n += n;
}
void *snap_blob(void *p, size_t n) {
    uint8_t has = p != NULL;
    SNAP(has);
    if (!has) return NULL;
    if (rn_born_load) { p = sn_bad || sn_n + n > sn_cap ? NULL : malloc(n ? n : 1); if (!p) { sn_bad = 1; return NULL; } }
    snap(p, n);
    return p;
}
static int tables(Ctx *c) {
    static int (*const part[])(Ctx *) = {dispatch_born, images_born, threads_born, win32_born, files_born, user32_born, gdi32_born, dinput8_born, input_born, dsound_born, d3d8_born, cheats_born, widescreen_born};
    uint32_t head[4] = {0x4e524f42, sizeof(Ctx), c->memsz, sizeof part / sizeof *part}, was[4];
    memcpy(was, head, sizeof head);
    SNAP(head);
    if (memcmp(was, head, sizeof head)) { rn_log("born: the world is of another engine"); return 1; }
    for (uint32_t k = 0; k < head[3]; k++) {
        int r = part[k](c);
        uint32_t mark = 0xb0000000u + k;
        SNAP(mark);
        if (r || sn_bad || mark != 0xb0000000u + k) { rn_log("born: table %u: result %d, bad %d, mark %08x, at %u", k, r, sn_bad, mark, (unsigned)sn_n); return r ? r : MOM_MEMORY; }
    }
    return 0;
}
static int world_out(Ctx *c) {
    if (rn_grow) return MOM_GROW;
    int r = threads_moment(c, MOM_CHECK_SAVE);
    if (r) return r;
    if (files_ahead() && box.tries < (box.hurry ? 1 : 60)) return MOM_THREAD;      // the game plays on until they are here; not when a key waits for this
    double ta = emscripten_get_now();
    if (!gpu_empty()) gpu_submit(0);
    for (int k = 0; !gpu_idle(); k++) { if (k > 4000) return MOM_THREAD; emscripten_thread_sleep(0.5); }
    rn_born_load = 0; sn_n = 0; sn_bad = 0;
    Ctx me = *c;
    SNAP(me);
    if ((r = tables(c))) return r;
    uint32_t brk, vtop;
    win32_extent(&brk, &vtop);
    spans(c, brk, vtop);
    box.mem = (uint32_t)(uintptr_t)c->mem; box.spans = (uint32_t)(uintptr_t)span; box.nspan = (uint32_t)nspan; box.meta = (uint32_t)(uintptr_t)sn; box.nmeta = (uint32_t)sn_n; box.bytes = total();
    dsound_moment(c, MOM_LOCK);
    box.us_out = (uint32_t)(1000 * (emscripten_get_now() - ta));
    __atomic_store_n(&box.phase, 1, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(&box.phase, 8);
    double t0 = emscripten_get_now();
    while (__atomic_load_n(&box.phase, __ATOMIC_SEQ_CST) == 1 && emscripten_get_now() - t0 < 5000) emscripten_futex_wait(&box.phase, 1, 50);
    r = __atomic_load_n(&box.phase, __ATOMIC_SEQ_CST) == 2 ? 0 : MOM_BADOP;
    __atomic_store_n(&box.phase, 0, __ATOMIC_SEQ_CST);
    dsound_moment(c, MOM_UNLOCK);
    free(sn); sn = NULL; sn_cap = sn_n = 0;
    return r;
}
int born_boot(Ctx *c) {
    unsigned mem, at, n;
    double t0 = emscripten_get_now();
    if (sscanf(getenv("RN_BORN"), "%u,%u,%u", &mem, &at, &n) != 3) return 0;
    if (mem != (unsigned)(uintptr_t)c->mem) { rn_log("STOP born: guest memory at %u, the world was read to %u", (unsigned)(uintptr_t)c->mem, mem); return 0; }
    win32_clock_start();
    sn = malloc(n);
    if (!sn) return 0;
    memcpy(sn, G(at), n); memset(G(at), 0, n);      // the page laid the tables in the free middle of the guest block
    sn_cap = n; sn_n = 0; sn_bad = 0; rn_born_load = 1;
    Ctx me;
    SNAP(me);
    uint8_t *m = c->mem; uint32_t mb = c->mb;
    int r = tables(c);
    rn_born_load = 0;
    free(sn); sn = NULL; sn_cap = 0;
    if (r) { rn_log("STOP born: the world cannot go on here (%d)", r); return 0; }
    *c = me; c->mem = m; c->mb = mb;
    threads_main();
    input_moment(MOM_RESTORE);
    rn_log("born: %u KB of tables in %.1f ms, the game goes on at its frame, at %.0f", n >> 10, emscripten_get_now() - t0, EM_ASM_DOUBLE({ return performance.timeOrigin % 1e7 + performance.now(); }));
    return 1;
}
#define FRAME 0x40c020u
void born_run(Ctx *c) {
    c->r[ESP] += 4;                              // the return address of the frame's call
    uint32_t app = c->r[ECX];
    int nf = 0;
    const char *hold = getenv("RN_BORN_HOLD");
    box.hold = hold && *hold == '1';
    if (menulang_active() && !menulang_has_font()) menulang_born_apply(c);
    while (!c->halt) {
        c->r[ECX] = app;
        uint32_t go = call_guest(c, FRAME, 0, NULL);
        if (!nf && menulang_active() && menulang_has_font()) {
            uint64_t at = guest_us();
            menulang_born_apply(c);
            rn_guest_skew += guest_us() - at; win32_clock_sync();
        }
        if (!nf && box.hold) {                   // the first picture is up; the game waits for the player (web/born.js release)
            uint64_t at = guest_us();
            while (__atomic_load_n(&box.hold, __ATOMIC_SEQ_CST)) emscripten_futex_wait(&box.hold, 1, 1000);
            rn_guest_skew += guest_us() - at; win32_clock_sync(); input_moment(MOM_RESTORE);
        }
        // pthread_create waits for the page's thread, busy starting: the other threads begin once the first pictures are on their way.
        if (nf < 3 && ++nf == 3) { dsound_go(); threads_go(c); }
        if (c->halt) break;
        if (c->skipped) { rn_halt(c, "born: a catch above the frame function (%08x)", c->ret); break; }
        if (!(go & 0xff)) { rn_halt(c, "ExitProcess(0)"); break; }
    }
}

// Before the first instruction of the frame function (patches.py MID_HOOKS): always the same guest call stack, no guest frame below the loop.
void moment_top(Ctx *c) {
    uint32_t q = __atomic_load_n(&box.seq, __ATOMIC_ACQUIRE);
    if (q == box.done) return;
    uint64_t t0 = now_us();
    int r = MOM_BADOP;
    if (box.op == 1) r = save(c);
    else if (box.op == 6) { r = world_out(c); if (r > 0 && r < MOM_NEVER && ++box.tries < 600) { box.why = (uint32_t)r; return; } }
    else if (box.op == 2 || box.op == 5) {           // 5: a restore that also counts what still differs from the copy (test)
        r = restore(c);
        if (r > 0 && r < MOM_NEVER && ++box.tries < 600) { box.why = (uint32_t)r; return; }     // next frame
    } else if (box.op == 3) { if (live) { d3d8_moment(c, MOM_DROP); win32_moment(c, MOM_DROP); mom_free(); live = 0; } r = 0; }
    else if (box.op == 4 && live) {
        uint32_t off = 0, d = 0;
        for (int k = 0; k < nspan; k++) { uint32_t n = mom_diff((uint32_t)(uintptr_t)G(span[k].at), span[k].size, off); off += span[k].size; d += n; if (n) rn_log("moment: %08x +%u KB: %u KB differ", span[k].at, span[k].size >> 10, 4 * n); }
        box.dirty = d; r = 0;
    }
    win32_clock_sync();
    box.us = (uint32_t)(now_us() - t0); box.result = (uint32_t)r;
    if (box.op == 5 && !r) {
        uint32_t off = 0, d = 0;
        for (int k = 0; k < nspan; k++) { uint32_t n = mom_diff((uint32_t)(uintptr_t)G(span[k].at), span[k].size, off); off += span[k].size; d += n; if (n) rn_log("moment: after the restore %08x +%u KB: %u pages differ", span[k].at, span[k].size >> 10, n); }
        box.dirty = d;
    }
    rn_log("moment: op %u result %d in %.1f ms, %u MB, %u tries, stack words that differ %u", box.op, r, box.us / 1000.0, box.bytes >> 20, box.tries, box.stack_diff);
    box.tries = 0;
    __atomic_store_n(&box.done, q, __ATOMIC_RELEASE);
}
// A new level needs the slots and the memory: the caller lets the moment go.
void moment_drop(Ctx *c) { if (live) { d3d8_moment(c, MOM_DROP); win32_moment(c, MOM_DROP); live = 0; } }
#else
void moment_top(Ctx *c) { (void)c; }
int born_boot(Ctx *c) { (void)c; return 0; }
void born_run(Ctx *c) { (void)c; }
int rn_born_load;
void snap(void *p, size_t n) { (void)p; (void)n; }
void *snap_blob(void *p, size_t n) { (void)n; return p; }
void moment_drop(Ctx *c) { (void)c; }
#endif
