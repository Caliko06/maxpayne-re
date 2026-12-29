// Coroutines for the lite web build (RN_LITE; empty otherwise). Every host pthread (guest threads, the mixer,
// prefetch workers) is a coroutine on its own C stack; one runs at a time, as under the pthread build's GIL
// (host/threads.c). A switch is a JSPI suspension: the running stack waits on a promise, the next one resumes.
// A blocked coroutine waits for a word to change (cond var, futex) or a deadline; when none can run, the worker
// idles until the earliest deadline or Module.rnWake() (gpu.js / audio after they write a word the game waits on).
// Prototype that proved the switch (Air, Chrome headless without COOP/COEP): 100,003 switches, 1.56 us each.
#ifdef RN_LITE
#include <emscripten.h>
#include <emscripten/stack.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

void _emscripten_stack_restore(uintptr_t sp);   // compiler-rt stack_ops (stackRestore)
extern char __start_rn_tls[], __stop_rn_tls[];   // host/lite/shim.h puts every thread-local here
void rn_co_regs_save(uint64_t *to), rn_co_regs_load(const uint64_t *from);   // host/lite/x2w_regs.s

enum { CO_FREE, CO_RUN, CO_READY, CO_WAIT, CO_DONE };
typedef struct Co {
    int state, started;
    void *(*fn)(void *);
    void *arg;
    uintptr_t sp, base, end;
    uint8_t *stack;
    const volatile uint32_t *word;     // CO_WAIT: runnable once *word != val ...
    uint32_t val;
    double deadline;                   // ... or once emscripten_get_now() >= deadline (0: none)
    uint8_t *tls;                      // this coroutine's copy of the rn_tls section while it is switched out
    uint64_t regs[6];                  // its x2w guest-CPU globals while it is switched out (host/lite/x2w_regs.s)
} Co;
#define NCO 128
static Co co[NCO];
static int nco = 1, cur;              // co[0] = main()
static uint8_t *tls_fresh;            // the section as a new thread sees it (before main changed anything)
static size_t tls_n;
static double turn_at, slice_at;      // last return to the event loop; when the running coroutine got its turn

__attribute__((constructor)) static void co_tls_init(void) {
    tls_n = (size_t)(__stop_rn_tls - __start_rn_tls);
    tls_fresh = malloc(tls_n + 1);
    memcpy(tls_fresh, __start_rn_tls, tls_n);
    co[0].state = CO_RUN; co[0].started = 1;
    co[0].tls = malloc(tls_n + 1);
}

static int co_lowmem(void) {
    static int v = -1;
    if (v < 0) {
        const char *l = getenv("RN_LOWMEM"), *c = getenv("RN_COMPACT"), *g = getenv("RN_GROW");
        v = (l && *l && strcmp(l, "0") != 0) || (c && *c && strcmp(c, "0") != 0) || (g && *g && strcmp(g, "0") != 0);
    }
    return v;
}
static void co_reap(void) {
    for (int k = 1; k < nco; k++) {
        if (k == cur || co[k].state != CO_DONE) continue;
        free(co[k].stack); co[k].stack = NULL;
        free(co[k].tls); co[k].tls = NULL;
        co[k].fn = NULL; co[k].arg = NULL; co[k].word = NULL;
        co[k].base = co[k].end = co[k].sp = 0; co[k].deadline = 0; co[k].started = 0;
        co[k].state = CO_FREE;
    }
    while (nco > 1 && co[nco - 1].state == CO_FREE) nco--;
}
EM_JS(void, co_js_init, (void), {
    Module.rnWake = () => { const w = Module.coWaker; if (w) { Module.coWaker = null; w(); } };
    const mc = new MessageChannel();
    mc.port1.onmessage = () => { const f = Module.coTick; Module.coTick = null; if (f) f(); };
    Module.coMC = mc;
});
// Park `from` and run `to`: resolve its promise, or enter it for the first time on its own stack.
EM_ASYNC_JS(void, co_js_switch, (int from, int to, uintptr_t top, uintptr_t end, int start, int done), {
    return new Promise(res => {
        if (!done) (Module.coRes = Module.coRes || [])[from] = res;
        if (start) queueMicrotask(() => { wasmExports.emscripten_stack_set_limits(top, end); wasmExports._emscripten_stack_restore(top); Module._rn_co_entry(to); });
        else { const r = Module.coRes[to]; Module.coRes[to] = null; queueMicrotask(r); }
    });
});
// Nothing can run: give the worker's event loop the turn (GPU, audio, input, file replies) for up to `ms`.
EM_ASYNC_JS(void, co_js_idle, (double ms), {
    return new Promise(res => {
        let done = false;
        const fin = () => { if (done) return; done = true; Module.coWaker = null; res(); };
        Module.coWaker = fin;
        if (ms <= 0) { Module.coTick = fin; Module.coMC.port2.postMessage(0); }
        else setTimeout(fin, ms);
    });
});

