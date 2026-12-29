// Address -> code: lifted guest functions and host API functions.
#include <stdarg.h>
#include <strings.h>
#include <time.h>
#include "host.h"
#include "moment.h"

extern const uint32_t rn_fn_count;
extern const uint32_t rn_fn_addr[];
extern void (*const rn_fn_ptr[])(Ctx *);

typedef struct { char dll[32], name[64]; int nargs; HostFn fn; uint32_t calls; } HostEntry;
static HostEntry hosts[1024];
const Api *find_api(const char *dll, const char *name);
static int nhosts;

uint32_t host_addr_of(const char *dll, const char *name) {
    for (int k = 0; k < nhosts; k++)
        if (!strcasecmp(hosts[k].dll, dll) && !strcmp(hosts[k].name, name)) return HOST_BASE + 16u * k;
    if (nhosts == 1024) { fprintf(stderr, "host table full\n"); exit(1); }
    HostEntry *h = &hosts[nhosts];
    snprintf(h->dll, sizeof h->dll, "%s", dll);
    snprintf(h->name, sizeof h->name, "%s", name);
    const Api *a = find_api(dll, name);
    if (a) { h->fn = a->fn; h->nargs = a->nargs; }
    return HOST_BASE + 16u * nhosts++;
}

// host/moment.c: fake addresses are handed out in the order the names came; another process must hand out the same ones.
int dispatch_born(Ctx *c) {
    (void)c;
    int n = nhosts;
    SNAP(n);
    for (int k = 0; k < n; k++) {
        char d[32], m[64];
        if (!rn_born_load) { memcpy(d, hosts[k].dll, 32); memcpy(m, hosts[k].name, 64); }
        SNAP(d); SNAP(m);
        if (rn_born_load && host_addr_of(d, m) != HOST_BASE + 16u * (uint32_t)k) { rn_log("born: host call %d is %s!%s here", k, d, m); return 1; }
    }
    return 0;
}
const Api *find_api(const char *dll, const char *name) {
    static const Api *tables[] = {win32_apis, user32_apis, thread_apis, gdi32_apis, d3d8_apis, dinput8_apis, dsound_apis};
    const int *counts[] = {&win32_api_count, &user32_api_count, &thread_api_count, &gdi32_api_count, &d3d8_api_count, &dinput8_api_count, &dsound_api_count};
    for (int t = 0; t < (int)(sizeof tables / sizeof tables[0]); t++)
        for (int k = 0; k < *counts[t]; k++)
            if (!strcasecmp(tables[t][k].dll, dll) && !strcmp(tables[t][k].name, name)) return &tables[t][k];
    return NULL;
}

// Host -> guest call. A C++ catch continuation runs on top of the host stack, inside the handler that caught
// (msvcrt _JumpToContinuation 0x1080ac4f jumps to it). Its function's `ret` then falls through every host and lifted
// frame down to the call site it returns to: lifted call sites return on a foreign address once c->uw is set, and a
// host frame sets c->skipped and leaves registers and c->ret as they are. It answers for this call only: a handler can
// return normally after a skip deeper down (rethrow: msvcrt CallCatchBlock's __except at ret 0x1080a784 goes on searching).
static uint32_t guest_call(Ctx *c, uint32_t fn, int n, const uint32_t *args, int callee_pops) {
    if (c->skipped) return 0;       // this API call was abandoned by a catch: its loop must not run the next callback
    uint32_t saved[8];
    memcpy(saved, c->r, sizeof saved);
    for (int k = n - 1; k >= 0; k--) { c->r[ESP] -= 4; st(c, c->r[ESP], args[k], 4); }
    static uint32_t back;
    if (!back) back = host_addr_of("rn", "callback_return");
    c->r[ESP] -= 4;
    st(c, c->r[ESP], back, 4);
    rn_call(c, fn);
    uint32_t v = c->r[EAX];
    if (c->halt) return v;
    c->skipped = c->uw && (c->ret != back || c->r[ESP] != saved[ESP] - (callee_pops ? 0 : 4u * n));
    if (c->skipped) return v;
    if (c->ret != back) { c->halt_at = fn; rn_halt(c, "callback %08x returned to %08x", fn, c->ret); return v; }
    if (callee_pops && c->r[ESP] != saved[ESP]) { c->halt_at = fn; rn_halt(c, "callback %08x is not stdcall/%d", fn, n); return v; }
    memcpy(c->r, saved, sizeof saved);
    return v;
}
// Window procedures, callbacks: stdcall, the callee pops the arguments.
uint32_t call_guest(Ctx *c, uint32_t fn, int n, const uint32_t *args) { return guest_call(c, fn, n, args, 1); }
// SEH handlers: cdecl.
uint32_t call_guest_cdecl(Ctx *c, uint32_t fn, int n, const uint32_t *args) { return guest_call(c, fn, n, args, 0); }

