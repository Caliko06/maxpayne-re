// host/moment.c: the running game copied and put back. Each host file keeps the copy of its own tables.
#pragma once
#include "host.h"
enum { MOM_SAVE = 1, MOM_RESTORE, MOM_DROP, MOM_BEFORE, MOM_CHECK, MOM_CHECK_SAVE, MOM_LOCK, MOM_UNLOCK };          // op of <file>_moment
// Results. Below MOM_NEVER: not at this frame, tried again at the next one.
enum { MOM_SITE = 1, MOM_THREAD, MOM_NEVER = 16, MOM_NONE, MOM_GROW, MOM_MEMORY, MOM_BADOP, MOM_THREAD_GONE };
typedef struct { uint32_t seq, done, op, result, us, bytes, tries, why, stack_diff, dirty, mem, spans, nspan, meta, nmeta, phase, hold, us_out, hurry; } MomentBox;   // the page writes op, then seq
void moment_top(Ctx *c);
void moment_drop(Ctx *c);
int win32_moment(Ctx *c, int op);
int d3d8_moment(Ctx *c, int op);
int dsound_moment(Ctx *c, int op);
int threads_moment(Ctx *c, int op);
void dinput8_moment(int op);
void input_moment(int op);
void win32_extent(uint32_t *brk, uint32_t *vtop);
uint32_t win32_heap_base(void);
void menulang_born_apply(Ctx *c);
uint64_t guest_us(void);                         // now_us as the guest sees it: a restored moment goes on at its own time
extern uint64_t rn_guest_skew;
// A world for another process (host/moment.c): each host file reads or writes its own tables with these, in the same order both ways.
extern int rn_born_load;                         // 1: snap() reads, 0: it writes
void snap(void *p, size_t n);
void *snap_blob(void *p, size_t n);              // a malloc block of n bytes (NULL stays NULL); returns the pointer to keep
#define SNAP(v) snap(&(v), sizeof(v))
int dispatch_born(Ctx *c), win32_born(Ctx *c), files_born(Ctx *c), threads_born(Ctx *c), user32_born(Ctx *c), gdi32_born(Ctx *c);
int dinput8_born(Ctx *c), input_born(Ctx *c), dsound_born(Ctx *c), d3d8_born(Ctx *c), images_born(Ctx *c), cheats_born(Ctx *c), widescreen_born(Ctx *c);   // 0 = fine
void threads_main(void), win32_clock_start(void);
struct Thread; int thread_index(struct Thread *t); struct Thread *thread_at(int k);
void threads_go(Ctx *c);                         // starts the host threads of the guest threads just read
void dsound_go(void);
int files_ahead(void);
int born_boot(Ctx *c);                           // main(): 1 when the guest is a stored world, ready for born_run
void born_run(Ctx *c);
int gpu_empty(void);
int gpu_idle(void);                              // every packet published is done
