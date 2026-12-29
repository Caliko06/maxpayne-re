// Threads and synchronization. Every guest thread is a host thread, but one global lock (the GIL,
// handed out in ticket order) lets only one of them run guest code at a time. A thread gives the
// lock up only inside APIs that block on Windows: Sleep, waits, a critical section owned by another
// thread. So the guest sees real threads; the lifted code needs no atomics.
#include <pthread.h>
#include <stdatomic.h>
#include <sched.h>
#include <time.h>
#include "host.h"
#include "moment.h"

#define PROCESS_ID 0x8
#define WAIT_TIMEOUT 0x102u
#define INFINITE 0xffffffffu

// A thread is created (suspended or not), runs, and ends; a timer thread parks instead and a new timeSetEvent re-arms it.
enum { T_NEW, T_RUNNING, T_PARKED, T_DONE };
typedef struct Thread {
    Ctx ctx;
    uint32_t id, handle, start, param, exit_code;
    int state, suspended, is_timer, refs;     // state: T_*; suspended: the SuspendThread count; refs: open H_THREAD handles
    pthread_t pt;
    uint32_t timer_ms, timer_flags, timer_user, timer_id, killed;   // winmm timers
    uint32_t stack_base, stack_size, stack_top, teb;
} Thread;
static Thread *threads[64];
static int nthreads;

static pthread_mutex_t gm = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t scv = PTHREAD_COND_INITIALIZER;   // some object changed state
static unsigned long next_ticket, serving, gen;

// Per-thread FIFO GIL waiter (Mafia II M2-GIL-HERD-01): signals only the head waiter instead of broadcast thundering herd.
typedef struct GilWaiter {
    pthread_cond_t *cv;
    int granted;
    struct GilWaiter *next;
} GilWaiter;
static GilWaiter *gil_head, *gil_tail;
static int gil_held;
static __thread pthread_cond_t tls_cv;
static __thread int tls_cv_init;
static pthread_cond_t *my_cv(void) {
    if (!tls_cv_init) { pthread_cond_init(&tls_cv, NULL); tls_cv_init = 1; }
    return &tls_cv;
}
static void gil_hand_off(void) {
    serving++;
    if (gil_head) {
        GilWaiter *w = gil_head;
        gil_head = w->next;
        if (!gil_head) gil_tail = NULL;
        w->granted = 1;
        pthread_cond_signal(w->cv);
    } else {
        gil_held = 0;
    }
}

