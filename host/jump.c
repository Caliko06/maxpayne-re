#define _GNU_SOURCE   // strcasestr (emscripten libc)
// RN_JUMP (test only, WORKLIST #4; the RE-NFSU RN_JUMP pattern): run game script messages the way the developer
// console runs a typed line, so a run starts at an exact point without walking there.
//   RN_JUMP="maxpayne_gamemode->gm_init(part1_level1);|player->c_setinvulnerable(true);|player->c_teleport(::p5::w4);"
// Lines are split on '|' (',' splits the web ?env= pairs). The syntax is the level scripts' own (Part1_Level1.ldb holds
// "player->c_teleport(::p5::w4);", "player->c_setinvulnerable(true);", "::hallway1::timer::trigger1.TRIGGER->T_Activate();").
// Gates: a gm_init or s_modeswitch line waits for a steady menu or game (60 frames); every other line waits until the
// level asked for is up with player control (30 frames). From the menu, gm_init only queues the level: the switch to
// the game is "x_modeswitch->s_modeswitch(game);" (the level scripts' own form: "x_modeswitch->s_modeswitch(graphicnovel)"). The console path (rea/map/gameplay.md "text command pipeline"):
//   0x611ac0 X_ConsoleMode slot 14, Enter -> 0x611cb0 -> X_Message::parse 0x51e9e0 (ecx = text, edx = console + 0x8a)
//   -> X_MessageQueue::send 0x51b6a0 (ecx = message, edx = console + 0x9c, push 0, push 0; ret 8) -> free 0x51fdf0 (0x611e1f).
// Console = [ModeSwitch + 0x70] (MaxPayne_ConsoleMode, ctor 0x429590, vtable 0x7cc404 slot 14 = 0x611ac0).
// Here parse goes through its SEH wrapper 0x51e8c0 (same ecx/edx plus one stack argument, the name its catch path
// reports; ret 4 at 0x51e900) instead of the console's own frame.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "host.h"

void gamestate_view(uint32_t *mode, uint32_t *fade, int *level_up, int *control, const char **level, uint32_t *frame);

static uint32_t rd(Ctx *c, uint32_t a) { return ld(c, a, 4); }

// '@' lines (census/systems_table.tsv scenario): frame-gated input, the same on web and native, in the same list:
// Times count in 1/60 s of real time, not in frames: native without drawing runs at 500 fps, Chrome at 60.
//   @w:<ticks>  wait              @k:<KEY>:<ticks>  press, hold, release      @d:<KEY> @u:<KEY>  key down / up
//   @f:<shots>:<ticks>  clicks    @b:<0|1>  left button                       @m:<text>  a mark in the log
//   !<line>  sent or counted under a cutscene too (control off)
//   @skipcomic  Esc through the opening comic, then wait for the level's control gate; '!@skipcomic' ends at its first steady frame
//   @aim:<metres above the foe's body point>  keep aiming at the nearest live foe in the room     @aimoff
int input_script(const char *name, int d);
void rn_cheats_enable(uint32_t mask); /* host/cheats.c */
int gamestate_aim(float up, int *dx, int *dy);
#define TICK_US 16667
enum JumpState { J_IDLE, J_WAIT_READY, J_SKIP_COMIC, J_STEADY, J_SCRIPT_WAIT, J_SCRIPT_BURST };
typedef struct JumpFsm {
    enum JumpState state;
    char *list, *next, want[64], key[32];
    uint32_t last_frame, tick_frame, since, steady, cur, old_player;   // old_player: RN_JUMPLOG only
    int comic_esc, need_drop, skip_modeswitch;
    int fast_load;      // a load line ran in this batch: its s_modeswitch(game) needs 5 steady frames, not 30/60
    uint64_t last_tick;
    int64_t wait;
    int aim, shots, gap, pressed;
    float up;
} JumpFsm;
static JumpFsm jump;
static void jump_state(enum JumpState state) { jump.state = state; }
static uint32_t send_line(Ctx *c, const char *line);
static void inv_line(Ctx *c, const char *spec);
static void script_line(Ctx *c, const char *l) {
    char a[32] = ""; int n = 0; float f = 0;
    if (sscanf(l, "@w:%d", &n) == 1) jump.wait = (int64_t)n * TICK_US;
    else if (sscanf(l, "@k:%31[A-Z0-9_]:%d", a, &n) == 2) { if (input_script(a, 1)) { snprintf(jump.key, sizeof jump.key, "%s", a); jump.wait = (int64_t)n * TICK_US; } }
    else if (sscanf(l, "@d:%31[A-Z0-9_]", a) == 1) input_script(a, 1);
    else if (sscanf(l, "@u:%31[A-Z0-9_]", a) == 1) input_script(a, 0);
    else if (sscanf(l, "@f:%d:%d", &jump.shots, &jump.gap) == 2) jump.pressed = 0;
    else if (sscanf(l, "@b:%d", &n) == 1) input_script(NULL, n);
    else if (sscanf(l, "@aim:%f", &f) == 1) { jump.aim = 1; jump.up = f; }
    else if (!strcmp(l, "@aimoff")) jump.aim = 0;
    else if (!strncmp(l, "@m:", 3)) rn_log("MARK %s", l + 3);
    else if (!strncmp(l, "@inv:", 5)) inv_line(c, l + 5);
    else if (sscanf(l, "@cheats:%d", &n) == 1) rn_cheats_enable((uint32_t)n);
    else rn_log("RN_JUMP: bad line '%s'", l);
}