static int ready(Co *c, double now) {
    if (c->state == CO_READY) return 1;
    if (c->state != CO_WAIT) return 0;
    if (c->deadline && now >= c->deadline) return 1;
    return c->word && *c->word != c->val;
}
static void switch_to(int to) {
    int from = cur;
    Co *f = &co[from], *t = &co[to];
    int done = f->state == CO_DONE;
    if (!done) {
        memcpy(f->tls, __start_rn_tls, tls_n);
        rn_co_regs_save(f->regs);
        f->sp = emscripten_stack_get_current();
        f->base = emscripten_stack_get_base();
        f->end = emscripten_stack_get_end();
    }
    memcpy(__start_rn_tls, t->tls, tls_n);
    rn_co_regs_load(t->regs);         // a new coroutine starts with zeros: its first x2w entry sets them from its Ctx
    int start = !t->started;
    t->started = 1;
    cur = to;
    co_js_switch(from, to, t->base, t->end, start, done);
    co_reap();
    emscripten_stack_set_limits((void *)f->base, (void *)f->end);
    _emscripten_stack_restore(f->sp);
}
static void idle(double ms) {
    static int inited;
    if (!inited) { inited = 1; co_js_init(); }
    co_js_idle(ms);
    turn_at = emscripten_get_now();
}
// The running coroutine has set its state (READY, WAIT, DONE): run the next runnable one, round robin, itself last.
static void block(void) {
    for (;;) {
        co_reap();
        double now = emscripten_get_now();
        if (now - turn_at >= 8) { idle(0); now = emscripten_get_now(); }   // switches are microtasks: let the event loop in
        for (int k = 1; k <= nco; k++) {
            int n = (cur + k) % nco;
            if (!ready(&co[n], now)) continue;
            co[n].state = CO_RUN; co[n].word = NULL; co[n].deadline = 0;
            slice_at = now;
            if (n != cur) switch_to(n);
            return;
        }
        double soon = 0;
        int has_word = 0;
        for (int n = 0; n < nco; n++) {
            if (co[n].state != CO_WAIT) continue;
            if (co[n].word) has_word = 1;
            if (co[n].deadline && (!soon || co[n].deadline < soon)) soon = co[n].deadline;
        }
        // JS callers (gpu.js, lite_worker.js) invoke Module.rnWake() on word writes; use 16 ms / 50 ms fallback instead of 2 ms polling.
        double cap = has_word ? 16.0 : 50.0;
        double ms = soon ? soon - now : cap;
        idle(ms > cap ? cap : ms < 0 ? 0 : ms);
    }
}
static void wait_word(const volatile void *word, uint32_t val, double ms) {
    Co *c = &co[cur];
    c->state = CO_WAIT; c->word = word; c->val = val;
    c->deadline = ms >= 0 ? emscripten_get_now() + ms : 0;
    block();
}
static void sleep_ms(double ms) {
    Co *c = &co[cur];
    c->state = CO_WAIT; c->word = NULL;
    c->deadline = emscripten_get_now() + (ms > 0 ? ms : 0) + 1e-3;
    block();
}
int rn_co_yield(void) { co[cur].state = CO_READY; block(); return 0; }
// Windows preempts a thread after its quantum: guest threads that poll a flag set by another thread rely on it.
void rn_co_slice(void) {
    static unsigned calls;
    if (++calls & 255) return;
    double now = emscripten_get_now();
    if (now - turn_at >= 16) { rn_co_yield(); return; }
    if (nco > 1 && now - slice_at >= 20) {
        for (int k = 1; k < nco; k++) {
            int n = (cur + k) % nco;
            if (ready(&co[n], now)) { rn_co_yield(); return; }
        }
    }
}