static uint64_t slice_start, hold_start;
static __thread int is_main;
double rn_bp[BP_N];
static int bp_cur; static uint64_t bp_t;
int bp_in(int b) {
    if (!is_main) return -1;
    uint64_t t = now_us(); int p = bp_cur;
    if (bp_t) rn_bp[p] += (double)(t - bp_t) / 1000;
    bp_t = t; bp_cur = b;
    return p;
}
void bp_out(int p) { if (p >= 0) bp_in(p); }
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
EMSCRIPTEN_KEEPALIVE uint32_t rn_bootprof_addr(void) { return (uint32_t)(uintptr_t)rn_bp; }
#endif
int rn_gil_off;
static __thread Thread *self;           // this guest thread (NULL: the main thread)
// A suspended thread (SuspendThread) runs no guest code: when its GIL turn comes it hands the turn on and waits
// until ResumeThread brings its count to 0. Only the GIL holder runs guest code, so it stops between APIs.
void gil_acquire(void) {
    if (rn_gil_off) return;
    pthread_mutex_lock(&gm);
    int contended = gil_held || (self && self->suspended);
    uint64_t t0 = contended ? now_us() : 0;
    for (;;) {
        next_ticket++;
        if (!gil_held) {
            gil_held = 1;
        } else {
            GilWaiter w = {my_cv(), 0, NULL};
            if (gil_tail) gil_tail->next = &w; else gil_head = &w;
            gil_tail = &w;
            while (!w.granted) pthread_cond_wait(w.cv, &gm);
        }
        if (!self || !self->suspended) break;
        gil_hand_off();
        while (self->suspended) pthread_cond_wait(&scv, &gm);
    }
    int has_waiter = gil_head != NULL;
    pthread_mutex_unlock(&gm);
    if (contended || has_waiter) {
        uint64_t t1 = now_us();
        slice_start = hold_start = t1;
        if (contended) *(is_main ? &rn_telem.gil_main_ms : &rn_telem.gil_other_ms) += (double)(t1 - t0) / 1000.0;
    } else {
        slice_start = hold_start = 0;
    }
}
// Windows preempts a thread when its quantum (about 20 ms on XP) ends. A guest that polls for work
// done by another thread relies on it. The GIL holder gives its turn away at the next API call
// once it has run a quantum (since it got the GIL) while another thread waits for the GIL.
// Zero clock calls when uncontended; when a waiter exists, polls every 256th API call (Mafia II threads.c).
#define QUANTUM_US 20000
static unsigned slice_calls;
void gil_slice(void) {
#ifdef RN_LITE
    rn_co_slice();     // host/coro.c: the quantum preemption of the lite build (no GIL: one coroutine runs at a time)
    return;
#endif
    if (rn_gil_off) return;
    if (!__atomic_load_n(&gil_head, __ATOMIC_RELAXED)) return;
    if (++slice_calls & 255) return;
    uint64_t now = now_us();
    if (!slice_start) { slice_start = hold_start = now; return; }
    if (now - slice_start < QUANTUM_US) return;
    gil_release();
    gil_acquire();
}
void rn_spin(void) { gil_release(); sched_yield(); gil_acquire(); }
static void count_hold(void) {
    if (!hold_start) return;
    double held = (double)(now_us() - hold_start) / 1000.0, *m = is_main ? &rn_telem.hold_main_max_ms : &rn_telem.hold_other_max_ms;
    if (held > *m) *m = held;
    // RN_HOLD=<ms>: who ended a long main-thread hold, and how many API calls it spanned with a waiter queued (debug)
    static int hold_log = -1;
    if (hold_log < 0) hold_log = getenv("RN_HOLD") ? atoi(getenv("RN_HOLD")) : 0;
    if (hold_log && is_main && held >= hold_log) {
        static unsigned logged, last_calls;
        if (logged++ < 40) { rn_log("hold %.0f ms, %u API calls with a waiter", held, slice_calls - last_calls); rn_backtrace(g_ctx); }
        last_calls = slice_calls;
    }
}
void gil_release(void) {
    if (rn_gil_off) return;
    count_hold();
    pthread_mutex_lock(&gm);
    gil_hand_off();
    pthread_mutex_unlock(&gm);
}
static void notify(void) {
    pthread_mutex_lock(&gm);
    gen++;
    pthread_cond_broadcast(&scv);
    pthread_mutex_unlock(&gm);
}
// Give up the GIL until some object changes state or the deadline (µs, 0 = none) passes.
static void wait_change(uint64_t deadline) {
    uint64_t t0 = now_us();
    count_hold();
    pthread_mutex_lock(&gm);
    unsigned long g = gen;
    gil_hand_off();
    while (gen == g) {
        uint64_t now = now_us();
        if (deadline && now >= deadline) break;
        uint64_t step = deadline ? deadline - now : 100000;
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        uint64_t ns = (uint64_t)ts.tv_nsec + step * 1000;
        ts.tv_sec += ns / 1000000000ull;
        ts.tv_nsec = ns % 1000000000ull;
        pthread_cond_timedwait(&scv, &gm, &ts);
        win32_clock_sync();
    }
    pthread_mutex_unlock(&gm);
    win32_clock_sync();
    if (is_main) rn_telem.idle_main_ms += (double)(now_us() - t0) / 1000;   // before the GIL is back: this thread's field
    gil_acquire();
}

static uint32_t tid(Ctx *c) { return ld(c, c->fs + 0x24, 4); }

static void teb_init(Ctx *c, uint32_t teb, uint32_t lo, uint32_t hi, uint32_t id) {
    c->fs = teb;
    st(c, teb + 0x00, 0xffffffffu, 4);     // SEH chain end
    st(c, teb + 0x04, hi, 4);
    st(c, teb + 0x08, lo, 4);
    st(c, teb + 0x18, teb, 4);
    st(c, teb + 0x20, PROCESS_ID, 4);
    st(c, teb + 0x24, id, 4);
    st(c, teb + 0x2c, teb + 0xe10, 4);     // TLS slots
    st(c, teb + 0x30, PEB_ADDR, 4);
}

void threads_init(Ctx *c) {
#ifdef RN_LITE
    rn_gil_off = 1;    // host/coro.c runs one coroutine at a time: the GIL has nothing to guard
#endif
    teb_init(c, TEB_ADDR, STACK_LO, STACK_HI, 0xc);
    is_main = 1;
    gil_acquire();
}