static uint32_t send_line(Ctx *c, const char *line) {
    uint32_t ms = rd(c, 0x8a6338 + 0xc8), con = ms ? rd(c, ms + 0x70) : 0;   // theApp 0x8a6338 + 0xc8: ModeSwitch
    if (!con) { rn_log("RN_JUMP: no console object yet"); return 0; }
    size_t n = strlen(line);
    if (n > 0xe00) n = 0xe00;
    memcpy(G(JUMP_ADDR), line, n); c->mem[JUMP_ADDR + n] = 0;
    uint32_t ecx = c->r[ECX], edx = c->r[EDX];
    c->r[ECX] = JUMP_ADDR; c->r[EDX] = con + 0x8a;
    memcpy(G(JUMP_ADDR + 0xf00), "RN_JUMP", 8);
    const uint32_t who = JUMP_ADDR + 0xf00;                        // [ebp+8]: the name its catch path reports (ret 4)
    uint32_t msg = call_guest(c, 0x51e8c0u, 1, &who);
    if (msg && !c->halt && !c->skipped) {
        const uint32_t a[2] = {0, 0};
        c->r[ECX] = msg; c->r[EDX] = con + 0x9c;
        call_guest(c, 0x51b6a0u, 2, a);
        c->r[ECX] = msg;
        call_guest(c, 0x51fdf0u, 0, NULL);
    }
    c->r[ECX] = ecx; c->r[EDX] = edx;
    return msg;
}

// '@inv:<weapons>:<weapon=n,...>:<infinite weapons>' (commas; '~' on the web): the loadout of a chapter entered directly
// (tools/loadout_table.py, web/loadout.js; rea/map/loadout.md). The game's own messages, sent back to back in one frame:
// C_PickupWeapon 0x699120 (owned flag), C_PickupAmmo 0x699570 (n * AmmoFound, clamped to Pocketsize), C_SetInfiniteAmmo 0x699790.
static void inv_line(Ctx *c, const char *spec) {
    char buf[1024], msg[96]; snprintf(buf, sizeof buf, "%s", spec);
    char *part[3] = {buf, "", ""};
    for (int k = 0, i = 1; buf[k] && i < 3; k++) if (buf[k] == ':') { buf[k] = 0; part[i++] = buf + k + 1; }
    int sent = 0, bad = 0;
    // A fresh character is not empty (leadpipe, a Beretta with 2 rounds: INV f210 in rea/map/loadout.md): strip it first, so the
    // table is the whole inventory. C_RemoveAllWeapons 0x6992f0 keeps the named weapon owned, in hand and infinite: beretta (every
    // chapter of the table owns it, tools/loadout_table.py asserts it), and `empty` would leave the hands empty (w 0 in INV).
    if (send_line(c, "player->c_removeallweapons(beretta);")) sent++; else bad++;
    if (send_line(c, "player->c_setinfiniteammo(beretta, false);")) sent++; else bad++;
    for (int k = 0; k < 3; k++) {
        char *sv = NULL;
        for (char *w = strtok_r(part[k], ",", &sv); w; w = strtok_r(NULL, ",", &sv)) {
            int n = 0;
            if (k == 0) snprintf(msg, sizeof msg, "player->c_pickupweapon(%s);", w);
            else if (k == 1 && strchr(w, '=')) { *strchr(w, '=') = 0; n = atoi(w + strlen(w) + 1); snprintf(msg, sizeof msg, "player->c_pickupammo(%s, %d);", w, n); }
            else if (k == 2) snprintf(msg, sizeof msg, "player->c_setinfiniteammo(%s, true);", w);
            else continue;
            if (send_line(c, msg)) sent++; else bad++;
        }
    }
    rn_log("RN_JUMP: inventory '%s': %d messages sent, %d failed", spec, sent, bad);
}

