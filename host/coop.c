// BRIDGE: additional scene character driven through the original player-input evaluator (0x502eb0).
#include <math.h>
#include <stddef.h>
#include "host.h"

#define COOP_MAGIC 0x504f4f43u
#define COOP_VERSION 3u
#define COOP_MAX_ENEMIES 48
#define COOP_MAX_EVTS 8
// P2's MaxPayne_PlayerInput lives in unused low guest memory: INPUT_TABLE is its vtable (50 slots), each slot points into
// INPUT_TARGET, an address range no code occupies; dispatch sends a call there to coop_vcall. host/coop_revive.c swaps
// the local player's input vtable to the same table while downed (coop_input_table).
#define INPUT_TARGET 0x13800u
#define INPUT_TABLE 0x15000u
#define INPUT_OBJECT (INPUT_TABLE + 0x100)
#define SCRATCH (INPUT_TABLE + 0x200)
#define INPUT_SLOTS 50
#define CH_SPAN 0x800u   /* X_Character fields used here end below C+0x500 */
#define AI_SPAN 0x600u   /* AP fields used here end at AP+0x57d */
#define GM_SPAN 0x1300u  /* game-mode fields used here end at GM+0x12f4 */
#define CH_SHOOTDODGE 0x29d /* = C+0x22e+0x6f: shoot-dodge flag, mirrored by host/coop_presence.c (0x687f20) */
const uint32_t coop_input_table = INPUT_TABLE;

void gamestate_view(uint32_t *mode, uint32_t *fade, int *level_up, int *control, const char **level, uint32_t *frame);

enum { HOST = 1, CLIENT = 2, LOCAL = 3 };
enum { COOP_OFF = 0, COOP_WAITING = 1, COOP_SYNCING = 2, COOP_ACTIVE = 3 };
enum { FIRE = 1, CROUCH = 2, JUMP = 4, USE = 8, DODGE = 16, BT = 32, RELOAD = 64 };
enum { COOP_F_READY = 1u, COOP_F_BT = 2u, COOP_F_P2 = 4u, COOP_F_DEAD = 8u, COOP_F_DOWNED = 16u };
enum { EVT_ENEMY_DMG = 1u, EVT_PEER_DMG = 2u, EVT_BT_TOGGLE = 3u };

typedef struct {
    uint32_t id;
    float pos[3], yaw, hp;
    uint32_t flags, room;
} CoopEnemy;

typedef struct {
    uint32_t seq, kind, target_id;
    float value;
} CoopEvent;

typedef struct {
    // Control header (atomics, JS <-> C)
    uint32_t magic, version, role, connected, session_id, tx_seq, rx_seq;
    // TX block (C -> JS, all protected by tx_seq seqlock)
    uint32_t frame, mode, flags, state;
    float bt_scale, bt_meter, p1_pos[3], p1_rot[9], p1_vel[3], p1_pitch, p1_hp;
    int32_t p1_weapon;
    uint32_t p1_btns;
    float p1_axes[2];
    uint32_t p1_room, enemy_count;
    CoopEnemy tx_en[COOP_MAX_ENEMIES];
    char level[32];
    CoopEvent tx_evts[COOP_MAX_EVTS];
    uint32_t stat_p2_ptr, stat_retargets, stat_p2_shots, stat_p2_hits, stat_p2_revives, stat_rx_applied;
    float stat_p2_hp, stat_p2_pos[3];
    // RX block (JS -> C, all protected by rx_seq seqlock)
    uint32_t rx_session, rx_flags;
    float rx_bt_scale, rx_bt_meter, peer_pos[3], peer_rot[9], peer_vel[3], peer_pitch, peer_hp;
    int32_t peer_weapon;
    uint32_t peer_btns;
    float peer_axes[2];
    uint32_t peer_room, rx_en_count;
    CoopEnemy rx_en[COOP_MAX_ENEMIES];
    char rx_level[32];
    CoopEvent rx_evts[COOP_MAX_EVTS];
    // Append-only presence extension: player dodge state and weapon animation state.
    uint32_t p1_presence;
    int32_t p1_difficulty;      // (mode [D+0xf9] << 16) | adaptive step [D+0xf5], D = [GM+0x9f]; -1 none (was weapon_anim, never read)
    uint32_t peer_presence;
    int32_t peer_difficulty;
} CoopBox;

_Static_assert(sizeof(CoopEnemy) == 32, "CoopEnemy wire size");
_Static_assert(sizeof(CoopEvent) == 16, "CoopEvent wire size");
_Static_assert(offsetof(CoopBox, session_id) == 16 && offsetof(CoopBox, tx_seq) == 20 &&
               offsetof(CoopBox, rx_seq) == 24 && offsetof(CoopBox, frame) == 28 &&
               offsetof(CoopBox, state) == 40 && offsetof(CoopBox, p1_pos) == 52 &&
               offsetof(CoopBox, p1_hp) == 116 && offsetof(CoopBox, p1_btns) == 124 &&
               offsetof(CoopBox, enemy_count) == 140 && offsetof(CoopBox, tx_en) == 144 &&
               offsetof(CoopBox, level) == 1680 && offsetof(CoopBox, tx_evts) == 1712 &&
               offsetof(CoopBox, stat_p2_ptr) == 1840 && offsetof(CoopBox, rx_session) == 1880 &&
               offsetof(CoopBox, rx_flags) == 1884 && offsetof(CoopBox, peer_pos) == 1896 &&
               offsetof(CoopBox, rx_en_count) == 1984 && offsetof(CoopBox, rx_en) == 1988 &&
               offsetof(CoopBox, rx_level) == 3524 && offsetof(CoopBox, rx_evts) == 3556 &&
               offsetof(CoopBox, p1_presence) == 3684 && offsetof(CoopBox, p1_difficulty) == 3688 && offsetof(CoopBox, peer_presence) == 3692 &&
               sizeof(CoopBox) == 3700, "CoopBox v3 wire layout");

// box is shared with JS. tx is the game thread's private staging copy of box's TX block: coop_poll builds the whole frame
// in tx (guest calls, spawn, teleports included) and publish_tx copies it into box inside the tx_seq critical section, so
// tx_seq is odd for one memcpy instead of a whole frame of engine work (readTx in web/coop.js retries only 8 times).
void files_prefetch_poll(void);    // host/files.c: the page's level prefetch requests, game thread
static CoopBox box = {.magic = COOP_MAGIC, .version = COOP_VERSION}, rx, tx;
static CoopEvent local_tx_evts[COOP_MAX_EVTS];
static uint32_t p2, p2_owner, player_wrapper, scene, btns, pressed, rx_seen, last_session, evt_tx_seq, evt_rx_seen;
static uint32_t evt_pub_seq; // evt_tx_seq as of the last publish_tx: slots above it have not reached box yet
// Client join hold (coop_poll): the local Max held invulnerable (C+0x456) behind the join gate and its own byte.
static uint32_t hold_ch;
static uint8_t hold_saved;
static float axes[2], yaw_delta, pitch_delta;
static unsigned retargets, shots, hits, revives, rx_applied;
static int shot_counter, moved, client_froze_ai, bt_pressed_prev, mobile_budget, p2_parked;
static __thread unsigned remote_health_depth;
static float origin[3], age, last_revive;
// Spots the partner stood on (rx positions every 0.25 m, newest last): the timed respawn stands the downed
// player on one of them, a place known to be walkable, instead of inside the partner.
static float trail[16][3];
static uint32_t trail_room[16], trail_n;
static uint32_t last_frame, last_retarget;
// Client only: set by a new level object (player wrapper or scene), cleared once it has stood next to the partner or the partner is
// already near. One writer: the new-level reset and the arrival check in coop_poll. Pause, comic and !ready never touch it.
static int arrive_pending;
static uint32_t enemy_id(Ctx *c, uint32_t ch);
static uint8_t get8(Ctx *c, uint32_t addr);
static void put8(Ctx *c, uint32_t addr, uint8_t v);

// Client Bullet Time mirror. The client's own press toggles BT natively and sends EVT_BT_TOGGLE; the host's COOP_F_BT
// answers one RTT later. Until then (or BT_HOLD frames) the mirror leaves the local state alone instead of undoing the
// press. A toggle 0x44ebb0 refuses (empty meter) is retried after BT_RETRY frames or when the host's flag changes.
#define BT_HOLD 40u
#define BT_RETRY 15u
static uint32_t bt_hold_until, bt_retry_at;
static int bt_host_prev = -1;

// Host: which enemies ride the wire (COOP_MAX_ENEMIES desktop, 16 phone) out of the whole GM enemy vector.
//  1. deaths first: an enemy that died in the last TOMB_FRAMES rides every packet (newest first, at most tomb_cap), so
//     a host kill reaches the client wherever it happened;
//  2. the living enemies nearest to either player (3D distance to P1 or P2; P2 = the client's Max);
//  3. SWEEP slots (and any left over) cycle through every other enemy, dead or alive, so each one the host has is
//     described at least once per cycle (<= SCAN_MAX / SWEEP frames). Late joiners and missed deaths converge.
// Enemies without a name id (enemy_id 0) cannot be matched on the client and are never sent.
#define SCAN_MAX 512
#define TOMB_FRAMES 90u
#define SWEEP 2u
#define DEAD_SLOTS 1024u
static CoopEnemy scan_en[SCAN_MAX];
static float scan_d2[SCAN_MAX];
static uint32_t scan_died[SCAN_MAX]; // frame the host first saw this enemy dead (dead entries only)
static uint8_t scan_used[SCAN_MAX];
static uint32_t scan_n, sweep_at;
static struct { uint32_t id, frame; } dead_tab[DEAD_SLOTS]; // open addressing by id: first frame the host saw it dead

// Client: an enemy is frozen (AP+0x57d nonreactive) and immortal (C+0x454) only while the host describes it: seen in
// rx_en within RELEASE_FRAMES (counted from when tracking started, so every enemy is presumed described at sync start).
// The host's sweep describes every enemy it has within a cycle, so an enemy silent for RELEASE_FRAMES is one the host
// does not have (no name id, a diverged spawn): it gets its own bytes back and runs native AI, mortal, instead of
// standing frozen and immortal forever in front of a wave trigger. Freezing saves the enemy's own bytes (scripts set
// nonreactive and C_SetImmortal too) and releasing restores them.
#define RELEASE_FRAMES 600u
#define TRACK_SLOTS 1024u
// Client pose smoothing (coop_poll): target_* is the host's last sample of this enemy, vel the velocity between its last two
// samples; every frame the enemy closes on target + vel * age through 0x642ed0 instead of teleporting at packet rate.
typedef struct {
    uint32_t enemy, seen;
    uint8_t frozen, nonreactive, immortal, has_pose, fire_prev;
    float target_pos[3], vel[3], cur_yaw, target_yaw;
    uint32_t sample_frame, target_room;
} Track;
static Track trk[TRACK_SLOTS];

static uint32_t slot_of(uint32_t key, uint32_t slots) { return (key * 2654435761u) & (slots - 1); }

static uint32_t dead_since(uint32_t id, uint32_t frame) {
    for (uint32_t i = slot_of(id, DEAD_SLOTS), n = 0; n < DEAD_SLOTS; ++n, i = (i + 1) & (DEAD_SLOTS - 1)) {
        if (dead_tab[i].id == id) return dead_tab[i].frame;
        if (!dead_tab[i].id) { dead_tab[i].id = id; dead_tab[i].frame = frame; return frame; }
    }
    return frame - TOMB_FRAMES; // table full: treat as an old death (the sweep still carries it)
}