// ---- threads -------------------------------------------------------------------------------
// RN_THREADLOG=1: every pthread start and end with the live count and its peak (guest threads here; the mixer, the
// async check helper and the level prefetch workers declare this in their .c). PTHREAD_POOL_SIZE (build.py) must
// cover the peak plus the proxied main thread.
void rn_threads_live(int d, const char *who) {
    static atomic_int live, peak;
    static int on = -1;
    if (on < 0) on = getenv("RN_THREADLOG") != NULL;
    int n = atomic_fetch_add(&live, d) + d, p = atomic_load(&peak);
    while (n > p && !atomic_compare_exchange_weak(&peak, &p, n)) {}
    if (on) rn_log("threads: %c%s live %d peak %d", d > 0 ? '+' : '-', who, n, n > p ? n : p);
}
static void *run(void *arg) {
    Thread *t = arg;
    self = t;
    gil_acquire();
    Ctx *c = &t->ctx;
    uint32_t args[1] = {t->param};
    if (rn_trace()) rn_log("thread %x starts at %08x", t->id, t->start);
    uint32_t r = call_guest(c, t->start, 1, args);
    if (c->skipped) rn_halt(c, "thread %x: a return to %08x reached the thread base", t->id, c->ret);
    if (c->halt) rn_stop(c);
    t->exit_code = r;
    t->state = T_DONE;
    notify();
    gil_release();
    rn_threads_live(-1, "guest");
    return NULL;
}
// winmm timer: TIME_PERIODIC (1) or one shot; TIME_CALLBACK_EVENT_SET (0x10) or a TIMECALLBACK.
// A one-shot or killed timer's thread does not end: it parks until a new timeSetEvent re-arms it
// (reuse_timer). Games re-arm one-shot timers from inside the callback, every few milliseconds, and a
// thread start on the web waits for the page's thread, with the GIL held (measured: 16% of the main
// thread's race time waiting for that GIL).
static void *run_timer(void *arg) {
    Thread *t = arg;
    self = t;
    gil_acquire();
    Ctx *c = &t->ctx;
    for (;;) {
        uint64_t next = now_us();
        do {
            next += (uint64_t)t->timer_ms * 1000;
            while (!t->killed && now_us() < next) wait_change(next);
            if (t->killed) break;
            if (t->timer_flags & 0x10) {
                Handle *h = get_handle(t->start);
                if (h && h->kind == H_EVENT) { h->signaled = 1; notify(); }
            } else {
                uint32_t args[5] = {t->timer_id, 0, t->timer_user, 0, 0};
                call_guest(c, t->start, 5, args);
                if (c->halt) rn_stop(c);
            }
        } while (!t->killed && (t->timer_flags & 1));
        t->timer_id = 0;
        t->state = T_PARKED;
        while (t->state == T_PARKED) wait_change(0);
    }
    return NULL;
}
static void start_fn(Thread *t, void *(*fn)(void *)) {
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setstacksize(&a, getenv("RN_COMPACT") ? (2u << 20) : getenv("RN_LOWMEM") ? (4u << 20) : (16u << 20));   // lifted guest calls are host calls; 2 MB compact, 4 MB lowmem
    t->state = T_RUNNING;
    rn_threads_live(1, t->is_timer ? "timer" : "guest");     // before: a short thread may end before pthread_create returns
    int err = pthread_create(&t->pt, &a, fn, t);
    pthread_attr_destroy(&a);
    if (err) { fprintf(stderr, "pthread_create failed\n"); exit(1); }
    pthread_detach(t->pt);
}
static void start(Thread *t) { start_fn(t, run); }
static Thread *thread_of(uint32_t h) {
    Handle *x = get_handle(h);
    return x && x->kind == H_THREAD ? x->thread : NULL;
}

static uint32_t next_tid = 0x10;
static uint32_t alloc_tid(void) {
    for (;;) {
        uint32_t id = next_tid;
        next_tid += 4;
        if (next_tid < 0x10) next_tid = 0x10;
        if (id == 0xc) continue;
        int used = 0;
        for (int k = 0; k < nthreads; k++) if (threads[k] && threads[k]->id == id) { used = 1; break; }
        if (!used) return id;
    }
}