// Last host calls, for the stop report.
#define RING 64
static int ring[RING];
static uint32_t ring_ret[RING];
static unsigned ring_n;

// RN_API=Draw,Present: the trace shows only API names that contain one of these words.
static int traced(const char *name) {
    static const char *f;
    if (!f) f = getenv("RN_API") ? getenv("RN_API") : "";
    if (!*f) return 1;
    for (const char *p = f; *p;) {
        size_t n = strcspn(p, ",");
        for (const char *q = name; *q; q++) if (!strncmp(q, p, n)) return 1;
        p += n + (p[n] == ',');
    }
    return 0;
}
// What each guest thread is doing (telemetry): inside an API, or running guest code after it. No clock here: this runs
// at every API call (thousands per frame in a race).
static inline int guest_ok(Ctx *c, uint64_t p, uint64_t n) { return p >= LOW && p + n <= c->memsz; }
typedef struct { uint32_t tid, api, ra, in; uint64_t seq; } BusySlot;
static BusySlot busy[64];
static int nbusy;
static uint64_t busy_seq;
static __thread BusySlot *tls_busy;
static int trace_cached = -1;
void dispatch_threads_report(void) {
    for (int k = 0; k < nbusy && k < 64; k++) {
        if (!busy[k].tid) continue;
        int newer = 0;      // a thread id that came back (short-lived threads): only its newest slot
        for (int j = 0; j < nbusy && j < 64; j++) newer |= j != k && busy[j].tid == busy[k].tid && busy[j].seq > busy[k].seq;
        if (!newer) rn_log("  thread %x: %s %s!%s (ret %08x)", busy[k].tid, busy[k].in ? "in" : "guest code after",
               hosts[busy[k].api].dll, hosts[busy[k].api].name, busy[k].ra);
    }
}
static __attribute__((noinline, cold)) BusySlot *resolve_busy_slot(Ctx *c) {
    uint32_t tid = guest_ok(c, (uint64_t)c->fs + 0x24, 4) ? ld(c, c->fs + 0x24, 4) : 0;
    int s = -1;
    for (int i = 0; i < nbusy && i < 64; i++) if (busy[i].tid == tid || !busy[i].tid) { s = i; break; }
    if (s < 0 && nbusy < 64) s = nbusy++;
    if (s < 0) {
        int oldest = 0;
        for (int i = 1; i < 64; i++)
            if (!busy[i].in && (busy[oldest].in || busy[i].seq < busy[oldest].seq)) oldest = i;
        if (!busy[oldest].in) s = oldest;
    }
    if (s >= 0 && s < 64) { busy[s].tid = tid; return &busy[s]; }
    return NULL;
}
static void call_host(Ctx *c, uint32_t target) {
    uint32_t k = (target - HOST_BASE) >> 4;
    if (__builtin_expect(k >= (uint32_t)nhosts || (target & 15), 0)) { rn_halt(c, "jump into host space %08x", target); return; }
    HostEntry *h = &hosts[k];
    if (__builtin_expect(!guest_ok(c, c->r[ESP], 4), 0)) { rn_halt(c, "bad esp %08x at host call %s!%s", c->r[ESP], h->dll, h->name); return; }
    uint32_t ra = ld(c, c->r[ESP], 4);
    unsigned ri = ring_n++ & (RING - 1);
    ring[ri] = (int)k; ring_ret[ri] = ra;
    h->calls++;
    if (__builtin_expect(!h->fn, 0)) { c->halt_at = ra; rn_halt(c, "missing API %s!%s", h->dll, h->name); return; }
    if (__builtin_expect(trace_cached != 0, 0)) {
        if (trace_cached < 0) trace_cached = rn_trace();
        if (trace_cached && traced(h->name)) rn_log("api %s (ret %08x)", h->name, ra);
    }
    gil_slice();
    BusySlot *bs = tls_busy;
    if (__builtin_expect(!bs, 0)) tls_busy = bs = resolve_busy_slot(c);
    if (__builtin_expect(bs != NULL, 1)) { bs->api = k; bs->ra = ra; bs->in = 1; bs->seq = ++busy_seq; }
    c->skipped = 0;
    uint32_t v = h->fn(c);
    if (__builtin_expect(bs != NULL, 1)) bs->in = 0;
    if (__builtin_expect(c->halt, 0)) { if (!c->halt_at) c->halt_at = ra; return; }
    if (__builtin_expect(c->skipped, 0)) return;                 // a catch continuation returned through this call
    c->ret = ra;
    c->r[ESP] += 4 + (h->nargs > 0 ? 4u * h->nargs : 0);
    c->r[EAX] = v;
}