static Track *track(uint32_t enemy, uint32_t frame) {
    for (uint32_t i = slot_of(enemy, TRACK_SLOTS), n = 0; n < TRACK_SLOTS; ++n, i = (i + 1) & (TRACK_SLOTS - 1)) {
        if (trk[i].enemy == enemy) return &trk[i];
        if (!trk[i].enemy) { memset(&trk[i], 0, sizeof trk[i]); trk[i].enemy = enemy; trk[i].seen = frame; return &trk[i]; }
    }
    return NULL;
}

static void select_wire(uint32_t cap, uint32_t tomb_cap, uint32_t frame) {
    uint32_t n = 0;
    memset(scan_used, 0, scan_n);
    while (n < tomb_cap) { // 1. newest deaths
        uint32_t best = scan_n, best_age = TOMB_FRAMES;
        for (uint32_t i = 0; i < scan_n; ++i) {
            if (scan_used[i] || !(scan_en[i].flags & 1)) continue;
            uint32_t age = frame - scan_died[i];
            if (age < best_age) { best_age = age; best = i; }
        }
        if (best == scan_n) break;
        scan_used[best] = 1;
        tx.tx_en[n++] = scan_en[best];
    }
    uint32_t alive_cap = cap > n + SWEEP ? cap - SWEEP : n;
    while (n < alive_cap) { // 2. nearest living
        uint32_t best = scan_n;
        for (uint32_t i = 0; i < scan_n; ++i)
            if (!scan_used[i] && !(scan_en[i].flags & 1) && (best == scan_n || scan_d2[i] < scan_d2[best])) best = i;
        if (best == scan_n) break;
        scan_used[best] = 1;
        tx.tx_en[n++] = scan_en[best];
    }
    uint32_t base = sweep_at;
    for (uint32_t k = 0; k < scan_n && n < cap; ++k) { // 3. round-robin sweep of the rest
        uint32_t i = (base + k) % scan_n;
        if (scan_used[i]) continue;
        scan_used[i] = 1;
        tx.tx_en[n++] = scan_en[i];
        sweep_at = (i + 1) % scan_n;
    }
    tx.enemy_count = n;
}

static void enemy_freeze(Ctx *c, uint32_t ai, uint32_t enemy, int frozen_state, Track *t) {
    if (frozen_state && !t->frozen) {
        t->nonreactive = get8(c, ai + 0x57d);
        t->immortal = get8(c, enemy + 0x454);
        t->frozen = 1;
    } else if (!frozen_state && t->frozen) {
        put8(c, ai + 0x57d, t->nonreactive);
        if (!get8(c, enemy + 0x235)) put8(c, enemy + 0x454, t->immortal);
        t->frozen = 0;
    }
    if (frozen_state) {
        put8(c, ai + 0x57d, 1);                               // 0x4fefa0: nonreactive (never null target: 0x642d40 derefs target)
        if (!get8(c, enemy + 0x235)) put8(c, enemy + 0x454, 1); // immortal while alive so Host decides deaths
    }
}

uint32_t rn_coop_box(void) { return (uint32_t)(uintptr_t)&box; }

// Partner marker and enemy-smoothing counters for web/coop.js, published once per coop_poll under a seqlock (odd = writing).
typedef struct {
    uint32_t seq, valid;
    float partner_pos[3], partner_dist; // partner in the local player's room frame; 3D metres
    uint32_t en_smooth_steps, en_hard_snaps, en_fire_pulses, reserved;
} CoopHudData;
_Static_assert(sizeof(CoopHudData) == 40, "CoopHudData layout shared with web/coop.js");
static CoopHudData hud;
static uint32_t hud_smooth, hud_snaps, hud_fire;
uint32_t rn_coop_hud_data(void) { return (uint32_t)(uintptr_t)&hud; }
static void hud_publish(int valid, const float pos[3], float dist) {
    uint32_t s = __atomic_load_n(&hud.seq, __ATOMIC_RELAXED);
    __atomic_store_n(&hud.seq, s + 1, __ATOMIC_SEQ_CST);
    hud.valid = valid != 0;
    if (valid) { memcpy(hud.partner_pos, pos, sizeof hud.partner_pos); hud.partner_dist = dist; }
    hud.en_smooth_steps = hud_smooth; hud.en_hard_snaps = hud_snaps; hud.en_fire_pulses = hud_fire;
    __atomic_store_n(&hud.seq, s + 2, __ATOMIC_RELEASE);
}
// P1's velocity for tx.p1_vel: C+0x41e reads 0 while walking, so it is P1's own displacement per real second.
static float prev_p1_pos[3], prev_p1_vel[3];
static uint32_t prev_p1_room;
extern uint32_t coop_revive_locked_input;
void coop_revive_off(Ctx *c);
void menu_bridge_tick(Ctx *c);
uint32_t coop_revive_tick(Ctx *c, uint32_t gm, uint32_t ch, int peer_synced,
                          uint32_t peer_flags, float peer_hp, const float peer_pos[3],
                          uint32_t peer_room, uint32_t own_room, uint32_t peer_btns, float dt);

// One bounds rule for every guest access in co-op: [addr, addr + n) lies inside guest memory above LOW. Object pointers
// read from the guest are checked once with their span (CH_SPAN, AI_SPAN, GM_SPAN); lone bytes go through get8/put8.
static int span_ok(Ctx *c, uint32_t addr, uint32_t n) {
    return addr >= LOW && n <= c->memsz && addr <= c->memsz - n;
}

static uint32_t get(Ctx *c, uint32_t addr) {
    return span_ok(c, addr, 4) ? ld(c, addr, 4) : 0;
}

static uint8_t get8(Ctx *c, uint32_t addr) { return span_ok(c, addr, 1) ? c->mem[addr] : 0; }
static void put8(Ctx *c, uint32_t addr, uint8_t v) { if (span_ok(c, addr, 1)) c->mem[addr] = v; }

static void publish_tx(void) {
    uint32_t seq = __atomic_load_n(&box.tx_seq, __ATOMIC_RELAXED);
    __atomic_store_n(&box.tx_seq, seq + 1, __ATOMIC_SEQ_CST);
    memcpy(&box.frame, &tx.frame, offsetof(CoopBox, rx_session) - offsetof(CoopBox, frame));
    box.p1_presence = tx.p1_presence;
    box.p1_difficulty = tx.p1_difficulty;
    __atomic_store_n(&box.tx_seq, seq + 2, __ATOMIC_RELEASE);
}

static uint32_t bits(float value) {
    uint32_t word;
    memcpy(&word, &value, sizeof word);
    return word;
}

static uint32_t call(Ctx *c, uint32_t fn, uint32_t self, int count, const uint32_t *args) {
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = self;
    uint32_t result = call_guest(c, fn, count, args);
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
    return result;
}

// Damage events coalesce into an unpublished slot of the same (kind, target): a shotgun's 12 pellets on one enemy fill 1 of
// the 8 ring slots instead of overwriting older events before JS sends them. A slot holds at most 100, the receiver's
// per-event clamp (coop_poll EVT_PEER_DMG / EVT_ENEMY_DMG): the rest opens a new slot, so no damage is lost.
static void emit_event(uint32_t kind, uint32_t target_id, float value) {
    if (kind == EVT_ENEMY_DMG || kind == EVT_PEER_DMG) {
        uint32_t first = evt_tx_seq > evt_pub_seq + COOP_MAX_EVTS ? evt_tx_seq - COOP_MAX_EVTS + 1 : evt_pub_seq + 1;
        for (uint32_t s = first; s <= evt_tx_seq && value > 0; ++s) {
            CoopEvent *e = &local_tx_evts[(s - 1) % COOP_MAX_EVTS];
            if (e->seq != s || e->kind != kind || e->target_id != target_id || !(e->value < 100.f)) continue;
            float add = fminf(value, 100.f - e->value);
            e->value += add;
            value -= add;
        }
        if (!(value > 0)) return;
    }
    uint32_t seq = ++evt_tx_seq;
    CoopEvent *slot = &local_tx_evts[(seq - 1) % COOP_MAX_EVTS];
    slot->seq = seq;
    slot->kind = kind;
    slot->target_id = target_id;
    slot->value = value;
}

static void reset_session_state(void) {
    rx_seen = 0;
    evt_rx_seen = 0;
    evt_tx_seq = evt_pub_seq = 0;
    bt_pressed_prev = 0;
    bt_hold_until = bt_retry_at = last_frame;
    bt_host_prev = -1;
    memset(local_tx_evts, 0, sizeof local_tx_evts);
    memset(&rx, 0, sizeof rx);
}

static int allow_coop_level(const char *lv) {
    return lv && lv[0];
}

// MaxPayne_PlayerInput interface (0x7cf974), underneath the original local
// character controller. The wrapper still handles upper/lower state and teardown.
void coop_vcall(Ctx *c, uint32_t target) {
    unsigned slot = (target - INPUT_TARGET) / 4;
    int local_locked = coop_revive_locked_input && c->r[ECX] == coop_revive_locked_input;
    uint32_t sp = c->r[ESP], result = 0;
    unsigned args = 0;
    switch (slot) {
    case 0: case 1: fpush(c, local_locked ? 0 : axes[slot]); break; // 0x4ce8d0/0x4ce8e0
    case 2: result = !local_locked && !!(btns & FIRE); break;       // 0x4ce8f0
    case 3: result = !local_locked && !!(pressed & FIRE); break;    // 0x4ce900
    case 4: args = 1;                                             // 0x4ceb10
        break;
    case 6: result = !local_locked && !!(btns & RELOAD); break;    // 0x4ce910
    case 7: result = !local_locked && !!(btns & JUMP); break;      // 0x4ce920
    case 8: result = local_locked || !!(btns & CROUCH); break;     // 0x4ce930
    case 9: result = !local_locked && !!(btns & JUMP) && axes[1] < -.5f; break; // 0x4ce940
    case 10: result = !local_locked && !!(btns & JUMP) && axes[1] > .5f; break; // 0x4ce980
    case 11: result = !local_locked && !!(btns & JUMP) && axes[0] > .5f; break; // 0x4ce9c0
    case 12: result = !local_locked && !!(btns & JUMP) && axes[0] < -.5f; break; // 0x4cea00
    case 13: result = !local_locked && !!(btns & DODGE); break;    // 0x4cea40
    case 14: result = !local_locked && !!(pressed & DODGE) && axes[1] < -.5f; break;
    case 15: result = !local_locked && !!(pressed & DODGE) && axes[1] > .5f; break;
    case 16: result = !local_locked && !!(pressed & DODGE) && axes[0] > .5f; break;
    case 17: result = !local_locked && !!(pressed & DODGE) && axes[0] < -.5f; break;
    case 18: case 19: fpush(c, 0); break;                         // 0x4ceab0/0x4cead0
    case 20: result = !local_locked && !!(btns & USE); break;     // 0x4ceaf0
    case 21: result = !local_locked && !!(pressed & USE); break;  // 0x4ceb00
    case 22:                                                      // 0x4cec20: preferred weapon
        // Downed local Max reads this table too (coop_revive_tick): keep its own weapon (C+0x2a9), never P2's.
        if (local_locked) { uint32_t ch = player_wrapper ? get(c, player_wrapper + 8) : 0; result = ch ? get(c, ch + 0x2a9) : 3; }
        else result = p2 ? get(c, p2 + 0x2a9) : 3;
        break;
    case 23: fpush(c, local_locked ? 0 : yaw_delta); break;       // 0x4cf2e0: downed camera stays put, not P2's aim
    case 24: fpush(c, local_locked ? 0 : pitch_delta); break;     // 0x4cf2f0
    case 25: result = (local_locked ? c->r[ECX] : INPUT_OBJECT) + 0x21; break; // 0x4cf300
    case 5: case 26: case 27: case 32: case 33: case 37: case 39: case 40:
    case 42: case 43: case 44: case 48: args = 1; break;
    case 28: case 47: args = 2; break;
    case 34: args = 7; break;
    case 35: case 36: args = 4; break;
    case 38: args = 3; break;
    case 29: case 30: case 31: case 41: case 45: case 46: break;
    case 49: args = 1; result = c->r[ECX]; break;                 // deleting destructor, 0x4ce570
    default: rn_halt(c, "COOP: unmapped input slot %u", slot); return;
    }
    c->r[EAX] = result;
    c->ret = ld(c, sp, 4);
    c->r[ESP] = sp + 4 * (1 + args);
}