static Thread *new_thread(Ctx *c, uint32_t size) {
    uint32_t reserve = size > 0x100000 ? size : 0x100000;
    Thread *t = NULL;
    for (int k = 0; k < nthreads; k++) {
        Thread *cand = threads[k];
        if (!cand->is_timer && cand->state == T_DONE && cand->refs == 0 && cand->stack_size >= reserve) {
            t = cand;
            break;
        }
    }
    if (t) {
        uint32_t stack_base = t->stack_base, stack_size = t->stack_size, teb = t->teb;
        memset(t, 0, sizeof *t);
        t->stack_base = stack_base; t->stack_size = stack_size; t->teb = teb;
        memset(G(teb), 0, 0x1000);
        memset(G(stack_base), 0, stack_size);
    } else {
        for (int k = 0; k < nthreads; k++) {
            Thread *cand = threads[k];
            if (!cand->is_timer && cand->state == T_DONE && cand->refs == 0) { t = cand; break; }
        }
        if (t) {
            uint32_t old_stack = t->stack_base;
            uint32_t stack = virtual_reserve(c, reserve);
            if (!stack) { set_error(c, 8); return NULL; }
            if (old_stack) virtual_free(old_stack);
            uint32_t teb = t->teb;
            memset(t, 0, sizeof *t);
            t->stack_base = stack; t->stack_size = reserve; t->teb = teb;
            memset(G(teb), 0, 0x1000);
        } else {
            if (nthreads == 64) { rn_halt(c, "too many threads"); return NULL; }
            t = calloc(1, sizeof *t);
            if (!t) { set_error(c, 8); return NULL; }
            uint32_t stack = virtual_reserve(c, reserve), teb = guest_alloc(0x1000);
            if (!stack || !teb) { set_error(c, 8); free(t); return NULL; }
            t->stack_base = stack; t->stack_size = reserve; t->teb = teb;
            threads[nthreads++] = t;
        }
    }
    t->ctx = *c;                      // same memory; fresh registers below
    memset(t->ctx.r, 0, sizeof t->ctx.r);
    t->ctx.halt = t->ctx.uw = t->ctx.skipped = 0; t->ctx.cf = t->ctx.zf = t->ctx.sf = t->ctx.of = t->ctx.pf = t->ctx.df = t->ctx.af = 0;
    finit(&t->ctx);
    t->ctx.fcw = 0x27f;
    t->id = alloc_tid();
    teb_init(&t->ctx, t->teb, t->stack_base, t->stack_base + t->stack_size, t->id);
    t->stack_top = t->stack_base + t->stack_size - 16;
    t->ctx.r[ESP] = t->stack_top;
    return t;
}
// A new timer takes a parked timer thread (its stack and TEB too); timeSetEvent_ wakes it.
static Thread *reuse_timer(void) {
    for (int k = 0; k < nthreads; k++) {
        Thread *t = threads[k];
        if (!t->is_timer || t->state != T_PARKED) continue;
        memset(t->ctx.r, 0, sizeof t->ctx.r);
        t->ctx.halt = t->ctx.uw = t->ctx.skipped = 0; t->ctx.cf = t->ctx.zf = t->ctx.sf = t->ctx.of = t->ctx.pf = t->ctx.df = t->ctx.af = 0;
        finit(&t->ctx);
        t->ctx.fcw = 0x27f;
        t->ctx.r[ESP] = t->stack_top;
        t->state = T_RUNNING; t->killed = 0;
        return t;
    }
    return NULL;
}
static uint32_t CreateThread_(Ctx *c) {
    uint32_t size = ARG(1), entry = ARG(2), param = ARG(3), flags = ARG(4), out = ARG(5);
    Thread *t = new_thread(c, size);
    if (!t) return 0;
    t->start = entry; t->param = param;
    t->handle = new_handle(H_THREAD);
    if (!t->handle) { t->state = T_DONE; set_error(c, 8); return 0; }
    get_handle(t->handle)->thread = t;
    t->refs = 1;
    if (out) st(c, out, t->id, 4);
    rn_log("CreateThread %08x(%08x) -> thread %x%s", entry, param, t->id, (flags & 4) ? " suspended" : "");
    if (flags & 4) t->suspended = 1;
    else start(t);
    return t->handle;
}
static uint32_t ResumeThread_(Ctx *c) {
    Thread *t = thread_of(ARG(0));
    if (!t) { rn_halt(c, "ResumeThread on handle %08x", ARG(0)); return 0xffffffffu; }
    pthread_mutex_lock(&gm);
    uint32_t prev = (uint32_t)t->suspended;
    if (t->suspended) t->suspended--;
    pthread_mutex_unlock(&gm);
    if (prev == 1 && t->state == T_NEW) start(t);
    else if (prev == 1) notify();
    return prev;
}
// The caller holds the GIL, so the target is not running guest code; it parks at its next GIL turn.
static uint32_t SuspendThread_(Ctx *c) {
    Thread *t = thread_of(ARG(0));
    if (!t) { set_error(c, 6); return 0xffffffffu; }
    pthread_mutex_lock(&gm);
    uint32_t prev = (uint32_t)t->suspended++;
    pthread_mutex_unlock(&gm);
    return prev;
}
static uint32_t GetExitCodeThread_(Ctx *c) {
    Thread *t = thread_of(ARG(0));
    if (!t) { set_error(c, 6); return 0; }
    st(c, ARG(1), t->state == T_DONE ? t->exit_code : 259, 4);    // STILL_ACTIVE
    return 1;
}
// msvcrt _endthreadex 0x10803852 (AfxEndThread, the end of the sound thread proc 0x10303360). Lifted frames hold no state.
static uint32_t ExitThread_(Ctx *c) {
    if (!self || self->is_timer) { rn_halt(c, "ExitThread(%u) on the main or a timer thread", ARG(0)); return 0; }
    self->exit_code = ARG(0);
    self->state = T_DONE;
    notify();
    gil_release();
    rn_threads_live(-1, "guest");
    pthread_exit(NULL);
}
static uint32_t TerminateThread_(Ctx *c) { rn_halt(c, "TerminateThread(%08x)", ARG(0)); return 0; }
static uint32_t GetCurrentThreadId_(Ctx *c) { return tid(c); }