EMSCRIPTEN_KEEPALIVE void rn_co_entry(int id) {
    co_reap();
    Co *c = &co[id];
    c->fn(c->arg);
    c->state = CO_DONE;
    for (;;) block();          // a finished coroutine never runs again; its stack is freed as soon as we switch off it
}
int rn_co_pthread_create(pthread_t *restrict t, const pthread_attr_t *restrict a, void *(*fn)(void *), void *restrict arg) {
    co_reap();
    int low = co_lowmem();
    size_t size = low ? (128u << 10) : (256u << 10);
    if (a) {
        pthread_attr_getstacksize(a, &size);
        size_t cap = low ? (512u << 10) : (1u << 20);
        if (size > cap) size = cap;
    }
    if (size < (128u << 10)) size = 128u << 10;
    int id = 1;
    while (id < nco && co[id].state != CO_FREE) id++;
    if (id == NCO) { fprintf(stderr, "coro: more than %d threads\n", NCO); return 11; }
    if (id == nco) nco++;
    Co *c = &co[id];
    if (c->stack) { free(c->stack); c->stack = NULL; }
    if (!c->tls) c->tls = malloc(tls_n + 1);
    if (!c->tls) { fprintf(stderr, "coro: no memory for tls\n"); return 11; }
    memcpy(c->tls, tls_fresh, tls_n);
    c->stack = aligned_alloc(16, size);
    if (!c->stack) { fprintf(stderr, "coro: no memory for a %zu KB stack\n", size >> 10); return 11; }
    c->base = ((uintptr_t)c->stack + size) & ~(uintptr_t)15;
    c->end = (uintptr_t)c->stack;
    c->fn = fn; c->arg = arg; c->started = 0; c->word = NULL; c->deadline = 0;
    c->state = CO_READY;
    if (t) *t = (pthread_t)(uintptr_t)id;
    return 0;
}
// A condition variable is its first word, bumped by signal/broadcast (spurious wakeups are allowed by POSIX).
int rn_co_cond_wait(pthread_cond_t *restrict cv, pthread_mutex_t *restrict mu) {
    (void)mu;
    volatile uint32_t *w = (volatile uint32_t *)cv;
    wait_word(w, *w, -1);
    return 0;
}
int rn_co_cond_timedwait(pthread_cond_t *restrict cv, pthread_mutex_t *restrict mu, const struct timespec *restrict abs) {
    (void)mu;
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    double ms = (double)(abs->tv_sec - now.tv_sec) * 1000 + (double)(abs->tv_nsec - now.tv_nsec) / 1e6;
    volatile uint32_t *w = (volatile uint32_t *)cv;
    uint32_t v = *w;
    wait_word(w, v, ms > 0 ? ms : 0);
    return *w != v ? 0 : 110;   // ETIMEDOUT
}
int rn_co_cond_signal(pthread_cond_t *cv) { (*(volatile uint32_t *)cv)++; return 0; }
int rn_co_cond_broadcast(pthread_cond_t *cv) { (*(volatile uint32_t *)cv)++; return 0; }
int rn_co_futex_wait(volatile void *addr, uint32_t val, double ms) {
    if (*(volatile uint32_t *)addr != val) return -11;   // -EWOULDBLOCK, as emscripten_futex_wait
    wait_word(addr, val, ms == ms && ms < 1e300 ? ms : -1);
    return 0;
}
EM_JS(void, co_js_kick, (void), { Module.rnKick?.(); });   // gpu.js in this worker: a new packet is ready
int rn_co_futex_wake(volatile void *addr, int count) { (void)addr; (void)count; co_js_kick(); return 0; }
int rn_co_nanosleep(const struct timespec *req, struct timespec *rem) {
    if (rem) rem->tv_sec = rem->tv_nsec = 0;
    sleep_ms((double)req->tv_sec * 1000 + (double)req->tv_nsec / 1e6);
    return 0;
}
int rn_co_usleep(unsigned us) { sleep_ms(us / 1000.0); return 0; }
#endif