void coop_presence_apply(Ctx *c, uint32_t actor, int32_t weapon, uint32_t presence);

static int dmg_log(void) { static int on = -1; if (on < 0) on = getenv("RN_DMG") != NULL; return on; }

static void health_set(Ctx *c, uint32_t ch, float hp) {
    float was = dmg_log() ? ldf(c, ch + 0x2b3) : 0;
    ++remote_health_depth;
    call(c, 0x695fb0 /* 0x695fb0 */, ch, 3, (uint32_t[]){bits(hp), 0, 1}); // health, death type, ignore dodge i-frames
    --remote_health_depth;
    if (dmg_log()) rn_log("COOP_DMG remote_set role=%u actor=%08x id=%08x hp=%.2f->%.2f", box.role, ch, enemy_id(c, ch), was, ldf(c, ch + 0x2b3));
}

// Difficulty (rea/map/difficulty.md): object D = [GM+0x9f] (0x4213c0), mode D+0xf9 (1 normal .. 4 timedmode, 0x6760a0),
// adaptive step D+0xf5 (0x676280/0x676290). Max health = base x f32[entry+8] (player) with entry = 0x6760e0(D) (0x676390,
// 0x691bd0). Each machine runs the adaptive step at its own level init (0x44fda0 -> 0x453b40), so a client that skipped the
// host's earlier levels stood at another step: 80 HP against the host's 100 on the same spawn (live 2026-12-06).
static uint32_t difficulty(Ctx *c, uint32_t gm) {
    uint32_t d = gm ? get(c, gm + 0x9f) : 0;
    return d >= LOW && d <= c->memsz - 0x100 ? d : 0;
}

static float health_mult(Ctx *c, uint32_t d) {
    uint32_t entry = call(c, 0x6760e0, d, 0, NULL);
    return entry >= LOW && entry <= c->memsz - 12 ? ldf(c, entry + 8) : NAN;
}

// Client: take the host's mode and step, and keep the local Max at the same fraction of his new maximum health.
static void follow_difficulty(Ctx *c, uint32_t gm, uint32_t ch, int32_t want) {
    uint32_t d = difficulty(c, gm), m = (uint32_t)want >> 16, s = (uint32_t)want & 0xffff;
    if (!d || want < 0 || m < 1 || m > 4 || s > 63) return;
    if (get(c, d + 0xf9) == m && get(c, d + 0xf5) == s) return;
    float before = health_mult(c, d);
    st(c, d + 0xf9, m, 4);
    st(c, d + 0xf5, s, 4);
    float after = health_mult(c, d), hp = ldf(c, ch + 0x2b3);
    if (isfinite(before) && isfinite(after) && before > 0 && after > 0 && hp > 0.1f) health_set(c, ch, hp * after / before);
    if (dmg_log()) rn_log("COOP_DIFF mode=%u step=%u mult %.3f->%.3f hp %.2f->%.2f", m, s, before, after, hp, ldf(c, ch + 0x2b3));
}

// Called by host/coop_dmg.c at the central X_Character health-write choke point (0x69625b: bullet, explosion, melee, fall,
// script). Only damage somebody dealt (a live 0x695eb0 frame) crosses the wire: falls and script damage run natively on both
// peers, and the Client's own enemy mirror lands from the Host's teleports (a fall) without anybody hurting it.
void coop_damage_health(Ctx *c, uint32_t actor, float before, float requested, float after, const char *src, uint32_t mode, uint32_t via_hit, uint32_t attacker) {
    uint32_t role = __atomic_load_n(&box.role, __ATOMIC_ACQUIRE);
    if (remote_health_depth || !isfinite(before) || !isfinite(requested) || !isfinite(after))
        return;
    // Client: a described enemy holds C+0x454 (enemy_freeze), so once at the .1 floor (0x6960b5) a hit leaves after == before;
    // the hit is still real damage the Host must take (EVT_ENEMY_DMG carries before - requested).
    int floored = role == CLIENT && via_hit && requested < before && span_ok(c, actor, CH_SPAN) && c->mem[actor + 0x454];
    if (after >= before && !floored)
        return;
    uint32_t id = 0, local = player_wrapper ? get(c, player_wrapper + 8) : 0;
    const char *emit = "none";
    if (role == CLIENT && local && actor != p2 && actor != local) {
        id = enemy_id(c, actor);
        float damage = before - requested; // preserve overkill before setHealth clamps/floors HP
        if (id && via_hit && attacker == local && isfinite(damage) && damage > 0) { emit_event(EVT_ENEMY_DMG, id, fminf(damage, 100.f)); emit = "ENEMY_DMG"; }
    } else if (role == HOST && p2 && actor == p2 && via_hit && attacker != local && (rx.rx_flags & COOP_F_P2)) {
        // COOP_F_P2: the partner is in play. While their level fades in they hold no downed floor yet, and a hit on the
        // puppet standing here would kill them (part2_level3, 2026-12-07: 2 x 30 at 0.3 s after spawn, host reloaded).
        float damage = before - requested; // like the enemy branch: P2's floor/clamp must not eat the overkill
        if (isfinite(damage) && damage > 0) { emit_event(EVT_PEER_DMG, 0, fminf(damage, 100.f)); emit = "PEER_DMG"; }
    }
    if (role == LOCAL && p2 && actor == p2) {
        rn_log("COOP_PROOF damage_taken p2=%08x hp=%.2f->%.2f", p2, before, after);
    } else if (role == LOCAL && p2 && via_hit && attacker == p2 && actor != local && enemy_id(c, actor)) {
        if (++hits <= 3) rn_log("COOP_PROOF hit p2=%08x enemy=%08x hp=%.2f->%.2f", p2, enemy_id(c, actor), before, after);
    }
    if (dmg_log())
        rn_log("COOP_DMG commit role=%u actor=%08x id=%08x src=%s mode=%u via_hit=%u att=%08x local=%08x hp=%.2f request=%.2f after=%.2f emit=%s", role, actor, id ? id : enemy_id(c, actor), src, mode, via_hit, attacker, local, before, requested, after, emit);
}

static uint32_t room_number(Ctx *c, uint32_t room) {
    uint32_t db = get(c, room + 8);  // 0x4942f6: room's LevelDB record
    return db ? get(c, db + 0x184) + 1 : 0;
}

static uint32_t find_room(Ctx *c, uint32_t gm, uint32_t number) {
    uint32_t begin = get(c, gm + 0x145), end = get(c, gm + 0x149); // 0x655f90 at 0x4942f6
    if (!number || end < begin || end - begin > 4096) return 0;
    for (uint32_t p = begin; p < end; p += 4) {
        uint32_t room = get(c, p);
        if (room_number(c, room) == number) return room;
    }
    return 0;
}

static int finite_vec(const float *v, unsigned n, float limit) {
    for (unsigned i = 0; i < n; ++i) if (!isfinite(v[i]) || fabsf(v[i]) > limit) return 0;
    return 1;
}

static void teleport(Ctx *c, uint32_t ch, uint32_t room, const float pos[3], const float rot[9]) {
    memcpy(c->mem + SCRATCH, pos, 12);
    memcpy(c->mem + SCRATCH + 12, rot, 36);
    call(c, 0x6973a0, ch, 3, (uint32_t[]){room, SCRATCH, SCRATCH + 12});
}

static int give_weapon(Ctx *c, uint32_t actor, uint32_t weapon) {
    // The weapon and ammo pickup handlers use the same pool operations (0x699120, 0x699570).
    uint32_t arsenal = get(c, actor + 0x398);
    uint32_t pool = call(c, 0x729ed0, arsenal, 1, &weapon);
    if (!pool || c->halt || c->skipped) return 0;
    // P2 only mirrors the partner's trigger; their ammo is counted on their machine. Pool +0xc = infinite (rea/map/loadout.md,
    // host/gamestate.c inv_log), as C_SetInfiniteAmmo sets it, so the puppet never clicks dry while the partner still fires.
    if (span_ok(c, pool, 0x1e)) c->mem[pool + 0xc] = 1;
    if (!(call(c, 0x748310, pool, 1, &weapon) & 0xff)) {
        call(c, 0x748370, pool, 2, (uint32_t[]){weapon, 1});
        call(c, 0x729bb0, arsenal, 2, (uint32_t[]){weapon, get(c, pool + 8)});
    }
    return !c->halt && !c->skipped;
}