// RN_DUMPCALL=<hex addr>:<ptr arg>:<len arg>: on each call through rn_call (calls between images, indirect calls)
// to that address, write the guest bytes [arg ptr, arg ptr + arg len) to /tmp/rn_dump_<n>.bin (stack args from 0).
static int dump_on = -1;    // tested in rn_call before the call: this path runs on every indirect call
static void dump_call(Ctx *c, uint32_t target) {
    static int n;
    static uint32_t at, pa, la;
    if (dump_on < 0) { const char *e = getenv("RN_DUMPCALL"); dump_on = e && sscanf(e, "%x:%u:%u", &at, &pa, &la) == 3; }
    if (!dump_on || target != at) return;
    if (!guest_ok(c, (uint64_t)c->r[ESP] + 4 + 4ull * pa, 4) || !guest_ok(c, (uint64_t)c->r[ESP] + 4 + 4ull * la, 4)) return;
    uint32_t p = ld(c, c->r[ESP] + 4 + 4 * pa, 4), len = ld(c, c->r[ESP] + 4 + 4 * la, 4);
    if (!guest_ok(c, p, len) || (uint64_t)p + len > c->memsz || len >= (64u << 20)) return;
    char path[64];
    int id = n++;
    snprintf(path, sizeof path, "/tmp/rn_dump_%d.bin", id);
    FILE *f = fopen(path, "wb");
    if (!f) return;
    fwrite(G(p), 1, len, f);
    fclose(f);
    rn_log("dumpcall %08x #%d: %u bytes at %08x -> %s", target, id, len, p, path);
}
// A host API call outside the lifted code (host/difftrace.c: the reference CPU reached a host address).
void rn_host_call(Ctx *c, uint32_t target) { call_host(c, target); }
// RN_PROBE_LOG=1: each probed entry logs its first 10 stack args and 14 words at the first two (debug; first 20000).
static void probe_log(Ctx *c, uint32_t entry) {
    static int on = -1, n;
    if (on < 0) on = getenv("RN_PROBE_LOG") != NULL;
    if (!on || n++ >= 20000) return;
    char line[640];
    int k = snprintf(line, sizeof line, "probe %08x t %llu ecx %08x args", entry, (unsigned long long)now_us(), c->r[ECX]);
    for (int a = 1; a <= 10; a++) k += snprintf(line + k, sizeof line - k, " %x", ld(c, c->r[ESP] + 4 * a, 4));
    for (int a = 1; a <= 2; a++) {
        uint32_t p = ld(c, c->r[ESP] + 4 * a, 4);
        k += snprintf(line + k, sizeof line - k, " |");
        for (int i = 0; i < 14 && p > 0x10000 && p + 64 < c->memsz; i++) k += snprintf(line + k, sizeof line - k, " %x", ld(c, p + 4 * i, 4));
    }
    rn_log("%s", line);
}
#ifdef RN_DIFFTRACE
void rn_difftrace(Ctx *c, uint32_t entry);
void rn_probe(Ctx *c, uint32_t entry) { dump_call(c, entry); probe_log(c, entry); rn_difftrace(c, entry); }
#else
void rn_probe(Ctx *c, uint32_t entry) { dump_call(c, entry); probe_log(c, entry); }
void rn_trace_step(Ctx *c, uint32_t addr) { (void)c; (void)addr; }     // images lifted with RN_LIFT_TRACE
#endif
void coop_vcall(Ctx *c, uint32_t target);