static uint32_t next_timer_id = 1;
static uint32_t timeSetEvent_(Ctx *c) {
    uint32_t ms = ARG(0), cb = ARG(2), user = ARG(3), flags = ARG(4);
    if (flags & ~0x111u) { rn_halt(c, "timeSetEvent flags %08x", flags); return 0; }
    Thread *t = reuse_timer(), *parked = t;
    if (!t) t = new_thread(c, 0);
    if (!t) return 0;
    t->timer_ms = ms ? ms : 1; t->timer_flags = flags; t->timer_user = user; t->start = cb;
    t->is_timer = 1;
    uint32_t id = next_timer_id++;
    if (!id) id = next_timer_id++;
    t->timer_id = id;
    if (rn_trace()) rn_log("timeSetEvent %u ms -> %s %08x", ms, (flags & 0x10) ? "event" : "callback", cb);
    if (parked) notify();
    else start_fn(t, run_timer);
    return t->timer_id;
}
static uint32_t timeKillEvent_(Ctx *c) {
    uint32_t id = ARG(0);
    if (!id) return 97;   // TIMERR_NOCANDO
    for (int k = 0; k < nthreads; k++)
        if (threads[k]->state != T_PARKED && threads[k]->timer_id && threads[k]->timer_id == id) {
            threads[k]->killed = 1; threads[k]->timer_id = 0; notify(); return 0;
        }
    return 97;   // TIMERR_NOCANDO
}

// Pseudo handles of this process/thread duplicate into a real handle.
static uint32_t DuplicateHandle_(Ctx *c) {
    uint32_t src = ARG(1), out = ARG(3);
    if (ARG(0) != 0xffffffffu || ARG(2) != 0xffffffffu || (src != 0xfffffffeu && src != 0xffffffffu)) {
        rn_halt(c, "DuplicateHandle of handle %08x", src);
        return 0;
    }
    uint32_t h = new_handle(H_THREAD);
    if (!h) { set_error(c, 8); return 0; }
    if (src == 0xfffffffeu)
        for (int k = 0; k < nthreads; k++)
            if (threads[k]->id == tid(c)) { get_handle(h)->thread = threads[k]; threads[k]->refs++; break; }
    if (out) st(c, out, h, 4);
    return 1;
}

// ---- waits ---------------------------------------------------------------------------------
// 1 = signaled (and consumed for auto-reset events and mutexes), 0 = not yet, -1 = not waitable.
static int try_take(Ctx *c, uint32_t hv) {
    Handle *h = get_handle(hv);
    if (!h) return -1;
    switch (h->kind) {
    case H_EVENT:
        if (!h->signaled) return 0;
        if (!h->manual) h->signaled = 0;
        return 1;
    case H_MUTEX:
        if (h->count && h->owner != tid(c)) return 0;
        h->owner = tid(c);
        h->count++;
        return 1;
    case H_THREAD:
        return h->thread ? h->thread->state == T_DONE : -1;
    }
    return -1;
}
static uint64_t deadline_of(uint32_t ms) { return ms == INFINITE ? 0 : now_us() + (uint64_t)ms * 1000 + (ms == 0); }