static uint32_t spawn(Ctx *c, uint32_t gm, uint32_t ch) {
    uint32_t room = get(c, ch + 0x7e);
    if (!room) return 0;
    // Reproduce the by-value copies at 0x451ef0 and 0x4520e3. These are
    // an 8-byte object handle and a 48-byte inline matrix (no owned pointers).
    memcpy(c->mem + SCRATCH + 0x80, "coop_player_two", sizeof "coop_player_two");
    uint32_t id = call(c, 0x471550, 0x8b84c0, 1, (uint32_t[]){UINT32_MAX});
    uint32_t generation = get(c, 0x8b84c5);
    call(c, 0x459570, SCRATCH + 0x80, 2, (uint32_t[]){id, generation});
    if (c->halt || c->skipped) return 0;

    uint32_t args[18] = {get(c, gm + 0x1084), room}; // player skin saved by 0x451f1d
    float transform[12];
    memcpy(transform, c->mem + ch + 0x4e, sizeof transform);
    for (int i = 0; i < 3; ++i) transform[9 + i] += 1.5f * transform[i];
    memcpy(c->mem + SCRATCH, transform, sizeof transform);
    call(c, 0x459360, SCRATCH + 48, 1, (uint32_t[]){SCRATCH});
    memcpy(args + 2, c->mem + SCRATCH + 48, 48);
    st(c, SCRATCH + 0x70, id, 4);
    st(c, SCRATCH + 0x74, generation, 4);
    args[16] = SCRATCH + 0x70;
    uint32_t wrapper = call(c, 0x452cd0, gm, 18, args);
    if (!wrapper || c->halt || c->skipped) return 0;
    uint32_t actor = get(c, wrapper + 8);
    if (!span_ok(c, actor, CH_SPAN)) return 0;
    for (unsigned slot = 0; slot < INPUT_SLOTS; ++slot)
        st(c, INPUT_TABLE + 4 * slot, INPUT_TARGET + 4 * slot, 4);
    st(c, INPUT_OBJECT, INPUT_TABLE, 4);
    uint32_t controller = wrapper + 0x14;
    call(c, 0x502eb0, controller, 2, (uint32_t[]){INPUT_OBJECT, get(c, gm + 0x240)});
    st(c, wrapper + 0x10, INPUT_OBJECT, 4);  // 0x452126
    call(c, 0x691750, actor, 1, &controller);
    call(c, 0x694ab0, actor, 1, (uint32_t[]){1}); // 0x694ab0 / 0x694440: player-style locomotion and combat flags (C+0x7c0),
    call(c, 0x694440, actor, 1, (uint32_t[]){1}); // as the retail player setup does (rea/map/coop.md, rea/map/player.md)
    c->mem[actor + CH_SHOOTDODGE] = 1;
    c->mem[actor + 0x21c] = 1; // 0x687f20: run character simulation off camera
    if (give_weapon(c, actor, 3)) call(c, 0x687310, actor, 1, (uint32_t[]){3}); // Beretta
    if (c->halt || c->skipped) return 0;
    memcpy(origin, c->mem + actor + 0x72, sizeof origin);
    float hp = ldf(c, actor + 0x2b3);
    rn_log("COOP_PROOF spawned p2=%08x p1=%08x skin=%08x weapon=%d hp=%.2f pos=%.2f,%.2f,%.2f",
           actor, ch, args[0], (int32_t)get(c, actor + 0x2a9), hp, origin[0], origin[1], origin[2]);
    return actor;
}

static uint32_t enemy_id(Ctx *c, uint32_t ch) {
    uint32_t ix = get(c, ch + 0x198), table = get(c, 0x8b84cd); // 0x683f79, 0x459590
    if (table < LOW || table >= c->memsz || ix >= (c->memsz - table) / 13 || !c->mem[table + 13 * ix + 12]) return 0;
    uint32_t name = get(c, table + 13 * ix + 4);
    if (!span_ok(c, name, 256) || !c->mem[name]) return 0;
    uint32_t hash = 2166136261u;
    for (unsigned i = 0; i < 256 && c->mem[name + i]; ++i)
        hash = (hash ^ c->mem[name + i]) * 16777619u;
    return hash;
}

// 0x694ef0: X_Character's sweep against another character (self = ecx, other = the 3rd argument, ret 0x18, vtable
// 0x7d59d0 slot 6): it shortens self's movement so the two spheres never overlap, and skips pairs with a dead one.
// The two heroes pass through each other too: the Client loads the Host's save, so both can start on one spot and then
// block each other (player report, 2026-12-10).
int coop_hero_sweep(Ctx *c) {
    uint32_t sp = c->r[ESP], self = c->r[ECX], other = ld(c, sp + 12, 4);
    if (!p2 || !((self == p2 && other == p2_owner) || (self == p2_owner && other == p2))) return 0;
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 4 + 0x18;
    return 1;
}

// 0x695490: X_Character::collectContacts dispatch for a character collider. This is separate from the
// movement sweep at 0x694ef0: its collector adds a P1/P2 contact to the manifold, whose later solver
// separates the heroes even when their movement sweeps are skipped.
int coop_hero_contact(Ctx *c) {
    uint32_t sp = c->r[ESP], self = c->r[ECX], other = ld(c, sp + 8, 4);
    if (!p2 || !((self == p2 && other == p2_owner) || (self == p2_owner && other == p2))) return 0;
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 4 + 0x10;
    return 1;
}

// 0x695eb0 entry (host/coop_dmg.c): should this hit be cancelled on this peer? Returns 1 to make the victim invulnerable for
// the call (C+0x456 skips the health write and keeps the hit FX, damage_path.md section 5 0x696071).
//  - friendly fire between the two heroes;
//  - Host: anything the partner's avatar P2 deals. The Client's own game dealt that hit (bullet, grenade, melee) and reports
//    what it did to enemies (EVT_ENEMY_DMG) and takes what it did to itself natively; applying it here too would count it
//    twice (measured: P2's replica of the Client's grenade hurt P2 itself, 60 -> 16, and sent that back as EVT_PEER_DMG).
int coop_hit_gate(Ctx *c, uint32_t victim, uint32_t attacker) {
    uint32_t role = __atomic_load_n(&box.role, __ATOMIC_RELAXED);
    if (!role || !player_wrapper || !p2 || victim < LOW || victim > c->memsz - 0x800) return 0;
    uint32_t local = get(c, player_wrapper + 8);
    int ff = (victim == local && attacker == p2) || (victim == p2 && attacker == local);
    int host_p2 = role == HOST && attacker == p2;
    if ((ff || host_p2) && dmg_log())
        rn_log("COOP_DMG gate role=%u victim=%08x attacker=%08x %s", role, victim, attacker, ff ? "friendly-fire" : "p2-hit-on-host");
    return ff || host_p2;
}

static float distance2(const float a[3], const float b[3]) {
    float x = a[0] - b[0], z = a[2] - b[2];
    return x * x + z * z;
}

// Stand the local player where the partner is (a spot known to be walkable): newest trail spot >= 0.8 m from the partner, else the
// partner itself. Returns 1 if it teleported.
static int stand_at_partner(Ctx *c, uint32_t gm, uint32_t ch) {
    uint32_t dest = find_room(c, gm, rx.peer_room);
    if (!dest || !finite_vec(rx.peer_pos, 3, 10000) || !finite_vec(rx.peer_rot, 9, 1.01f)) return 0;
    const float *spot = rx.peer_pos;
    for (uint32_t i = 0; i < 16 && i < trail_n; ++i) {
        uint32_t k = (trail_n - 1 - i) & 15;
        if (trail_room[k] == rx.peer_room && distance2(trail[k], rx.peer_pos) >= .64f) { spot = trail[k]; break; }
    }
    teleport(c, ch, dest, spot, rx.peer_rot);
    stf(c, ch + 0x76, spot[1]); /* 0x76 world y: undo 0x6973a0's lift */
    return 1;
}

static float distance2_3d(const float a[3], const float b[3]) {
    float x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2];
    return x * x + y * y + z * z;
}

// Maps point `in` from the frame of room record `from_db` to that of `to_db` (records = [room+8]). Exits: L = GM+0x104,
// vector [L+0x82]..[L+0x86], exit X, record E = [X+0xb]; owner/destination records [E+0x7c]/[E+0x80]; 3x4 transform
// E+0x24 (R row-major, t at E+0x48) applied as p' = p.x*R0 + p.y*R1 + p.z*R2 + t, the form 0x646020 uses to carry a point
// into the destination room (host/gamestate.c rooms_portals). Breadth first, composing 3x4 affine transforms and caching
// the 2 hottest (gm, from_db, to_db) room pairs for 60 frames so cam_room != own never thrashes and walking partners
// transform in O(1) instead of running a 64-room x 1024-exit BFS at 60 Hz.
#define BFS_ROOMS 64
#define BFS_DEPTH 12
#define BFS_EXITS 1024u
extern void coop_cam_set_view(const float v[16]); // host/d3d8.c: exact PlayerCamera View matrix (e2_d3d8 leaves D3DTS_VIEW=I)
static int portal_map(Ctx *c, uint32_t gm, uint32_t from_db, uint32_t to_db, const float in[3], float out[3]) {
    static struct { uint32_t gm, from, to, frame; float xf[12]; int ok; } cache[2];
    static unsigned cache_rr;
    if (from_db == to_db) { memcpy(out, in, 12); return 1; }
    for (int s = 0; s < 2; ++s) {
        if (cache[s].ok && cache[s].gm == gm && cache[s].from == from_db && cache[s].to == to_db &&
            last_frame - cache[s].frame < 60u) {
            const float *M = cache[s].xf;
            for (int i = 0; i < 3; ++i) out[i] = in[0] * M[i] + in[1] * M[3 + i] + in[2] * M[6 + i] + M[9 + i];
            return 1;
        }
    }
    uint32_t b = get(c, gm + 0x104 + 0x82), e = get(c, gm + 0x104 + 0x86);
    if (!from_db || !to_db || e < b || e - b > 4 * BFS_EXITS) return 0;
    uint32_t node[BFS_ROOMS];
    uint8_t depth[BFS_ROOMS];
    float xf[BFS_ROOMS][12];
    unsigned n = 1;
    node[0] = from_db; depth[0] = 0;
    static const float id12[12] = {1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0};
    memcpy(xf[0], id12, sizeof id12);
    for (unsigned k = 0; k < n; ++k) {
        if (node[k] == to_db) {
            const float *M = xf[k];
            for (int i = 0; i < 3; ++i) out[i] = in[0] * M[i] + in[1] * M[3 + i] + in[2] * M[6 + i] + M[9 + i];
            unsigned slot = (cache[0].ok && cache[0].gm == gm && cache[0].from == from_db && cache[0].to == to_db) ? 0u
                          : (cache[1].ok && cache[1].gm == gm && cache[1].from == from_db && cache[1].to == to_db) ? 1u
                          : (cache_rr++ & 1u);
            cache[slot].gm = gm; cache[slot].from = from_db; cache[slot].to = to_db;
            cache[slot].frame = last_frame; cache[slot].ok = 1;
            memcpy(cache[slot].xf, M, sizeof cache[slot].xf);
            return 1;
        }
        if (depth[k] >= BFS_DEPTH) continue;
        for (uint32_t p = b; p < e && n < BFS_ROOMS; p += 4) {
            uint32_t x = get(c, p);
            if (!span_ok(c, x, 16) || !c->mem[x + 5]) continue; // host/gamestate.c:279 enabled exit gate
            uint32_t E = get(c, x + 0xb);
            if (!span_ok(c, E, 0xcc) || get(c, E + 0x7c) != node[k]) continue;
            uint32_t to = get(c, E + 0x80);
            unsigned j = 0;
            while (j < n && node[j] != to) ++j;
            float M[12];
            memcpy(M, c->mem + E + 0x24, sizeof M);
            if (!to || j < n || !finite_vec(M, 12, 1e5f)) continue;
            const float *A = xf[k];
            float *D = xf[n];
            for (int r = 0; r < 3; ++r)
                for (int col = 0; col < 3; ++col)
                    D[r * 3 + col] = A[r * 3 + 0] * M[col] + A[r * 3 + 1] * M[3 + col] + A[r * 3 + 2] * M[6 + col];
            for (int col = 0; col < 3; ++col)
                D[9 + col] = A[9] * M[col] + A[10] * M[3 + col] + A[11] * M[6 + col] + M[9 + col];
            node[n] = to; depth[n++] = depth[k] + 1;
        }
    }
    return 0;
}

// Enemy pose through 0x642ed0 (__thiscall on C+0x1e: [ebp+8] room -> +0x60 = C+0x7e, [ebp+0xc] pos -> +0x54 = C+0x72,
// [ebp+0x10] rot 3x3 -> +0x30 = C+0x4e, then dirty flags +0xb0/+0x88 and the listeners 0x64bfc0; capstone 0x642ed0..0x642f3c
// and the Ghidra body agree). Unlike 0x6973a0 it neither lifts by the half-extent nor relinks the room: same room only.
static void set_pose_rot(Ctx *c, uint32_t ch, uint32_t room, const float pos[3], const float rot[9]) {
    memcpy(c->mem + SCRATCH, pos, 12);
    memcpy(c->mem + SCRATCH + 12, rot, 36);
    call(c, 0x642ed0, ch + 0x1e, 3, (uint32_t[]){room, SCRATCH, SCRATCH + 12});
}

