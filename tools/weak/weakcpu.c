// A slow PC with few cores, out of a fast Mac: every thread of one browser (all its processes) shares <cores> cores of <gips> thousand million instructions a second.
// Counted in instructions, not in time: whatever else the Mac does, and whichever of its cores a thread gets, the slow PC stays the same.
// macOS has no core affinity, `taskpolicy -b` stretches a 2 ms sleep to 50 ms, and Chrome's CPU throttle reaches the page's thread only.
//   weakcpu.dylib (DYLD_INSERT_LIBRARIES): each process of the browser hands its task port to the scheduler, before Chrome's sandbox starts.
//   weakcpu <name> <cores> <gips> <secs> : the scheduler. All threads stay suspended but those picked: fewest instructions used first, a woken thread level with the busiest waiter.
//   Commands on stdin: "on <gips>", "off", "stat" (JSON: CPU ms of each thread since the last stat, waiting-for-a-core ms, wakes, M instructions). Leaves with its parent.
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <servers/bootstrap.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <libproc.h>
#include <pthread.h>
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
typedef struct { mach_msg_header_t h; mach_msg_body_t b; mach_msg_port_descriptor_t p; int pid; mach_msg_trailer_t t; char pad[64]; } Msg;
#ifdef DYLIB
__attribute__((constructor)) static void hello(void) {
    const char *name = getenv("WEAKCPU"); mach_port_t to;
    if (!name || bootstrap_look_up(bootstrap_port, name, &to)) return;
    Msg m = {0}; m.h.msgh_bits = MACH_MSGH_BITS_COMPLEX | MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0); m.h.msgh_size = offsetof(Msg, t); m.h.msgh_remote_port = to;
    m.b.msgh_descriptor_count = 1; m.p.name = mach_task_self(); m.p.disposition = MACH_MSG_TYPE_COPY_SEND; m.p.type = MACH_MSG_PORT_DESCRIPTOR; m.pid = getpid();
    mach_msg(&m.h, MACH_SEND_MSG | MACH_SEND_TIMEOUT, m.h.msgh_size, 0, 0, 100, 0);
}
#else
typedef struct { mach_port_t port; uint64_t id, instr, instr0, ns, ns0, wait, wake_at; int pid, task, want, held, seen, hot; double tok; unsigned wakes; char name[40]; } T;
static struct { mach_port_t port; int pid; } task[64]; static int ntask;
static T th[2048]; static int nth;
static mach_timebase_info_data_t tb;
static uint64_t ns(void) { return mach_absolute_time() * tb.numer / tb.denom; }
static uint64_t counts(T *t, uint64_t *cpu) {      // PROC_PIDTHREADCOUNTS: instructions, and CPU time in 24 MHz ticks
    uint64_t c[32] = {0}; if (proc_pidinfo(t->pid, 34, t->id, c, sizeof c) < 9) return 0;
    uint64_t in = 0, tk = 0; for (int k = 0, n = c[0] & 0xffff; k < n && k < 4; k++) { in += c[1 + 5 * k]; tk += c[3 + 5 * k] + c[4 + 5 * k]; }
    *cpu = tk * tb.numer / tb.denom; return in;
}
static void scan(int hold) {
    static int gen; gen++;
    for (int k = 0; k < ntask; k++) {
        thread_act_array_t a; mach_msg_type_number_t n;
        if (task_threads(task[k].port, &a, &n)) { if (kill(task[k].pid, 0)) { task[k] = task[--ntask]; k--; } continue; }
        for (unsigned i = 0; i < n; i++) {
            int j = 0; while (j < nth && th[j].port != a[i]) j++;
            if (j < nth) { th[j].seen = gen; mach_port_deallocate(mach_task_self(), a[i]); continue; }
            if (nth == 2048) continue;
            T *t = &th[nth]; memset(t, 0, sizeof *t); t->port = a[i]; t->pid = task[k].pid; t->seen = gen;
            thread_identifier_info_data_t id; mach_msg_type_number_t c = THREAD_IDENTIFIER_INFO_COUNT; if (thread_info(a[i], THREAD_IDENTIFIER_INFO, (thread_info_t)&id, &c)) continue;
            t->id = id.thread_id; t->instr = counts(t, &t->ns); t->ns0 = t->ns; t->instr0 = t->instr; t->want = 1; t->hot = 8; nth++;
            if (hold && !thread_suspend(t->port)) t->held = 1;
        }
        vm_deallocate(mach_task_self(), (vm_address_t)a, n * sizeof *a);
    }
    for (int j = 0; j < nth; j++) if (th[j].seen != gen) { mach_port_deallocate(mach_task_self(), th[j].port); th[j] = th[--nth]; j--; }
}
static void name(T *t) { char b[256] = {0}; proc_pidinfo(t->pid, 15, t->id, b, sizeof b); snprintf(t->name, sizeof t->name, "%s", b + 48); for (char *s = t->name; *s; s++) if (*s == '"' || *s == '\\') *s = ' '; }
static int by_cpu(const void *a, const void *b) { uint64_t x = (*(T **)a)->instr, y = (*(T **)b)->instr; return x < y ? -1 : x > y; }
int main(int c, char **v) {
    if (c < 5) return 2;
    mach_timebase_info(&tb); int cores = atoi(v[2]), on = 0, parent = getppid(); double gips = atof(v[3]); uint64_t end = ns() + (uint64_t)(atof(v[4]) * 1e9);
    mach_port_t in; mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &in); mach_port_insert_right(mach_task_self(), in, in, MACH_MSG_TYPE_MAKE_SEND);
    if (bootstrap_register(bootstrap_port, v[1], in)) { puts("no name"); return 1; }
    thread_time_constraint_policy_data_t rt = {(uint32_t)(250000ull * tb.denom / tb.numer), (uint32_t)(120000ull * tb.denom / tb.numer), (uint32_t)(240000ull * tb.denom / tb.numer), 1};
    thread_policy_set(mach_thread_self(), THREAD_TIME_CONSTRAINT_POLICY, (thread_policy_t)&rt, THREAD_TIME_CONSTRAINT_POLICY_COUNT);
    fcntl(0, F_SETFL, O_NONBLOCK); setvbuf(stdout, 0, _IOLBF, 0); puts("ready");
    uint64_t t0 = ns(), last = t0, stat0 = t0, credit_t = t0; double budget = 0; T *run[16] = {0}; long ticks = 0;
    enum { TICK = 250000 };
    for (;; ticks++) {
        uint64_t t = ns(); if (t > end || (ticks % 400 == 0 && getppid() != parent)) break;
        Msg m; while (!mach_msg(&m.h, MACH_RCV_MSG | MACH_RCV_TIMEOUT, 0, sizeof m, in, 0, 0)) if (ntask < 64) { task[ntask].port = m.p.name; task[ntask++].pid = m.pid; }
        char cmd[128]; ssize_t r = ticks % 40 ? 0 : read(0, cmd, sizeof cmd - 1);
        if (r > 0) { cmd[r] = 0;
            if (!strncmp(cmd, "on", 2)) { gips = atof(cmd + 2) ?: gips; on = 1; budget = 0; scan(1); for (int j = 0; j < nth; j++) { th[j].instr = counts(&th[j], &th[j].ns); th[j].ns0 = th[j].ns; th[j].wait = th[j].wakes = 0; if (!th[j].held && !thread_suspend(th[j].port)) th[j].held = 1; th[j].want = 1; } stat0 = credit_t = ns(); }
            if (!strncmp(cmd, "off", 3)) { on = 0; for (int j = 0; j < nth; j++) if (th[j].held) { thread_resume(th[j].port); th[j].held = 0; } }
            if (!strncmp(cmd, "stat", 4)) { double el = (ns() - stat0) / 1e6; printf("{\"ms\":%.0f,\"cores\":%d,\"gips\":%g,\"tick_us\":%.0f,\"threads\":[", el, cores, gips, 1e3 * el / (ticks + 1)); int f = 0;
                for (int j = 0; j < nth; j++) { uint64_t cpu, in; T *q = &th[j]; if (!(in = counts(q, &cpu))) continue; double ms = (cpu - q->ns0) / 1e6; if (ms > .2) { name(q); printf("%s[%d,%llu,\"%s\",%.1f,%.1f,%u,%.2f]", f++ ? "," : "", q->pid, q->id, q->name, ms, q->wait / 1e6, q->wakes, (in - q->instr0) / 1e6); } q->ns0 = cpu; q->instr0 = in; q->wait = q->wakes = 0; }
                puts("]}"); stat0 = ns(); ticks = 0; }
        }
        if (on) {
            uint64_t dt = t - last;
            if (ticks % 20 == 0) scan(1);
            // Who wants a core: a held thread whose counters moved has woken; a running one that sleeps gives its core back.
            T *q[2048]; int nq = 0;
            for (int j = 0; j < nth; j++) { T *p = &th[j]; if (!p->want && !p->hot && (j + ticks) % 8) continue;
                uint64_t cpu = p->ns, in = counts(p, &cpu); if (!in) continue; int moved = in != p->instr; 
                p->tok += (double)dt * gips; if (p->tok > 1e6 * gips) p->tok = 1e6 * gips;      // no thread runs faster than one slow core
                if (p->held) { if (moved && !p->want) { p->want = 1; p->wakes++; p->hot = 4000; p->wake_at = t; } if (p->want) p->wait += dt; }
                else { budget -= (double)(in - p->instr); p->tok -= (double)(in - p->instr); thread_basic_info_data_t bi; mach_msg_type_number_t n = THREAD_BASIC_INFO_COUNT; if (!thread_info(p->port, THREAD_BASIC_INFO, (thread_info_t)&bi, &n) && bi.run_state != TH_STATE_RUNNING) p->want = 0; }
                p->instr = in; p->ns = cpu; if (p->hot) p->hot--; if (p->want && p->tok > 0) q[nq++] = p; }
            budget += (double)(t - credit_t) * cores * gips; credit_t = t; if (budget > 2e6 * cores * gips) budget = 2e6 * cores * gips;
            // Fair share by instructions used, as Linux and Windows do in effect: one that slept long starts level with the busiest waiter, a little ahead.
            qsort(q, nq, sizeof *q, by_cpu);
            int n = budget > 0 ? cores : 0; if (n > nq) n = nq;
            for (int j = 0; j < nth; j++) { T *p = &th[j]; if (p->held) continue; int keep = 0; for (int k = 0; k < n; k++) keep |= q[k] == p; if (!keep && !thread_suspend(p->port)) { p->held = 1; uint64_t cpu; uint64_t in = counts(p, &cpu); if (!p->want && in != p->instr) { p->want = 1; } budget -= (double)(in - p->instr); p->tok -= (double)(in - p->instr); p->instr = in; p->ns = cpu; } }
            for (int k = 0; k < n; k++) if (q[k]->held) { thread_resume(q[k]->port); q[k]->held = 0; }
        } else if (ticks % 40 == 0) scan(0);
        last = t; uint64_t next = t + TICK; if (ns() < next) mach_wait_until(next * tb.denom / tb.numer);
    }
    for (int j = 0; j < nth; j++) if (th[j].held) thread_resume(th[j].port);
    return 0;
}
#endif