static uint32_t WaitForSingleObject_(Ctx *c) {
    uint32_t h = ARG(0), ms = ARG(1);
    uint64_t dl = deadline_of(ms);
    for (;;) {
        int r = try_take(c, h);
        if (r < 0) { rn_halt(c, "WaitForSingleObject on handle %08x", h); return 0; }
        if (r) return 0;
        if (ms == 0 || (dl && now_us() >= dl)) return WAIT_TIMEOUT;
        if (ms == INFINITE && nthreads == 0) { rn_halt(c, "WaitForSingleObject(INFINITE) with no other thread"); return 0; }
        wait_change(dl);
    }
}
static uint32_t WaitForMultipleObjects_(Ctx *c) {
    uint32_t n = ARG(0), arr = ARG(1), all = ARG(2), ms = ARG(3);
    uint64_t dl = deadline_of(ms);
    if (all) { rn_halt(c, "WaitForMultipleObjects(wait all)"); return 0; }
    for (;;) {
        for (uint32_t k = 0; k < n; k++) {
            int r = try_take(c, ld(c, arr + 4 * k, 4));
            if (r < 0) { rn_halt(c, "WaitForMultipleObjects on handle %08x", ld(c, arr + 4 * k, 4)); return 0; }
            if (r) return k;
        }
        if (ms == 0 || (dl && now_us() >= dl)) return WAIT_TIMEOUT;
        wait_change(dl);
    }
}
static uint32_t Sleep_(Ctx *c) {
    uint32_t ms = ARG(0);
    uint64_t t0 = is_main ? now_us() : 0;
    gil_release();
    if (ms) { struct timespec ts = {ms / 1000, (long)(ms % 1000) * 1000000L}; nanosleep(&ts, NULL); }
    else sched_yield();
    win32_clock_sync();
    if (is_main) rn_telem.idle_main_ms += (double)(now_us() - t0) / 1000;
    gil_acquire();
    (void)c;
    return 0;
}
static uint32_t SleepEx_(Ctx *c) { Sleep_(c); return 0; }

static uint32_t CreateEventA_(Ctx *c) {
    if (ARG(3)) { rn_halt(c, "CreateEventA named %s", G(ARG(3))); return 0; }
    uint32_t h = new_handle(H_EVENT);
    get_handle(h)->manual = ARG(1) != 0;
    get_handle(h)->signaled = ARG(2) != 0;
    set_error(c, 0);
    return h;
}
static uint32_t SetEvent_(Ctx *c) {
    Handle *h = get_handle(ARG(0));
    if (!h || h->kind != H_EVENT) { set_error(c, 6); return 0; }
    h->signaled = 1;
    notify();
    return 1;
}
static uint32_t ResetEvent_(Ctx *c) {
    Handle *h = get_handle(ARG(0));
    if (!h || h->kind != H_EVENT) { set_error(c, 6); return 0; }
    h->signaled = 0;
    return 1;
}
// Named mutexes live in this process only: the first CreateMutexA of a name creates it.
static struct { char name[128]; uint32_t h; } named[16];
void threads_close_handle(uint32_t h) {
    Handle *x = get_handle(h);
    if (x && x->kind == H_THREAD && x->thread) {
        if (x->thread->refs > 0) x->thread->refs--;
        x->thread = NULL;
        return;
    }
    for (int k = 0; k < 16; k++)
        if (named[k].h == h) { named[k].h = 0; named[k].name[0] = 0; }
}
static uint32_t CreateMutexA_(Ctx *c) {
    uint32_t own = ARG(1), name = ARG(2);
    if (name)
        for (int k = 0; k < 16; k++)
            if (named[k].h && !strcmp(named[k].name, G(name))) { set_error(c, 183); return named[k].h; }
    uint32_t h = new_handle(H_MUTEX);
    if (own) { get_handle(h)->owner = tid(c); get_handle(h)->count = 1; }
    if (name)
        for (int k = 0; k < 16; k++)
            if (!named[k].h) { snprintf(named[k].name, sizeof named[k].name, "%s", G(name)); named[k].h = h; break; }
    set_error(c, 0);
    return h;
}
static uint32_t ReleaseMutex_(Ctx *c) {
    Handle *h = get_handle(ARG(0));
    if (!h || h->kind != H_MUTEX || !h->count || h->owner != tid(c)) { set_error(c, 288); return 0; }
    if (!--h->count) { h->owner = 0; notify(); }
    return 1;
}

