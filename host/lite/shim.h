// Lite web build (RN_LITE: no SharedArrayBuffer, one worker, JSPI). Force-included in every host/*.c of that build
// (tools/recomp/x2w_build.py) so host code keeps its pthread shape: each pthread becomes a coroutine of host/coro.c,
// and every blocking call (cond wait, futex wait, sleep, yield) hands the turn to the next runnable coroutine.
// Thread-locals go to one data section that host/coro.c swaps per coroutine. Not used by the pthread build.
#ifndef RN_LITE_SHIM_H
#define RN_LITE_SHIM_H
#define __thread __attribute__((section("rn_tls")))
#define _Thread_local __attribute__((section("rn_tls")))
#define pthread_create rn_co_pthread_create
#define pthread_cond_wait rn_co_cond_wait
#define pthread_cond_timedwait rn_co_cond_timedwait
#define pthread_cond_signal rn_co_cond_signal
#define pthread_cond_broadcast rn_co_cond_broadcast
#define nanosleep rn_co_nanosleep
#define usleep rn_co_usleep
#define sched_yield rn_co_yield
#define emscripten_futex_wait rn_co_futex_wait
#define emscripten_futex_wake rn_co_futex_wake
void rn_co_slice(void);     // a guest API call: give the turn away after a Windows quantum (host/threads.c gil_slice)
#endif