static void set_pose(Ctx *c, uint32_t ch, uint32_t room, const float pos[3], float yaw) {
    float s = sinf(yaw), co = cosf(yaw);
    const float rot[9] = {co, 0, -s, 0, 1, 0, s, 0, co};
    set_pose_rot(c, ch, room, pos, rot);
}

static float wrap_angle(float a) { return atan2f(sinf(a), cosf(a)); }

// yaw/pitch deltas are radians per frame, read back unscaled by slots 23/24 (rea/map/look_move.md, player.md I+0x19/+0x1d):
// a gain below 1 closes the error without overshoot, `lim` bounds one frame's turn.
static float aim(Ctx *c, uint32_t ch, float yaw, float pitch, float gain, float lim) {
    float err = yaw - atan2f(ldf(c, ch + 0x66), ldf(c, ch + 0x6e));
    err = atan2f(sinf(err), cosf(err));
    yaw_delta = fmaxf(-lim, fminf(lim, gain * err));
    uint32_t view = get(c, ch + 0x498); // 0x6916d0
    pitch_delta = view ? fmaxf(-lim, fminf(lim, gain * (pitch - ldf(c, view + 0x20)))) : 0;
    return fabsf(err);
}

static void read_peer(void) {
    uint32_t seq = __atomic_load_n(&box.rx_seq, __ATOMIC_ACQUIRE);
    if (!seq || (seq & 1) || seq == rx_seen) return;
    enum { RX_OFF = offsetof(CoopBox, rx_session), RX_LEN = sizeof(CoopBox) - RX_OFF };
    uint8_t snap[RX_LEN];
    memcpy(snap, (const uint8_t *)&box + RX_OFF, RX_LEN);
    __atomic_thread_fence(__ATOMIC_ACQUIRE);
    if (__atomic_load_n(&box.rx_seq, __ATOMIC_RELAXED) != seq) return;
    rx_seen = seq;
    memcpy((uint8_t *)&rx + RX_OFF, snap, RX_LEN);
}

static float input_float(Ctx *c, uint32_t input, unsigned slot) {
    call(c, get(c, get(c, input) + 4 * slot), input, 0, NULL);
    if (c->halt || c->skipped) return 0;
    float out = (float)*fr(c, 0);
    fpop(c);
    return out;
}

// Collect unseen events from rx.rx_evts in ascending seq order and advance evt_rx_seen.
static unsigned drain_rx_events(CoopEvent out[COOP_MAX_EVTS]) {
    unsigned n = 0;
    for (unsigned i = 0; i < COOP_MAX_EVTS; ++i) {
        CoopEvent e = rx.rx_evts[i];
        if (!e.seq || e.seq <= evt_rx_seen || !e.kind) continue;
        unsigned j = n++;
        while (j > 0 && out[j - 1].seq > e.seq) { out[j] = out[j - 1]; --j; }
        out[j] = e;
    }
    if (n) evt_rx_seen = out[n - 1].seq;
    return n;
}

// Exact PlayerCamera View matrix for the page's markers (web/coop.js partner, web/hint.js stuck hint), in every role, Solo
// included: e2_d3d8 leaves D3DTS_VIEW = I. GM+0x1074 -> +0x30 rot3x3, +0x54 pos, +0x60 room (rea/map/player.md). Returns the
// camera's room (the frame of the view), or `own` when the camera has none.
static uint32_t cam_view(Ctx *c, uint32_t gm, uint32_t own) {
    static float prev_R[9], prev_cp[3];
    static int prev_ok;
    uint32_t cam = gm ? get(c, gm + 0x1074) : 0, cam_room = own;
    if (!span_ok(c, cam, 0x90)) return cam_room;
    float R[9], cp[3];
    memcpy(R, c->mem + cam + 0x30, sizeof R);
    memcpy(cp, c->mem + cam + 0x54, sizeof cp);
    uint32_t cr = get(c, cam + 0x60);
    if (span_ok(c, cr, 16) && get(c, cr + 8)) cam_room = cr;
    if (finite_vec(R, 9, 1.05f) && finite_vec(cp, 3, 1e5f)) {
        if (!prev_ok || memcmp(R, prev_R, sizeof R) != 0 || memcmp(cp, prev_cp, sizeof cp) != 0) {
            memcpy(prev_R, R, sizeof R);
            memcpy(prev_cp, cp, sizeof cp);
            prev_ok = 1;
            float V[16] = {
                R[0], R[3], R[6], 0,
                R[1], R[4], R[7], 0,
                R[2], R[5], R[8], 0,
                -(cp[0] * R[0] + cp[1] * R[1] + cp[2] * R[2]),
                -(cp[0] * R[3] + cp[1] * R[4] + cp[2] * R[5]),
                -(cp[0] * R[6] + cp[1] * R[7] + cp[2] * R[8]),
                1.f,
            };
            coop_cam_set_view(V);
        }
    }
    return cam_room;
}

// End the join hold: give `live` (the current local Max, 0 when it is gone or another level's) its own C+0x456 back.
// Every way out of the hold goes here (gate lifted, level change, !ready, co-op off), or the Max stays invulnerable in Solo.
static void hold_release(Ctx *c, uint32_t live) {
    if (hold_ch && hold_ch == live && span_ok(c, live, CH_SPAN)) c->mem[live + 0x456] = hold_saved;
    hold_ch = 0;
}