// CRITICAL_SECTION: +4 LockCount, +8 RecursionCount, +12 OwningThread.
static int cs_waiters;
static uint32_t InitializeCriticalSection_(Ctx *c) {
    uint32_t p = ARG(0);
    memset(G(p), 0, 24);
    st(c, p + 4, 0xffffffffu, 4);
    return 0;
}
static uint32_t InitializeCriticalSectionAndSpinCount_(Ctx *c) { InitializeCriticalSection_(c); return 1; }
static uint32_t EnterCriticalSection_(Ctx *c) {
    uint32_t p = ARG(0), me = tid(c);
    while (ld(c, p + 8, 4) && ld(c, p + 12, 4) != me) {
        cs_waiters++;
        wait_change(0);
        cs_waiters--;
    }
    st(c, p + 4, ld(c, p + 4, 4) + 1, 4);
    st(c, p + 8, ld(c, p + 8, 4) + 1, 4);
    st(c, p + 12, me, 4);
    return 0;
}
static uint32_t LeaveCriticalSection_(Ctx *c) {
    uint32_t p = ARG(0), rc = ld(c, p + 8, 4) - 1;
    st(c, p + 4, ld(c, p + 4, 4) - 1, 4);
    st(c, p + 8, rc, 4);
    if (!rc) { st(c, p + 12, 0, 4); if (cs_waiters) notify(); }
    return 0;
}
static uint32_t DeleteCriticalSection_(Ctx *c) { (void)c; return 0; }

// ---- moment (host/moment.c) ------------------------------------------------------------------
// The other guest threads stand in a host call (the caller holds the GIL). Their wasm frames cannot go back, so a restore
// asks each running one to stand at the same call with the same stack as at the save.
typedef struct { Thread t; uint32_t *stack, words; } MomThread;
static MomThread mom_t[64];
static int mom_n;
static uint32_t mom_next_tid, mom_next_timer;
int threads_moment(Ctx *c, int op) {
    if (op == MOM_CHECK_SAVE) {
        for (int k = 0; k < nthreads; k++) if (threads[k]->state == T_NEW) return MOM_THREAD;
        return 0;
    }
    if (op == MOM_SAVE) {
        for (int k = 0; k < mom_n; k++) { free(mom_t[k].stack); mom_t[k].stack = NULL; }
        mom_n = nthreads; mom_next_tid = next_tid; mom_next_timer = next_timer_id;
        for (int k = 0; k < nthreads; k++) {
            MomThread *m = &mom_t[k]; Thread *t = threads[k];
            m->t = *t; m->words = 0;
            if (t->state != T_RUNNING) continue;
            uint32_t esp = t->ctx.r[ESP], top = t->stack_base + t->stack_size;
            m->words = (top - esp) / 4;
            m->stack = malloc(4 * m->words + 4);
            if (m->stack) memcpy(m->stack, G(esp), 4 * m->words); else m->words = 0;
            rn_log("moment: thread %x start %08x timer %d esp %08x ret %08x, %u stack words", t->id, t->start, t->is_timer, esp, ld(c, esp, 4), m->words);
        }
    }
    if (op == MOM_CHECK) {
        for (int k = 0; k < nthreads; k++) {
            Thread *t = threads[k];
            if (k >= mom_n) { if (t->state == T_RUNNING || t->state == T_NEW) return MOM_THREAD; continue; }
            MomThread *m = &mom_t[k];
            if (m->t.state == T_RUNNING && t->state != T_RUNNING) return MOM_THREAD_GONE;
            if (m->t.state != T_RUNNING && t->state == T_RUNNING) return MOM_THREAD;
            if (t->state != T_RUNNING) continue;
            if (t->start != m->t.start || t->id != m->t.id) return MOM_THREAD_GONE;
            static unsigned said;
            if (t->ctx.r[ESP] != m->t.ctx.r[ESP]) { if (said++ < 20) rn_log("moment: thread %x esp %08x, saved %08x", t->id, t->ctx.r[ESP], m->t.ctx.r[ESP]); return MOM_THREAD; }
            for (uint32_t w = 0; w < m->words; w++) {
                uint32_t now = ld(c, t->ctx.r[ESP] + 4 * w, 4);
                if (now != m->stack[w]) { if (said++ < 20) rn_log("moment: thread %x stack +%x: saved %08x now %08x", t->id, 4 * w, m->stack[w], now); return MOM_THREAD; }
            }
        }
    }
    if (op == MOM_RESTORE) {
        for (int k = 0; k < mom_n; k++) {
            pthread_t pt = threads[k]->pt; int state = threads[k]->state; uint8_t *mem = threads[k]->ctx.mem;
            *threads[k] = mom_t[k].t;
            threads[k]->pt = pt; threads[k]->state = state; threads[k]->ctx.mem = mem;
        }
        // Threads made since: ended or parked. A parked one keeps its host thread, so its entry stays with a new stack.
        int n = mom_n;
        for (int k = mom_n; k < nthreads; k++) {
            Thread *t = threads[k];
            if (t->state == T_DONE) continue;                        // its host thread has ended: the entry goes
            t->stack_base = virtual_reserve(c, t->stack_size); t->teb = guest_alloc(0x1000);
            teb_init(&t->ctx, t->teb, t->stack_base, t->stack_base + t->stack_size, t->id);
            t->stack_top = t->stack_base + t->stack_size - 16;
            threads[n++] = t;
        }
        nthreads = n;
        if (next_tid < mom_next_tid) next_tid = mom_next_tid;
        if (next_timer_id < mom_next_timer) next_timer_id = mom_next_timer;
    }
    return 0;
}