// Prebuilt open-addressing dispatch table (load <= 0.5, Fibonacci hash) + 16K L2-resident cache (192 KB vs 768 KB),
// populated from rn_fn_addr/rn_fn_ptr and (on wasm) x2w_rs x2w_tabs segments (Mafia II dispatch.c).
#define RN_CACHE_BITS 14
static RnCallSlot rn_call_cache[1 << RN_CACHE_BITS];
static RnCallSlot *fn_tab;
static uint32_t fn_tab_shift, fn_tab_mask;
#ifdef __wasm__
extern const uint32_t __start_x2w_tabs[] __attribute__((weak)), __stop_x2w_tabs[] __attribute__((weak));
static void x2w_tabs_load(RnCallSlot *t, uint32_t shift, uint32_t mask) {
    // Pass 1: initialize every ht to HT_EMPTY (0xffffffff) so unified x2w_ht across all 10 images starts clean.
    for (const uint32_t *p = __start_x2w_tabs; p < __stop_x2w_tabs;) {
        uint32_t *ht = (uint32_t *)p[0], bits = p[1], ngroups = p[2];
        memset(ht, 0xff, 8u << bits);
        for (p += 3; ngroups--;) {
            uint32_t n = p[1];
            p += 2 + 2u * n;
        }
    }
    // Pass 2: insert every image's entries into ht and fn_tab.
    for (const uint32_t *p = __start_x2w_tabs; p < __stop_x2w_tabs;) {
        uint32_t *ht = (uint32_t *)p[0], bits = p[1], ngroups = p[2];
        uint32_t hmask = (1u << bits) - 1u;
        for (p += 3; ngroups--;) {
            void (*enter)(Ctx *) = (void (*)(Ctx *))p[0];
            uint32_t n = p[1];
            for (p += 2; n--; p += 2) {
                uint32_t h = (p[0] * 2654435761u) >> (32 - bits);
                while (ht[2 * h] != 0xffffffffu && ht[2 * h] != p[0]) h = (h + 1) & hmask;
                ht[2 * h] = p[0]; ht[2 * h + 1] = p[1];
                if (!enter) continue;
                uint32_t i = (p[0] * 2654435761u) >> shift;
                while (t[i].addr && t[i].addr != p[0]) i = (i + 1) & mask;
                if (!t[i].addr) { fprintf(stderr, "dispatch table: x2w entry %08x not in rn_fn_addr\n", p[0]); exit(1); }
                t[i].fn = enter; t[i].arg = p[1];
            }
        }
    }
}
#endif
static void fn_tab_build(void) {
    uint32_t bits = 1;
    while ((1u << bits) < 2u * rn_fn_count) bits++;
    RnCallSlot *t = calloc(1u << bits, sizeof *t);
    if (!t) { fprintf(stderr, "dispatch table: out of memory\n"); exit(1); }
    fn_tab_shift = 32 - bits; fn_tab_mask = (1u << bits) - 1;
    for (uint32_t k = 0; k < rn_fn_count; k++) {
        uint32_t i = (rn_fn_addr[k] * 2654435761u) >> fn_tab_shift;
        while (t[i].addr) i = (i + 1) & fn_tab_mask;
        t[i].addr = rn_fn_addr[k]; t[i].fn = rn_fn_ptr[k];
    }
#ifdef __wasm__
    x2w_tabs_load(t, fn_tab_shift, fn_tab_mask);
#endif
    for (uint32_t i = 0; i <= fn_tab_mask; i++)
        if (t[i].addr && !t[i].fn) { fprintf(stderr, "dispatch table: no code for %08x\n", t[i].addr); exit(1); }
    fn_tab = t;
}
#ifdef __wasm__
__attribute__((constructor)) static void x2w_tab_init(void) { fn_tab_build(); }
#endif

void rn_call(Ctx *c, uint32_t target) {
    if (__builtin_expect(target >= HOST_BASE, 0)) { call_host(c, target); return; }
    if (__builtin_expect(target >= 0x13800 && target < 0x138c8, 0)) { coop_vcall(c, target); return; }
    if (__builtin_expect(dump_on != 0, 0)) dump_call(c, target);
    uint32_t slot_i = (target * 2654435761u) >> (32 - RN_CACHE_BITS);
    if (__builtin_expect(rn_call_cache[slot_i].addr == target && target, 1)) {
        rn_enter(c, &rn_call_cache[slot_i]);
        return;
    }
    if (__builtin_expect(!fn_tab, 0)) fn_tab_build();
    uint32_t i = (target * 2654435761u) >> fn_tab_shift;
    while (fn_tab[i].addr && fn_tab[i].addr != target) i = (i + 1) & fn_tab_mask;
    if (__builtin_expect(target && fn_tab[i].addr == target, 1)) {
        rn_call_cache[slot_i] = fn_tab[i];
        rn_enter(c, &fn_tab[i]);
        return;
    }
    c->halt_at = target;
    // Evidence for the stop: what is at the target and who called it (the return address on the stack).
    char hex[2 * 32 + 1] = "";
    for (uint32_t k = 0; k < 32 && (uint64_t)target + k < c->memsz; k++) snprintf(hex + 2 * k, 3, "%02x", c->mem[target + k]);
    uint32_t ra = guest_ok(c, c->r[ESP], 4) ? ld(c, c->r[ESP], 4) : 0;
    rn_halt(c, "no lifted function at %08x (bytes %s, return address %08x)", target, hex, ra);
}