void coop_poll(Ctx *c) {
    static int initialized;
    if (!initialized) {
        initialized = 1;
        mobile_budget = (getenv("RN_COMPACT") && atoi(getenv("RN_COMPACT"))) ||
                        (getenv("RN_LOWMEM") && atoi(getenv("RN_LOWMEM")));
        const char *mode = getenv("RN_COOP");
        if (mode && !box.role)
            __atomic_store_n(&box.role, !strcmp(mode, "local") ? LOCAL : !strcmp(mode, "host") ? HOST :
                             !strcmp(mode, "client") ? CLIENT : 0, __ATOMIC_RELEASE);
    }
    menu_bridge_tick(c);
    files_prefetch_poll();    // the page's level requests (host/files.c), on this thread in every role, Solo included
    uint32_t role = __atomic_load_n(&box.role, __ATOMIC_ACQUIRE);
    if (!role || role > LOCAL) {
        btns = pressed = 0;
        axes[0] = axes[1] = yaw_delta = pitch_delta = 0;
        box.state = tx.state = COOP_OFF; // one aligned word; JS shows it only as the HUD state
        coop_revive_off(c);   // co-op went off: the local input and health floor are the player's again (no-op when untracked)
        if (hold_ch) {        // and its C+0x456, if co-op went off behind the join gate: only on the same level's live Max
            uint32_t msh = get(c, 0x8a6338 + 0xc8), gmh = get(c, msh + 0x80);
            uint32_t pwh = span_ok(c, gmh, GM_SPAN) ? get(c, gmh + 0x1080) : 0;
            hold_release(c, pwh && pwh == player_wrapper ? get(c, pwh + 8) : 0);
        }
        if (hud.valid) hud_publish(0, NULL, 0);
        if (!c->halt && !c->skipped) {   // Solo: the view for web/hint.js (at most once per game frame)
            uint32_t m1, f1, fr1; int up1 = 0, ct1 = 0; const char *lv1 = "";
            gamestate_view(&m1, &f1, &up1, &ct1, &lv1, &fr1);
            if (fr1 != last_frame) {
                last_frame = fr1;
                uint32_t ms1 = get(c, 0x8a6338 + 0xc8), gm1 = get(c, ms1 + 0x80);
                if (up1 && span_ok(c, gm1, GM_SPAN)) cam_view(c, gm1, 0);
            }
        }
        // Clean mid-level drop-out back to Solo: restore any client-frozen enemy AI, retarget enemies off P2, and park P2 once.
        if (client_froze_ai || p2 || last_session) {
            uint32_t ms = get(c, 0x8a6338 + 0xc8), gm = get(c, ms + 0x80);
            uint32_t m0, f0, fr0; int up0 = 0, ct0 = 0; const char *lv0 = "";
            gamestate_view(&m0, &f0, &up0, &ct0, &lv0, &fr0);
            int same_level = span_ok(c, gm, GM_SPAN) && up0 && player_wrapper && get(c, gm + 0x1080) == player_wrapper;
            if (!same_level) {
                p2 = 0;
                player_wrapper = 0;
                client_froze_ai = 0;
                p2_parked = 0;
                memset(trk, 0, sizeof trk);
            } else {
                uint32_t ch0 = get(c, player_wrapper + 8);
                if (client_froze_ai || (p2 && !p2_parked)) {
                    uint32_t s = get(c, gm + 0x24c), e = get(c, gm + 0x250);
                    for (uint32_t p = s; e >= s && e - s <= 16384 && p < e; p += 4) {
                        uint32_t ai = get(c, p), enemy = get(c, ai + 0x533);
                        if (!span_ok(c, ai, AI_SPAN) || !span_ok(c, enemy, CH_SPAN)) continue;
                        if (client_froze_ai) {
                            Track *t = track(enemy, last_frame);
                            if (t) enemy_freeze(c, ai, enemy, 0, t);
                        }
                        if (p2 && ch0 && span_ok(c, ch0, CH_SPAN) && get(c, ai + 0x52f) == p2) {
                            call(c, 0x4f1eb0, ai + 0x157, 1, &ch0); // 0x4ff340 returns AP+0x157; retarget enemy back to P1
                        }
                    }
                    if (client_froze_ai) {
                        client_froze_ai = 0;
                        memset(trk, 0, sizeof trk);
                    }
                }
                if (p2 && !p2_parked && span_ok(c, p2, CH_SPAN)) {
                    c->mem[p2 + 0x22c] = 0; // C_EnableDOCollisions 0x69b9d0
                    c->mem[p2 + 0x22d] = 0; // projectile collisions 0x69b9b0
                    c->mem[p2 + 0x454] = 1; // keep parked puppet immortal
                    // Never write p2+0x76 = -500 here: parking below the world pulses GM+0xb4=2 (loading screen loop, e61a90d).
                    p2_parked = 1;
                }
            }
            if (last_session) {
                last_session = 0;
                reset_session_state();
            }
        }
        return;
    }
    if (c->halt || c->skipped) return;

    uint32_t frame, mode, fade;
    int ready, control, peer_synced = 0;
    const char *level;
    gamestate_view(&mode, &fade, &ready, &control, &level, &frame);
    if (frame == last_frame) return;
    last_frame = frame;

    uint32_t session_id = __atomic_load_n(&box.session_id, __ATOMIC_ACQUIRE);
    if (session_id != last_session) {
        last_session = session_id;
        reset_session_state();
        prev_p1_room = 0;
        // a new host or lobby behind the join gate (box.connected 2), even on this chapter: arrive next to the partner;
        // never on a mid-play reconnect of the relay
        if (role == CLIENT && __atomic_load_n(&box.connected, __ATOMIC_ACQUIRE) == 2) arrive_pending = 1;
    }

    uint32_t ms = get(c, 0x8a6338 + 0xc8), gm = get(c, ms + 0x80);
    if (!span_ok(c, gm, GM_SPAN)) gm = 0;
    uint32_t wrapper = gm ? get(c, gm + 0x1080) : 0, ch = get(c, wrapper + 8), world = gm ? get(c, gm + 0x1074) : 0;
    if (!span_ok(c, ch, CH_SPAN)) ch = 0;
    int new_level = player_wrapper != wrapper || scene != world;
    if (new_level) arrive_pending = 1;
    if (new_level || !ready) {
        hold_release(c, new_level ? 0 : ch); // a new level's Max may reuse the old address: never write the old byte into it
        p2 = 0;
        player_wrapper = wrapper;
        scene = world;
        btns = pressed = 0;
        memset(axes, 0, sizeof axes);
        yaw_delta = pitch_delta = 0;
        moved = shot_counter = client_froze_ai = 0;
        age = last_revive = 0;
        trail_n = 0;
        scan_n = sweep_at = 0;
        memset(dead_tab, 0, sizeof dead_tab);
        memset(trk, 0, sizeof trk);
        reset_session_state();
        prev_p1_room = 0;
    }

    // Build the whole frame in tx; publish_tx (end of function) is the only writer of box's TX block.
    tx.frame = frame;
    tx.mode = mode;
    tx.flags = ready && ch ? COOP_F_READY : 0;
    tx.state = COOP_WAITING;
    tx.enemy_count = 0;
    snprintf(tx.level, sizeof tx.level, "%s", level);
    if (!ready || !ch || !gm) {
        tx.p1_btns = 0;
        memset(tx.p1_axes, 0, sizeof tx.p1_axes);
        tx.bt_scale = 1;
        tx.bt_meter = 0;
        goto publish;
    }

    if (role != LOCAL) read_peer();
    // box.connected: 0 no link, 1 linked, 2 linked and the joining page still holds its join gate (web/index.html): the arrival below waits
    // for the player to really enter play, so they stand next to where the partner is then, not where it was when the world came up.
    uint32_t link = __atomic_load_n(&box.connected, __ATOMIC_ACQUIRE);
    int connected = link != 0, join_hold = link == 2;
    // Behind the join gate the player is not playing yet and takes no damage (C+0x456, C_SetInvulnerable 0x69a840: the health
    // write is skipped). part2_level3 two-peer run 2026-12-07: a joiner waiting at the level start burned down to .1 before JOIN.
    if (role == CLIENT && join_hold) {
        if (hold_ch != ch) { hold_release(c, ch); hold_ch = ch; hold_saved = c->mem[ch + 0x456]; }
        c->mem[ch + 0x456] = 1;
    } else {
        hold_release(c, ch);
    }
    peer_synced = role == LOCAL ||
        (connected && rx.rx_session == session_id && (rx.rx_flags & COOP_F_READY) &&
         rx.rx_level[0] && !strcmp(level, rx.rx_level));

    if (role == CLIENT && peer_synced && mode == 3) follow_difficulty(c, gm, ch, rx.peer_difficulty);
    if (!p2 && mode == 3 && fade == 1 && control && peer_synced && allow_coop_level(level))
        p2 = spawn(c, gm, p2_owner = ch);
    if (c->halt || c->skipped) goto publish;

    // Arrival: a client joining a game in progress stands next to the partner, once per level object. Same gate as spawn().
    if (role != CLIENT) arrive_pending = 0;
    else if (arrive_pending && !join_hold && p2 && mode == 3 && fade == 1 && control && peer_synced) {
        arrive_pending = 0;
        float mine[3];
        memcpy(mine, c->mem + ch + 0x72, 12); /* 0x72 world pos */
        if (room_number(c, get(c, ch + 0x7e)) != rx.peer_room || distance2(mine, rx.peer_pos) > 9.f) stand_at_partner(c, gm, ch);
        if (c->halt || c->skipped) goto publish;
    }

    // Drain inbound reliable events for this session/level only when peer_synced.
    CoopEvent in_evts[COOP_MAX_EVTS];
    unsigned in_evt_count = (role != LOCAL && peer_synced && mode == 3) ? drain_rx_events(in_evts) : 0;

    // Apply Host -> Client player damage events to Client's local Max.
    if (role == CLIENT && in_evt_count) {
        float cur_hp = ldf(c, ch + 0x2b3);
        float total_dmg = 0;
        for (unsigned i = 0; i < in_evt_count; ++i)
            if (in_evts[i].kind == EVT_PEER_DMG && isfinite(in_evts[i].value) && in_evts[i].value > 0)
                total_dmg += fminf(in_evts[i].value, 100.f);
        if (total_dmg > 0 && cur_hp > 0) // .1 = the downed floor (0x6960b5): going down is coop_revive_tick's call, dying never the wire's
            health_set(c, ch, fmaxf(.1f, cur_hp - total_dmg));
        if (c->halt || c->skipped) goto publish;
    }

    float pos[3] = {0};
    memcpy(tx.p1_pos, c->mem + ch + 0x72, 12);
    memcpy(tx.p1_rot, c->mem + ch + 0x4e, 36);
    float rdt = ldf(c, gm + 0x67); /* gm+0x67 real dt */
    {
        uint32_t own = get(c, ch + 0x7e);
        float v[3] = {0};
        if (own && own == prev_p1_room && rdt > .001f && rdt < .25f && distance2_3d(tx.p1_pos, prev_p1_pos) < 2.25f) {
            for (int i = 0; i < 3; ++i) v[i] = (tx.p1_pos[i] - prev_p1_pos[i]) / rdt;
            float h = sqrtf(v[0] * v[0] + v[2] * v[2]);
            if (h > 12.f) { v[0] *= 12.f / h; v[2] *= 12.f / h; }
            for (int i = 0; i < 3; ++i) v[i] = .5f * (v[i] + prev_p1_vel[i]); // one-frame jitter filter
        } else if (own && own == prev_p1_room) {
            memcpy(v, c->mem + ch + 0x41e, 12); // C+0x41e: engine velocity (0 while walking, set in jumps and dodges)
            if (!finite_vec(v, 3, 100)) memset(v, 0, sizeof v);
        }
        memcpy(tx.p1_vel, v, 12);
        memcpy(prev_p1_vel, v, 12);
        memcpy(prev_p1_pos, tx.p1_pos, 12);
        prev_p1_room = own;
    }
    tx.p1_hp = ldf(c, ch + 0x2b3);
    tx.p1_weapon = (int32_t)get(c, ch + 0x2a9);
    tx.p1_presence = c->mem[ch + CH_SHOOTDODGE];
    uint32_t dif = difficulty(c, gm);
    tx.p1_difficulty = dif ? (int32_t)(get(c, dif + 0xf9) << 16 | (get(c, dif + 0xf5) & 0xffff)) : -1;
    tx.p1_room = room_number(c, get(c, ch + 0x7e));
    uint32_t view = get(c, ch + 0x498);
    tx.p1_pitch = view ? ldf(c, view + 0x20) : 0;
    if (c->mem[ch + 0x235]) tx.flags |= COOP_F_DEAD;

    uint32_t start = get(c, gm + 0x24c), end = get(c, gm + 0x250);
    uint32_t nearest = 0;
    uint32_t retarget_cadence = mobile_budget ? 20u : 15u;
    uint32_t max_wire_en = mobile_budget ? 16u : COOP_MAX_ENEMIES;
    float wake_dist2 = mobile_budget ? 64.f : 100.f;
    int retarget = frame - last_retarget >= retarget_cadence;
    if (retarget) last_retarget = frame;
    float near_dist = INFINITY, target_pos[3] = {0};
    if (p2) memcpy(pos, c->mem + p2 + 0x72, sizeof pos);
    uint32_t p2_room = p2 ? get(c, p2 + 0x7e) : 0;
    uint32_t p1_room = get(c, ch + 0x7e);
    float p2_hp = p2 ? ldf(c, p2 + 0x2b3) : 0;

    int client_sync = role == CLIENT && peer_synced && mode == 3;
    int unfreeze_now = role == CLIENT && !peer_synced && client_froze_ai;
    scan_n = 0;
    // Process ALL enemies in the AI list; the wire set is chosen after the scan (select_wire).
    for (uint32_t p = start; end >= start && end - start <= 16384 && p < end; p += 4) {
        uint32_t ai = get(c, p), enemy = get(c, ai + 0x533);
        if (!span_ok(c, ai, AI_SPAN) || !span_ok(c, enemy, CH_SPAN)) continue;
        uint32_t id = enemy_id(c, enemy);
        uint32_t room = get(c, enemy + 0x7e);
        float en_pos[3];
        memcpy(en_pos, c->mem + enemy + 0x72, 12);
        float en_hp = ldf(c, enemy + 0x2b3);
        uint32_t en_flags = c->mem[enemy + 0x235] ? 1u : 0u;
        uint32_t ws = get(c, get(c, enemy + 0x398) + 0xc);
        if (ws && get(c, ws + 0x1c3) - 1u < 3u) en_flags |= 2u;  // 0x758400 SHOOT variants

        if (unfreeze_now) {
            Track *t = track(enemy, frame);
            if (t) enemy_freeze(c, ai, enemy, 0, t);
            continue;
        }

        if (client_sync) {
            Track *t = track(enemy, frame);
            CoopEnemy *from = NULL;
            for (uint32_t i = 0; id && i < rx.rx_en_count && i < COOP_MAX_ENEMIES; ++i)
                if (rx.rx_en[i].id == id) { from = &rx.rx_en[i]; break; }
            if (t && from) t->seen = frame;
            int described = t && frame - t->seen < RELEASE_FRAMES;
            if (t) enemy_freeze(c, ai, enemy, described, t);
            client_froze_ai = 1;
            if (!from) continue;
            uint32_t dest = find_room(c, gm, from->room);
            int host_dead = (from->flags & 1) || (isfinite(from->hp) && from->hp <= 0);
            if (t) { // host's SHOOT state (0x758400 variants) rising edge; replaying 0x758400 here would fire a real round
                uint8_t firing = (from->flags & 2) != 0;
                if (firing && !t->fire_prev) ++hud_fire;
                t->fire_prev = firing;
            }
            int pose_ok = dest && finite_vec(from->pos, 3, 10000) && isfinite(from->yaw);
            if (pose_ok && t && !host_dead && !c->mem[enemy + 0x235]) {
                // Living: a fresh host sample updates target and velocity; every frame the enemy closes on target + vel * age.
                if (!t->has_pose || dest != t->target_room || distance2_3d(from->pos, t->target_pos) > 1e-6f ||
                    fabsf(from->yaw - t->target_yaw) > 1e-4f) {
                    int cont = t->has_pose && dest == t->target_room && distance2_3d(t->target_pos, from->pos) <= 4.f;
                    float dt_s = fminf(.35f, fmaxf(.015f, (float)(frame - t->sample_frame) * fmaxf(rdt, 1.f / 60)));
                    for (int k = 0; k < 3; ++k) t->vel[k] = cont ? (from->pos[k] - t->target_pos[k]) / dt_s : 0;
                    float sp = sqrtf(t->vel[0] * t->vel[0] + t->vel[1] * t->vel[1] + t->vel[2] * t->vel[2]);
                    if (sp > 10.f) for (int k = 0; k < 3; ++k) t->vel[k] *= 10.f / sp;
                    memcpy(t->target_pos, from->pos, 12);
                    t->target_yaw = from->yaw;
                    t->target_room = dest;
                    t->sample_frame = frame;
                }
                if (dest != room || !t->has_pose || distance2_3d(en_pos, t->target_pos) > 4.f) {
                    float s = sinf(t->target_yaw), co = cosf(t->target_yaw);
                    const float rot[9] = {co, 0, -s, 0, 1, 0, s, 0, co};
                    teleport(c, enemy, dest, t->target_pos, rot);
                    stf(c, enemy + 0x76, t->target_pos[1]); /* 0x76 world y: undo 0x6973a0's lift, as for P2 */
                    t->cur_yaw = t->target_yaw;
                    t->has_pose = 1;
                    ++hud_snaps;
                } else {
                    float age_s = (float)(frame - t->sample_frame) * fmaxf(rdt, 1.f / 60), pred[3], next[3], d2 = 0;
                    if (age_s > .2f) memset(t->vel, 0, sizeof t->vel); // no fresh sample: the host's enemy stopped
                    float alpha = fminf(.65f, fmaxf(.15f, 1.f - expf(-18.f * rdt)));
                    for (int k = 0; k < 3; ++k) {
                        pred[k] = t->target_pos[k] + t->vel[k] * fminf(age_s, .08f);
                        next[k] = en_pos[k] + alpha * (pred[k] - en_pos[k]);
                        d2 += (pred[k] - en_pos[k]) * (pred[k] - en_pos[k]);
                    }
                    float dy = wrap_angle(t->target_yaw - t->cur_yaw), step = 12.5f * fmaxf(rdt, 1.f / 60);
                    t->cur_yaw = wrap_angle(t->cur_yaw + fmaxf(-step, fminf(step, dy)));
                    if (d2 >= .002f * .002f || fabsf(dy) > 1e-4f) {
                        const float *wp = d2 >= .002f * .002f ? next : en_pos;
                        set_pose(c, enemy, room, wp, t->cur_yaw);
                        stf(c, enemy + 0x76, wp[1]); /* keep world y aligned for audio/LOS consumers */
                        ++hud_smooth;
                    }
                }
                if (c->halt || c->skipped) goto publish;
            } else if (pose_ok && (dest != room || distance2(en_pos, from->pos) > .04f)) {
                // Dead (or untracked): the corpse follows the host's as before.
                float s = sinf(from->yaw), co = cosf(from->yaw);
                const float rot[9] = {co, 0, -s, 0, 1, 0, s, 0, co};
                teleport(c, enemy, dest, from->pos, rot);
                stf(c, enemy + 0x76, from->pos[1]); /* 0x76 world y: undo 0x6973a0's lift, as for P2 */
            }
            if (c->mem[enemy + 0x235]) {
                // Already dead here (a released enemy the client killed): never resurrect a corpse with a health write.
            } else if (host_dead) {
                c->mem[enemy + 0x454] = 0; // drop immortality so death executes once cleanly
                health_set(c, enemy, 0);
            } else if (isfinite(from->hp) && fabsf(en_hp - from->hp) > .01f) {
                health_set(c, enemy, fmaxf(from->hp, .1f));
            }
            continue;
        }

        if (role == HOST && peer_synced && mode == 3 && id && in_evt_count) {
            float dmg_sum = 0;
            for (unsigned i = 0; i < in_evt_count; ++i)
                if (in_evts[i].kind == EVT_ENEMY_DMG && in_evts[i].target_id == id &&
                    isfinite(in_evts[i].value) && in_evts[i].value > 0)
                    dmg_sum += fminf(in_evts[i].value, 100.f);
            if (dmg_sum > 0 && !(en_flags & 1)) {
                health_set(c, enemy, fmaxf(0.f, en_hp - dmg_sum));
                if (ldf(c, enemy + 0x2b3) < en_hp) ++hits;
                en_hp = ldf(c, enemy + 0x2b3);
                if (c->mem[enemy + 0x235]) en_flags |= 1u;
            }
        }

        if (role != CLIENT && id && scan_n < SCAN_MAX) {
            CoopEnemy *en = &scan_en[scan_n];
            en->id = id;
            memcpy(en->pos, en_pos, 12);
            en->yaw = atan2f(ldf(c, enemy + 0x66), ldf(c, enemy + 0x6e));
            en->hp = en_hp;
            en->flags = en_flags;
            en->room = room_number(c, room);
            float dx = en_pos[0] - tx.p1_pos[0], dy = en_pos[1] - tx.p1_pos[1], dz = en_pos[2] - tx.p1_pos[2];
            scan_d2[scan_n] = dx * dx + dy * dy + dz * dz;
            if (p2) {
                dx = en_pos[0] - pos[0], dy = en_pos[1] - pos[1], dz = en_pos[2] - pos[2];
                scan_d2[scan_n] = fminf(scan_d2[scan_n], dx * dx + dy * dy + dz * dz);
            }
            scan_died[scan_n] = (en_flags & 1) ? dead_since(id, frame) : 0;
            ++scan_n;
        }

        if (role == CLIENT || !p2 || (en_flags & 1) || !room) continue;
        float d = peer_synced && p2_hp > 0 && room == p2_room ? distance2(pos, en_pos) : INFINITY;
        if (d < near_dist && !c->mem[enemy + 0x454] && !c->mem[enemy + 0x456]) {
            nearest = enemy;
            near_dist = d;
            memcpy(target_pos, en_pos, sizeof target_pos);
        }
        if (retarget) {
            float p1_dist = room == p1_room && tx.p1_hp > 0 ? distance2(tx.p1_pos, en_pos) : INFINITY;
            uint32_t target = 0;
            if (p1_dist < d) target = ch;
            else if (isfinite(d)) target = p2;
            else if (tx.p1_hp > 0) target = ch;
            else if (peer_synced && p2_hp > 0) target = p2;
            if (d < wake_dist2) c->mem[enemy + 0x21c] = 1;
            // Never write NULL target (0x642d40 derefs target+0x60).
            if (target && get(c, ai + 0x52f) != target) {
                call(c, 0x4f1eb0, ai + 0x157, 1, &target); // 0x4ff340 returns AP+0x157
                if (target == p2 && ++retargets == 1)
                    rn_log("COOP_PROOF retarget ai=%08x enemy=%08x target=%08x", ai, enemy, p2);
            }
        }
    }
    if (unfreeze_now) {
        client_froze_ai = 0;
        memset(trk, 0, sizeof trk); // every tracked enemy got its own bytes back; tracking restarts at the next sync
    }
    if (role != CLIENT) select_wire(max_wire_en, mobile_budget ? 4u : 8u, frame);

    if (mode == 3 && control) {
        uint32_t input = gm + 0x258; // 0x452120 player input, uses user's bindings
        static const unsigned slots[] = {2, 8, 7, 20, 13, 6};
        static const uint32_t masks[] = {FIRE, CROUCH, JUMP, USE, DODGE, RELOAD};
        tx.p1_btns = 0;
        for (unsigned i = 0; i < sizeof slots / sizeof slots[0]; ++i)
            if (call(c, get(c, get(c, input) + 4 * slots[i]), input, 0, NULL) & 0xff)
                tx.p1_btns |= masks[i];
        tx.p1_axes[0] = input_float(c, input, 0);
        tx.p1_axes[1] = input_float(c, input, 1);
        int dodge_modifier = (call(c, 0x4cea50, input, 0, NULL) & 0xff) != 0;
        if (dodge_modifier && (fabsf(tx.p1_axes[0]) > .5f || fabsf(tx.p1_axes[1]) > .5f))
            tx.p1_btns |= DODGE; // 0x44cc76: modifier + movement enters shoot-dodge, even when DODGE has no binding.
        // 0x4cea60 = slow-motion pressed (NOT 0x4cea50 shoot-dodge modifier).
        int bt_now = (call(c, 0x4cea60, input, 0, NULL) & 0xff) != 0;
        if (bt_now) tx.p1_btns |= BT;
        if (role == CLIENT && peer_synced && bt_now && !bt_pressed_prev) {
            emit_event(EVT_BT_TOGGLE, 0, 1.f);
            bt_hold_until = frame + BT_HOLD; // the native press already toggled BT here; the host's answer is 1 RTT away
        }
        bt_pressed_prev = bt_now;
    } else {
        tx.p1_btns = 0;
        memset(tx.p1_axes, 0, sizeof tx.p1_axes);
        bt_pressed_prev = 0;
    }

    if (p2 && mode == 3) {
        c->mem[p2 + 0x21c] = 1;
        uint32_t before = btns;
        btns = 0;
        axes[0] = axes[1] = yaw_delta = pitch_delta = 0;
        if (role == LOCAL) {
            age += ldf(c, gm + 0x67); // real dt
            float error = 0;
            if (nearest) {
                float x = target_pos[0] - pos[0], z = target_pos[2] - pos[2];
                error = aim(c, p2, atan2f(x, z), atan2f(pos[1] - target_pos[1] + .15f, fmaxf(.3f, sqrtf(near_dist))), .35f, .12f);
                axes[0] = near_dist > 9 && error < .8f ? 1.f : 0.f;
            } else {
                axes[0] = 1;
            }
            if (error < .25f && ((unsigned)(age * 4) & 1)) btns |= FIRE;
            uint32_t ws = get(c, get(c, p2 + 0x398) + 0xc);
            if (ws && !get(c, ws + 0x1cb)) btns |= RELOAD;
            int dead = c->mem[p2 + 0x235] != 0;
            if ((dead && age - last_revive > 1) || (!revives && age >= 5)) {
                int synthetic = !dead;
                if (synthetic) health_set(c, p2, 0);
                if (c->mem[p2 + 0x235]) {
                    health_set(c, p2, 100);
                    if (!c->mem[p2 + 0x235] && ldf(c, p2 + 0x2b3) > 0) {
                        ++revives;
                        last_revive = age;
                        if (give_weapon(c, p2, 3)) call(c, 0x687310, p2, 1, (uint32_t[]){3});
                        rn_log("COOP_PROOF revived p2=%08x hp=%.2f synthetic=%d", p2, ldf(c, p2 + 0x2b3), synthetic);
                    }
                }
            }
        } else if (peer_synced) {
            p2_parked = 0;
            c->mem[p2 + 0x22c] = 1; // partner active: restore dynamic + projectile collisions
            c->mem[p2 + 0x22d] = 1;
            if (finite_vec(rx.peer_axes, 2, 1)) memcpy(axes, rx.peer_axes, sizeof axes);
            btns = rx.peer_btns;
            coop_presence_apply(c, p2, rx.peer_weapon, rx.peer_presence);
            uint32_t dest = find_room(c, gm, rx.peer_room);
            if (dest && finite_vec(rx.peer_pos, 3, 10000) && finite_vec(rx.peer_rot, 9, 1.01f)) {
                // Net quality: P2 is simulated from the partner's axes, so it drifts from the partner's real position.
                // Past 2 m (or another room) snap with the teleport call; inside that, close 30% of the 3D gap per frame
                // outside a 6 cm deadband through 0x642ed0 (set_pose_rot: same room, no lift, sets the dirty flags and runs the
                // listeners a raw C+0x72 write skipped), keeping P2's own rotation C+0x4e: 0x6973a0 lifts the character by its
                // half-extent, so calling it every frame would climb. 3D, not 2D: on stairs, ledges and elevators the vertical
                // gap alone stayed under the deadband and froze P2's y. rx.peer_pos already leads x/z by the one-way delay
                // (web/coop.js lead()), so rx.peer_vel is not applied again here.
                float gap2 = distance2_3d(pos, rx.peer_pos);
                // 0x6973a0 (lines 70-85 of its Ghidra body) moves the character `lift` (0x658b50 radius + slack) along the
                // matrix up row before 0x691180 writes it, so a teleported P2 stood ~1 m above the partner and every later snap
                // stacked another lift (E2E: +1.02 m host, +1.97 m client). +0x76 is the same field the partner's y comes from: write it.
                if (p2_room != dest || gap2 > 4.f) {
                    teleport(c, p2, dest, rx.peer_pos, rx.peer_rot);
                    stf(c, p2 + 0x76, rx.peer_pos[1]); /* 0x76 world y */
                } else if (gap2 > .0036f) {
                    float next[3], rot[9];
                    for (int k = 0; k < 3; ++k) next[k] = pos[k] + .3f * (rx.peer_pos[k] - pos[k]);
                    memcpy(rot, c->mem + p2 + 0x4e, sizeof rot); /* 0x4e rotation 3x3 */
                    if (finite_vec(rot, 9, 1.01f)) set_pose_rot(c, p2, p2_room, next, rot);
                }
                if (c->halt || c->skipped) goto publish;
                if (isfinite(rx.peer_pitch))
                    aim(c, p2, atan2f(rx.peer_rot[6], rx.peer_rot[8]), fmaxf(-1.55f, fminf(1.55f, rx.peer_pitch)), .6f, .45f);
                ++rx_applied;
                const float *last = trail[(trail_n - 1) & 15];
                if (!trail_n || trail_room[(trail_n - 1) & 15] != rx.peer_room || distance2(last, rx.peer_pos) > .0625f) {
                    memcpy(trail[trail_n & 15], rx.peer_pos, 12);
                    trail_room[trail_n++ & 15] = rx.peer_room;
                }
            }
            // P2's life is the partner's report (rx.peer_hp = their own Max, max health 60 x mult, not P2's 100 x mult of
            // skin 0x32). Hold P2's retail floor (C+0x454: 0x6960b5 floors health at 0.1, damage_path.md) so a hit here can
            // never run P2's death (0x6963f0) ahead of the partner: the hit still crosses as EVT_PEER_DMG with its overkill,
            // and P2 dies here only when the partner reports COOP_F_DEAD while this Max is down too (both down, the retail
            // reload follows). P2 is a player character: its death alone sets GM+0xb4 = 2 (load slot) and takes a standing
            // Max back to the last save.
            int self_down = c->mem[ch + 0x235] || ldf(c, ch + 0x2b3) <= .1001f; /* 0x235 dead, 0x2b3 health */
            int peer_dead = (rx.rx_flags & COOP_F_DEAD) != 0 && self_down;
            c->mem[p2 + 0x454] = !peer_dead;
            if (isfinite(rx.peer_hp) && rx.peer_hp >= 0) {
                float want = peer_dead ? 0.f : fmaxf(rx.peer_hp, .1f);
                int was_dead = c->mem[p2 + 0x235] != 0;
                if (fabsf(want - p2_hp) > .01f && !(peer_dead && was_dead)) {
                    health_set(c, p2, want);
                    if (was_dead && !c->mem[p2 + 0x235] && want > 0) ++revives;
                }
            }
        } else {
            if (!p2_parked) {
                uint32_t s = get(c, gm + 0x24c), e = get(c, gm + 0x250);
                for (uint32_t p = s; e >= s && e - s <= 16384 && p < e; p += 4) {
                    uint32_t ai = get(c, p);
                    if (span_ok(c, ai, AI_SPAN) && get(c, ai + 0x52f) == p2)
                        call(c, 0x4f1eb0, ai + 0x157, 1, &ch); // 0x4ff340 returns AP+0x157
                }
                p2_parked = 1;
            }
            c->mem[p2 + 0x22c] = 0; // waiting for partner: park puppet out of collision and projectiles
            c->mem[p2 + 0x22d] = 0;
            c->mem[p2 + 0x454] = 1;
            // P2 stays drawn while parked: rea/map has no verified render/visibility flag on X_Character (searched player.md,
            // render.md, damage_path.md, coop.md, 2026-12-08), and hiding it by position is what broke below.
            // No per-frame world-y write (was stf(p2 + 0x76, -500) every frame, c5295a1): while it ran, the waiting peer's
            // GM+0xb4 pulsed 0->2->0 (load game) every ~150 ms and the game drew its loading screen (live trace 2026-12-07).
        }
        pressed = btns & ~before;
        stf(c, INPUT_OBJECT + 0x21, -axes[1]);
        stf(c, INPUT_OBJECT + 0x25, 0);
        stf(c, INPUT_OBJECT + 0x29, axes[0]);
    }

    if (p2) {
        tx.flags |= COOP_F_P2;
        if (!moved && distance2(pos, origin) > .25f) {
            moved = 1;
            rn_log("COOP_PROOF moved p2=%08x distance=%.2f", p2, sqrtf(distance2(pos, origin)));
        }
        uint32_t ws = get(c, get(c, p2 + 0x398) + 0xc);
        int counter = ws ? (int)get(c, ws + 0x223) : 0;
        if (counter > shot_counter && counter - shot_counter < 100) {
            shots += (unsigned)(counter - shot_counter);
            if (role == LOCAL && shots <= 3) rn_log("COOP_PROOF fired p2=%08x rounds=%u", p2, shots);
        }
        shot_counter = counter;
    }

    if (role != LOCAL && peer_synced && mode == 3) {
        if (role == HOST) {
            for (unsigned i = 0; i < in_evt_count; ++i)
                if (in_evts[i].kind == EVT_BT_TOGGLE) call(c, 0x44ebb0, gm, 0, NULL); // 0x44ebb0: GM toggle Bullet Time
        } else if (role == CLIENT && isfinite(rx.rx_bt_meter) && rx.rx_bt_meter >= 0 && rx.rx_bt_meter <= 1) {
            int active = !!(rx.rx_flags & COOP_F_BT), local_bt = !!c->mem[gm + 0x12f4]; /* GM+0x12f4 BT on, +0x12f0 meter */
            if (active != bt_host_prev) { bt_host_prev = active; bt_retry_at = frame; } // host changed: retry a refused toggle now
            if (active == local_bt) {
                bt_hold_until = frame; // the host agrees: the press is settled
            } else if ((int32_t)(bt_hold_until - frame) <= 0 && (int32_t)(frame - bt_retry_at) >= 0) {
                if (active) stf(c, gm + 0x12f0, rx.rx_bt_meter);
                call(c, 0x44ebb0, gm, 0, NULL);
                if (!c->halt && !c->skipped && !!c->mem[gm + 0x12f4] != active) bt_retry_at = frame + BT_RETRY; // refused
            }
            stf(c, gm + 0x12f0, rx.rx_bt_meter);
        }
    }

    tx.bt_meter = ldf(c, gm + 0x12f0);
    tx.bt_scale = ldf(c, gm + 0x63);
    if (c->mem[gm + 0x12f4]) tx.flags |= COOP_F_BT;
    tx.state = peer_synced && mode == 3 ? (p2 ? COOP_ACTIVE : COOP_SYNCING) : COOP_WAITING;

publish:
    if (!c->halt && !c->skipped) {
        uint32_t own_room_id = ready && ch ? room_number(c, get(c, ch + 0x7e)) : 0;
        uint32_t revive_state = coop_revive_tick(c, gm, ch, ready && ch && p2 && role != LOCAL && peer_synced && mode == 3,   // coop_input_table is filled by spawn()
                                                  rx.rx_flags, rx.peer_hp, rx.peer_pos,
                                                  rx.peer_room, own_room_id, rx.peer_btns,
                                                  gm ? ldf(c, gm + 0x67) : 0); /* gm+0x67 real dt */
        if ((revive_state & 2u) && gm) {
            // Timed respawn: stand up where the partner is (a spot known to be walkable).
            stand_at_partner(c, gm, ch);
        }
        if (ready && ch) {
            tx.p1_hp = ldf(c, ch + 0x2b3);
            tx.flags &= ~(COOP_F_DEAD | COOP_F_DOWNED);
            if (c->mem[ch + 0x235]) tx.flags |= COOP_F_DEAD;
            if (revive_state & 1u) tx.flags |= COOP_F_DOWNED;
        }
    }
    memcpy(tx.tx_evts, local_tx_evts, sizeof tx.tx_evts);
    evt_pub_seq = evt_tx_seq;
    tx.stat_p2_ptr = p2;
    tx.stat_retargets = retargets;
    tx.stat_p2_shots = shots;
    tx.stat_p2_hits = hits;
    tx.stat_p2_revives = revives;
    tx.stat_rx_applied = rx_applied;
    {   // Partner marker + exact PlayerCamera View matrix (cam_view).
        uint32_t own = ready && ch && gm ? get(c, ch + 0x7e) : 0;
        uint32_t cam_room = cam_view(c, ready ? gm : 0, own);
        int synced = role == LOCAL ? p2 != 0 : peer_synced && mode == 3;
        float at[3] = {0}, at_own[3] = {0}, mine[3] = {0};
        int valid = 0, dist_ok = 0;
        if (own && synced && !c->halt && !c->skipped) {
            memcpy(mine, c->mem + ch + 0x72, 12);
            uint32_t src = role == LOCAL ? 0 : find_room(c, gm, rx.peer_room);
            uint32_t p2_room = p2 ? get(c, p2 + 0x7e) : 0;
            float raw[3] = {0};
            uint32_t raw_room = 0;
            if (p2 && p2_room) { memcpy(raw, c->mem + p2 + 0x72, 12); raw_room = p2_room; }
            else if (src && finite_vec(rx.peer_pos, 3, 10000)) { memcpy(raw, rx.peer_pos, 12); raw_room = src; }
            if (raw_room && finite_vec(raw, 3, 1e5f)) {
                valid = (raw_room == cam_room) ? (memcpy(at, raw, 12), 1)
                      : portal_map(c, gm, get(c, raw_room + 8), get(c, cam_room + 8), raw, at);
                if (cam_room == own) {
                    memcpy(at_own, at, 12);
                    dist_ok = valid;
                } else {
                    dist_ok = (raw_room == own) ? (memcpy(at_own, raw, 12), 1)
                            : portal_map(c, gm, get(c, raw_room + 8), get(c, own + 8), raw, at_own);
                }
            }
            valid = valid && finite_vec(at, 3, 1e5f);
            dist_ok = dist_ok && finite_vec(at_own, 3, 1e5f);
        }
        hud_publish(valid, at, dist_ok ? sqrtf(distance2_3d(mine, at_own)) : 0);
    }
    tx.stat_p2_hp = p2 ? ldf(c, p2 + 0x2b3) : 0;
    if (p2) memcpy(tx.stat_p2_pos, c->mem + p2 + 0x72, sizeof tx.stat_p2_pos);
    else memset(tx.stat_p2_pos, 0, sizeof tx.stat_p2_pos);
    publish_tx();
}