// The other guest threads in another process: their wasm frames do not exist there. The game has one in play, the sound tick
// (sndmfc 0x10303360: for (;;) { wait on the stop event for the tick; 0x10302d70 }), so it enters that procedure again on its own stack,
// at the depth it was called at. Any other running thread: no save (MOM_THREAD).
void threads_main(void) {
#ifdef RN_LITE
    rn_gil_off = 1;
#endif
    is_main = 1; gil_acquire();
}
#define SND_RET 0x1030338bu
#define SND_PROC 0x10303360u
int thread_index(Thread *t) { for (int k = 0; t && k < nthreads; k++) if (threads[k] == t) return k; return -1; }
Thread *thread_at(int k) { return k >= 0 && k < nthreads ? threads[k] : NULL; }
int threads_born(Ctx *c) {
    int n = nthreads;
    SNAP(n); SNAP(next_tid); SNAP(next_timer_id); SNAP(named);
    for (int k = 0; k < n; k++) {
        if (!rn_born_load && (threads[k]->state == T_NEW || (threads[k]->state == T_RUNNING && !threads[k]->is_timer && ld(c, threads[k]->ctx.r[ESP], 4) != SND_RET))) {
            rn_log("born: thread %x is in another place (start %08x, ret %08x)", threads[k]->id, threads[k]->start, ld(c, threads[k]->ctx.r[ESP], 4));
            return MOM_THREAD;
        }
        if (rn_born_load && !(threads[k] = calloc(1, sizeof(Thread)))) return MOM_MEMORY;
        Thread *t = threads[k];
        SNAP(*t);
        if (!rn_born_load) continue;
        nthreads = k + 1;
        t->ctx.mem = c->mem; t->ctx.mb = c->mb;
        if (t->state == T_PARKED) { t->state = T_DONE; t->is_timer = 0; t->refs = 0; }     // its host thread is gone: the entry serves the next one
    }
    return 0;
}
static void *run_born(void *arg) {
    Thread *t = arg;
    self = t;
    gil_acquire();
    Ctx *c = &t->ctx;
    c->r[ESP] += 4 + 8 + 4 + 4;                 // the wait's return address and arguments, esi, and the return address of the procedure
    call_guest(c, SND_PROC, 0, NULL);
    if (c->halt) rn_stop(c);
    t->state = T_DONE;
    notify();
    gil_release();
    return NULL;
}
void threads_go(Ctx *c) {
    (void)c;
    for (int k = 0; k < nthreads; k++) if (threads[k]->state == T_RUNNING) start_fn(threads[k], threads[k]->is_timer ? run_timer : run_born);
}

#define T(name, n) {"kernel32.dll", #name, n, name##_}
const Api thread_apis[] = {
    T(CreateThread, 6), T(ResumeThread, 1), T(SuspendThread, 1), T(GetExitCodeThread, 2), T(ExitThread, 1),
    T(TerminateThread, 2), T(GetCurrentThreadId, 0), T(DuplicateHandle, 7),
    T(WaitForSingleObject, 2), T(WaitForMultipleObjects, 4), T(Sleep, 1), T(SleepEx, 2),
    T(CreateEventA, 4), T(SetEvent, 1), T(ResetEvent, 1), T(CreateMutexA, 3), T(ReleaseMutex, 1),
    T(InitializeCriticalSection, 1), T(InitializeCriticalSectionAndSpinCount, 2), T(EnterCriticalSection, 1),
    T(LeaveCriticalSection, 1), T(DeleteCriticalSection, 1),
    {"winmm.dll", "timeSetEvent", 5, timeSetEvent_}, {"winmm.dll", "timeKillEvent", 1, timeKillEvent_},
};
const int thread_api_count = sizeof thread_apis / sizeof thread_apis[0];