// Called by x2w_rs direct code when a call's popped return address != expected next IP (halt, SEH unwind, or mismatch).
__attribute__((cold, noinline)) void rn_ret_slow(Ctx *c, uint32_t at) {
    if (c->halt || c->uw) return;
    c->halt_at = at; c->why = "return address changed"; c->halt = 1; c->ret = 0;
}

// Slim calls (tools/recomp/x2w_rs/src/slim.rs): save full register state at the Full->Slim unwind boundary.
__attribute__((cold, noinline)) void rn_slim_save(Ctx *c, uint32_t ret, uint32_t eax, uint32_t ecx, uint32_t edx, uint32_t ebx,
                                                  uint32_t esp, uint32_t ebp, uint32_t esi, uint32_t edi) {
    if (!esp) {   // X2W_SLIM_CHECK build: function `ret` did not restore ebx, ebp, esi, edi
        static int n;
        if (n++ < 40) fprintf(stderr, "slim: %08x returns ebx %08x ebp %08x esi %08x edi %08x\n", ret, ebx, ebp, esi, edi);
        return;
    }
    uint32_t r[8] = {eax, ecx, edx, ebx, esp, ebp, esi, edi};
    memcpy(c->r, r, sizeof r);
    c->ret = ret;
}

void dispatch_report(void) {
    unsigned n = ring_n < RING ? ring_n : RING;
    rn_log("last %u API calls (oldest first):", n);
    for (unsigned k = ring_n - n; k < ring_n; k++)
        rn_log("  %s!%s  <- %08x", hosts[ring[k & (RING - 1)]].dll, hosts[ring[k & (RING - 1)]].name, ring_ret[k & (RING - 1)]);
    int used = 0;
    for (int k = 0; k < nhosts; k++) used += hosts[k].calls != 0;
    rn_log("distinct APIs called: %d of %d imported", used, nhosts);
}

uint64_t rn_rdtsc(Ctx *c) {
    (void)c;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ((uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec - rn_guest_skew * 1000) * 16 / 5;   // 3.2 GHz (host/cpu.c)
}

static char halt_msg[256];
extern const char *files_last_open(void);
extern void rn_heap_usage(uint32_t *used, uint32_t *peak);

void rn_stop_context(Ctx *c) {
    uint32_t used, peak;
    char path[224];
    char *out = path;
    for (const unsigned char *p = (const unsigned char *)files_last_open(); *p && out + 6 < path + sizeof path; p++) {
        if (*p == '\\' || *p == '"') { *out++ = '\\'; *out++ = (char)*p; }
        else if (*p < 32 || *p > 126) out += sprintf(out, "\\u%04x", (unsigned)*p);
        else *out++ = (char)*p;
    }
    *out = 0;
    rn_heap_usage(&used, &peak);
    rn_log("STOP %s (at %08x tid %x) context {\"guest_mb\":%u,\"heap_used_mb\":%.2f,\"heap_peak_mb\":%.2f,\"last_file\":\"%s\"}",
           c->why ? c->why : "(no reason)", c->halt_at, ld(c, c->fs + 0x24, 4),
           c->memsz >> 20, used / 1048576.0, peak / 1048576.0, path);
}

void rn_halt(Ctx *c, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(halt_msg, sizeof halt_msg, fmt, ap);
    va_end(ap);
    c->halt = 1;
    c->ret = 0;
    c->why = halt_msg;
}

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
// stdout is the page's: a worker that prints there stands still until the page's thread is free (104 ms while the page starts,
// 2026-12-25). The line is handed over instead, in order, and the game goes on.
void rn_log(const char *fmt, ...) {
    va_list ap;
    char *line = NULL;
    va_start(ap, fmt);
    int n = vasprintf(&line, fmt, ap);
    va_end(ap);
    if (n < 0 || !line) return;
    MAIN_THREAD_ASYNC_EM_ASM({ out(UTF8ToString($0)); _free($0); }, line);
}
#else
void rn_log(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vfprintf(stdout, fmt, ap);
    va_end(ap);
    fputc('\n', stdout);
    fflush(stdout);
}
#endif

int rn_trace(void) {
    static int t = -1;
    if (t < 0) t = getenv("RN_TRACE") != NULL;
    return t;
}

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
static uint8_t *g_fn_hits;
EMSCRIPTEN_KEEPALIVE uint8_t *rn_fn_hits_ptr(void) {
    if (!g_fn_hits) g_fn_hits = calloc(163840, 1);
    return g_fn_hits;
}
#endif