// host/cheats.c: one console line into the running game, as above.
uint32_t jump_send_line(Ctx *c, const char *line) { return send_line(c, line); }

// Runtime mailbox (WORKLIST #3, tools/ghost/ghost.mjs plan route): the driver writes '|'-separated lines to line[],
// then bumps seq; jump_poll runs them with the same gates (1 steady frame instead of 30/60: the driver gates first) and
// sets done = seq. sent/failed count the lines of all batches. A batch the driver gave up on is cancelled: a line meant for
// one level, parsed in the next, names an object that is not there, and the parse wrapper's catch closes the game.
typedef struct { uint32_t seq, done, sent, failed, cancel; char line[4096]; } JumpBox;   // cancel = seq: drop that batch
static JumpBox box;
uint32_t rn_jump_box(void) { return (uint32_t)(uintptr_t)&box; }

// Jump to Chapter, Solo (host/cheats.c): the game's own New Game item, menu.txt:112-118 (x_data d349), with gm_init(<chapter>) and
// without gm_setgamelevel, so the chapter keeps the difficulty in play. X_MenuItem::select 0x637100 sends an item's [Message] lines
// through X_MessageQueue::send 0x51b6a0 right after onItemSelect 0x42a500 (our hook); send_line ends in that same send. The resets
// go out now, in the item's own frame. gm_init, the mode switch and the loadout go through the mailbox: its gates hold '@inv' until
// the new level is up, so a line meant for the new level never lands on the old one. A batch still running is dropped first.
void jump_chapter(Ctx *c, const char *level, const char *inv) {
    static const char *const reset[] = {
        "maxpayne_graphicnovelmode->mpgnm_removeallnotes();",
        "maxpayne_gamemode->gm_ResetShootDodgeBulletTimeCounters();",
        "maxpayne_gamemode->gm_resetlevelitems();",
        "maxpayne_gamemode->gm_resetperformancemeasurements();",
    };
    int sent = 0;
    for (size_t i = 0; i < sizeof reset / sizeof *reset; i++) sent += send_line(c, reset[i]) != 0;
    if (jump.next && *jump.next) {
        rn_log("RN_JUMP: batch %u dropped for a chapter jump", jump.cur);
        jump.next += strlen(jump.next);
        jump.need_drop = 0; jump.skip_modeswitch = 0;
        if (jump.cur) __atomic_store_n(&box.done, jump.cur, __ATOMIC_RELEASE);
    }
    snprintf(box.line, sizeof box.line, "maxpayne_gamemode->gm_init(%s);|x_modeswitch->s_modeswitch(game);%s%s",
             level, inv && *inv ? "|!@inv:" : "", inv && *inv ? inv : "");
    __atomic_store_n(&box.seq, __atomic_load_n(&box.seq, __ATOMIC_ACQUIRE) + 1u, __ATOMIC_RELEASE);
    rn_log("RN_JUMP: chapter %s: %d/4 New Game resets sent, loadout %s", level, sent, inv && *inv ? "queued" : "none");
}

// GameMode = [ModeSwitch + 0x80]: its pending request GM+0xb4 and player wrapper GM+0x1080 (0x451e50).
static uint32_t gm_field(Ctx *c, uint32_t off) {
    uint32_t ms = rd(c, 0x8a6338 + 0xc8), gm = ms ? rd(c, ms + 0x80) : 0;
    return (gm >= IMAGE_BASE && gm < c->memsz - 0x1300u) ? rd(c, gm + off) : 0;
}
static uint32_t gm_request(Ctx *c) { return gm_field(c, 0xb4); }
static uint32_t gm_player(Ctx *c) { return gm_field(c, 0x1080); }
// After a level line went out from live play: wait only if the GameMode took the request (no request = nothing to wait for).
static int drop_wait(Ctx *c, uint32_t frame) {
    uint32_t req = gm_request(c);
    jump.old_player = gm_player(c);
    if (getenv("RN_JUMPLOG")) rn_log("RN_JUMP: need_drop set at frame %u: request %u player %x", frame, req, jump.old_player);
    return req != 0;
}

// Called at the game's input reads (host/dinput8.c), the phase where the console runs its lines.
void jump_poll(Ctx *c) {
    if (!jump.list) { const char *e = getenv("RN_JUMP"); jump.list = strdup(e ? e : ""); jump.next = jump.list; }
    uint32_t mode, fade, frame; int up, ctl; const char *level;
    gamestate_view(&mode, &fade, &up, &ctl, &level, &frame);
    static uint32_t seen = ~0u;                                      // RN_JUMPLOG: each gate change, to time the gates
    uint32_t now_seen = mode | fade << 4 | up << 8 | ctl << 9;
    if (now_seen != seen && getenv("RN_JUMPLOG")) { seen = now_seen; rn_log("RN_JUMP: f%u mode %u fade %u up %d ctl %d level '%s'", frame, mode, fade, up, ctl, level); }
    int tick = frame != jump.tick_frame;
    if (tick) {
        jump.tick_frame = frame;
        if (jump.aim) { int dx, dy; if (gamestate_aim(jump.up, &dx, &dy) && (dx || dy)) dinput8_motion(dx, dy, 0); }
        uint64_t now = now_us();
        int64_t dt = jump.last_tick ? (int64_t)(now - jump.last_tick) : 0;
        jump.last_tick = now;
        if (jump.wait > 0 && (jump.wait -= dt) <= 0) {
            jump.wait = 0;
            if (jump.key[0]) { input_script(jump.key, 0); jump.key[0] = 0; }
        }
    }
    if (!*jump.next) {
        uint32_t q = __atomic_load_n(&box.seq, __ATOMIC_ACQUIRE);
        if (q != box.done) {
            free(jump.list); box.line[sizeof box.line - 1] = 0;
            jump.list = strdup(box.line); jump.next = jump.list;
            jump.cur = q; jump.want[0] = 0; jump.steady = 0;
            jump.need_drop = 0; jump.skip_modeswitch = 0; jump.fast_load = 0;
            if (!*jump.next) __atomic_store_n(&box.done, jump.cur, __ATOMIC_RELEASE);
        }
    }
    if (*jump.next && jump.cur && __atomic_load_n(&box.cancel, __ATOMIC_ACQUIRE) == jump.cur) {
        rn_log("RN_JUMP: batch %u cancelled", jump.cur);
        jump.next += strlen(jump.next);
        jump.need_drop = 0; jump.skip_modeswitch = 0;
        __atomic_store_n(&box.done, jump.cur, __ATOMIC_RELEASE);
    }
    if (frame == jump.last_frame) return;                          // once per presented frame
    jump.last_frame = frame;
    char *end = strchr(jump.next, '|');
    size_t len = end ? (size_t)(end - jump.next) : strlen(jump.next);
    char line[1024];
    snprintf(line, sizeof line, "%.*s", (int)len, jump.next);
    for (char *q = line; *q; q++) if (*q == '~') *q = ',';          // the web ?env= list splits on ','
    int force = line[0] == '!';                                     // '!line': also under a cutscene (no control)
    if (force) memmove(line, line + 1, strlen(line));
    // S_LoadGame / S_LoadLastSavedGame are system lines too (rea/map/files.md:216).
    int init = strcasestr(line, "gm_init(") != NULL;
    int mode_game = strcasestr(line, "s_modeswitch(game)") != NULL || strcasestr(line, "s_modeswitch( game )") != NULL;
    int load = strcasestr(line, "s_loadgame(") != NULL || strcasestr(line, "s_loadlastsavedgame(") != NULL;
    int sys = init || load || strcasestr(line, "s_modeswitch(") || strcasestr(line, "gm_setgamelevel(");   // the menu's New Game sends all three
    if ((jump.skip_modeswitch || mode == 2) && mode_game) {
        // gm_init() from live Game (mode==3), or an opening Graphic Novel (mode==2) already entered from Pause Menu,
        // already switched out of Menu; a trailing s_modeswitch(game) would deadlock waiting for mode==1 || mode==3.
        jump.skip_modeswitch = 0;
        jump.next += len + (end != NULL);
        jump.steady = 0;
        if (!*jump.next) jump.fast_load = 0;
        if (!*jump.next) { rn_log("RN_JUMP: done at frame %u", frame); if (jump.cur) __atomic_store_n(&box.done, jump.cur, __ATOMIC_RELEASE); }
        return;
    }
    // A load or gm_init sent from live play: the lines after it wait until the GameMode has run the request. The request code
    // GM+0xb4 (rea/map/ai.md: 1 level, 2 slot; setter 0x44be30, executor 0x451960 clears it) is set inside send_line (the queue
    // dispatches at once, gameplay.md 0x51b6a0) and is 0 again once the level switch ran. The old test, a new player wrapper
    // [GM+0x1080] or a frame with the level down, never fired on a same-level S_LoadGame: the load runs inside one game tick
    // (no poll sees it down) and the new wrapper came back at the same address (RN_JUMPLOG "need_drop" lines).
    if (jump.need_drop) {
        uint32_t req = gm_request(c);
        if (!req || !up || mode == 2) {
            if (getenv("RN_JUMPLOG")) rn_log("RN_JUMP: need_drop cleared at frame %u: request %u up %d mode %u player %x (was %x)", frame, req, up, mode, gm_player(c), jump.old_player);
            jump.need_drop = 0;
        }
    }
    int ready = sys ? fade == 1 && (mode == 1 || (mode == 3 && up))
                     : fade == 1 && mode == 3 && up && !jump.need_drop && (ctl || force) && (!*jump.want || !strcasecmp(level, jump.want));
    int comic_requested = !strcmp(line, "@skipcomic");
    int skip_comic = (comic_requested || sys) && mode == 2 && fade == 1;
    if (jump.comic_esc && !skip_comic) {
        input_script("ESCAPE", 0);
        jump.comic_esc = 0;
    }
    if (!ready) jump.steady = 0;
    // Script timing survives the final line, cancellation and changes of game mode.
dispatch:
    jump_state(jump.shots ? J_SCRIPT_BURST : jump.wait ? J_SCRIPT_WAIT : !*jump.next ? J_IDLE :
               skip_comic ? J_SKIP_COMIC : !ready ? J_WAIT_READY : J_STEADY);
    switch (jump.state) {
    case J_IDLE:
    case J_WAIT_READY:
    case J_SCRIPT_WAIT:
        return;
    case J_SCRIPT_BURST:
        if (!tick || jump.wait) return;
        if (!jump.pressed) { input_script(NULL, 1); jump.pressed = 1; jump.wait = 3 * TICK_US; }
        else { input_script(NULL, 0); jump.pressed = 0; jump.shots--; jump.wait = (int64_t)jump.gap * TICK_US; }
        if (!jump.shots && !jump.wait) goto dispatch;               // a zero-gap final shot can start the next line now
        return;
    case J_SKIP_COMIC: {
        uint32_t ms = rd(c, 0x8a6338 + 0xc8), comic = ms ? rd(c, ms + 0x19) : 0;
        if (!comic || rd(c, comic) != 0x7ce920) return;             // GraphicNovelMode vtable (0x49a940)
        // 0x49b6d0 arms F1 and Esc after seeing them up. The action runs on release:
        // button 5 stops the page, button 6 exits. Let each release clear the latch before pressing again.
        uint32_t button = rd(c, comic + 0x9b);
        if (jump.comic_esc) {
            if (button == 5 || button == 6) {
                input_script("ESCAPE", 0);
                jump.comic_esc = 0;
            }
        } else if (button == 8 && c->mem[comic + 0x114] && c->mem[comic + 0x115]) {
            jump.comic_esc = input_script("ESCAPE", 1);
            if (getenv("RN_JUMPLOG")) rn_log("RN_JUMP: Esc to skip the comic at frame %u", frame);
        }
        return;
    }
    case J_STEADY:
        if (line[0] == '@') {                                      // no steady gate
            if (!comic_requested) script_line(c, line);               // the ready level consumes @skipcomic
        } else {
            if (!jump.steady++) jump.since = frame;
            if (frame - jump.since < (jump.cur ? 1u : (load || (mode_game && jump.fast_load)) ? 5u : sys ? 60u : 30u)) return;
            uint32_t msg = send_line(c, line);
            if (jump.cur) { if (msg) box.sent++; else box.failed++; }
            rn_log("RN_JUMP: '%s' at frame %u (mode %u level '%s'): %s", line, frame, mode, level, msg ? "sent" : "parse failed");
            if (init) {
                const char *a = strchr(line, '(') + 1; a += *a == '"';
                snprintf(jump.want, sizeof jump.want, "%.*s", (int)strcspn(a, ")\" "), a);
                jump.skip_modeswitch = (mode == 3);
                jump.need_drop = up && !strcasecmp(level, jump.want) && drop_wait(c, frame);   // same-chapter reload
            } else if (load) {             // a save loads the level it holds: from the menu or from live play, same chapter or not
                jump.want[0] = 0;
                jump.skip_modeswitch = (mode == 3);
                jump.need_drop = up && drop_wait(c, frame);   // wait for the switch before @skipcomic / @inv
            }
        }
        jump.next += len + (end != NULL);
        jump.steady = 0;
        if (load) jump.fast_load = 1;
        if (!*jump.next) jump.fast_load = 0;
        // Done means all lines started; a final wait or burst continues ticking.
        if (!*jump.next) { rn_log("RN_JUMP: done at frame %u", frame); if (jump.cur) __atomic_store_n(&box.done, jump.cur, __ATOMIC_RELEASE); }
        return;
    }
}
