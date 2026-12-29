// Native Max Payne menu bridge (Co-op + Cheats pages in virtual data/menu/menu.txt), persistent cheats, and real God Mode.
// Hooks MaxPayne_MenuMode virtuals (Ghidra + capstone verified, tools/recomp/patches.py HOST_FUNCS):
//   0x42c020 onKey            (F1 -> Cheats warning / Cheats)
//   0x42a500 onSelect         (custom item IDs 100..225; retail handles 2..6)
//   0x42a740 isEnabled        (custom item IDs 100..225; retail handles 5..10)
//   0x42b700 setToggle        (custom toggle IDs 10..29; retail handles 1..8)
//   0x42b7b0 getToggle        (custom toggle IDs 10..29; retail handles 1..8)
//   0x42bba0 isSubmenuEnabled (slot 37, custom submenu IDs 21/23; retail handles 0..5)
// Plus per-frame menu_bridge_tick() called from host/coop.c. The cheats have no keys: menu or launcher only.
#include <math.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include "rt.h"
#include "host.h"
#include "moment.h"
#include "menu_patch.inc"
#include "menulang.h"

void gamestate_view(uint32_t *mode, uint32_t *fade, int *level_up, int *control, const char **level, uint32_t *frame);
uint32_t jump_send_line(Ctx *c, const char *line);
void jump_chapter(Ctx *c, const char *level, const char *inv); /* host/jump.c */

enum {
    VK_F1 = 0x70,          /* free in the menu: 0x635680 maps only vk 8..0x6f */
    MODE_PAGE = 0x8e,      /* 0x6317d0 compares active page with its argument */
    MODE_ROOT = 0x92,      /* 0x631390 passes [this+0x92] to 0x6317d0 */
    LINE_TEXT = 0x04,      /* X_MenuLine +0x04: P_Text* (0x636710) */
    LINE_ID = 0x0c,        /* X_MenuLine / X_MenuPage +0x0c: ID (0x634080:400) */
    LINE_ENABLED = 0x10,   /* X_MenuLine +0x10: enabled byte read by 0x636bb0 / 0x636ac0 */
    LINE_TOOLTIP = 0x11,   /* X_MenuLine +0x11: std::rs toolTip (0x636710, vtable+0x38 = 0x753ca0) */
    PAGE_COUNT = 0x22,     /* X_MenuPage child count (0x634080) */
    PAGE_ITEMS = 0x26,     /* X_MenuLine** array (0x634080) */
    PAGE_FOCUS = 0x2e,     /* X_MenuPage +0x2e: focused child index */
    PAGE_HEAD = 0x32,      /* X_MenuPage +0x32: headline P_Text* (0x634080) */
    MODE_PITCH = 0xea,     /* line height, float (0x634080) */
    MODE_SCENE = 0x12e,    /* parent every menu P_Text attaches to (0x636710) */
    MODE_SMALL_FONT = 0x157, /* ToolTipFont of menu.txt (0x630d74) */
    MODE_TIP_TEXT = 0x15b, /* X_MenuModeBase +0x15b: shared bottom tooltip P_Text* (0x630d74) */
    VT_PAGE = 0x7d4a64u,   /* X_MenuPage vtable */
    VT_TOGGLE = 0x7d4c4cu, /* X_MenuToggle vtable (0x639030 never calls isEnabled 0x42a740; we write +0x10 directly) */
    VT_LOAD = 0x7d4cccu,   /* X_MenuLoad vtable (Load Game has id=0 in menu.txt; scan_page tags it PAGE_LOAD) */
    PAGE_SAVE = 5,         /* MENUID_SUBMENU_SAVE in retail menu.txt */
    PAGE_CHEATS = 6,
    PAGE_COOP = 20,
    PAGE_LOBBIES = 21,
    PAGE_CONFIRM = 22,
    PAGE_CHAPTERS = 23,
    PAGE_LOAD = 24,        /* synthetic submenu ID tagged on Load Game page in scan_page */
    PAGE_CHEATS_WARNING = 25,
    PAGE_HOST_OPTIONS = 26,
    ITEM_OPEN_CHEATS = 122,
    ITEM_ACCEPT_CHEATS = 123,
    ITEM_LANG = 124,
};

// The note beside "Co-op" (draw_note), in the menu's 640x480 units: gap after the word, drop that puts both on one baseline, grey.
#define NOTE_GAP  9.f
#define NOTE_DROP 5.5f
#define NOTE_GREY 190.f

#define MENU_BRIDGE_MAGIC 0x554E454Du
#define MENU_BRIDGE_VER   3u
#define MENU_MAX_LOBBIES  6u
#define MENU_CMD_RING     8u

enum {
    MCMD_NONE = 0,
    MCMD_INVITE = 1,
    MCMD_TOGGLE_ROOM = 2,
    MCMD_JOIN_CODE = 3,
    MCMD_JOIN_LOBBY = 4,
    MCMD_REFRESH_LOBBIES = 5,
    MCMD_JUMP_CHAPTER = 6,
    MCMD_CONFIRM_WAIT = 7,
    MCMD_TOGGLE = 8,
    MCMD_OPEN_LOBBIES = 9,
    MCMD_QUICK_JOIN = 10,    // Solo, ID 100: JS joins the first open public game, or opens one
    MCMD_KICK_PARTNER = 11,  // Host with a partner, ID 102: JS drops P2 and reopens the slot
    MCMD_LANG = 12,          // Options > Language, ID 124: JS opens the language picker
};

enum {
    CHEAT_GOD      = 1u << 0, // Toggle 10 / F3
    CHEAT_WEAPONS  = 1u << 1, // Toggle 11 / F4
    CHEAT_INF_AMMO = 1u << 2, // Toggle 12
    CHEAT_BT       = 1u << 3, // Toggle 13
    CHEAT_NOCLIP   = 1u << 4, // Toggle 14 / F6
};

// Shared JS <-> C block (Module._rn_menu_bridge()). Layout verified by _Static_assert and tools/check_coop.mjs.
// v2 uses an 8-entry SPSC command ring (cmd_head written by C, cmd_tail written by JS) so rapid clicks / F3+F4 never drop.
typedef struct {
    uint32_t magic, version, ui_gen, cmd_head;    // 0..15
    uint32_t cmd_tail;                            // 16
    uint32_t subs;                                // 20: 0/1 (Toggle 24, Options > Sound; JS keeps it in localStorage)
    uint32_t role;                                // 24: 0 = solo, 1 = host, 2 = client
    uint32_t peer_connected;                      // 28: 0/1
    uint32_t peer_ready;                          // 32: 0/1
    uint32_t local_ready;                         // 36: 0/1 (Toggle 21)
    uint32_t is_public;                           // 40: 0/1 (Toggle 20)
    uint32_t afk_kick;                            // 44: 0/1 (Toggle 22, default 1)
    uint32_t share_cheats;                        // 48: 0/1 (Toggle 23, default 0)
    uint32_t cheats_mask;                         // 52: local toggles 10..14
    uint32_t effective_cheats;                    // 56: active cheats on local player
    uint32_t lobby_count;                         // 60
    uint32_t cmd_type[MENU_CMD_RING];             // 64..95
    uint32_t cmd_arg[MENU_CMD_RING];              // 96..127
    uint32_t lobby_enabled[MENU_MAX_LOBBIES];     // 128..151
    char status_text[64];                         // 152..215 (ID 100 label)
    char action_text[32];                         // 216..247 (ID 101 label)
    char lobby_text[MENU_MAX_LOBBIES][64];        // 248..631 (IDs 110..115 labels)
    char status_tip[96];                          // 632..727 (ID 100 tooltip)
    char action_tip[96];                          // 728..823 (ID 101 tooltip)
    char chapter_tip[96];                         // 824..919 (ID 103 tooltip)
    char lobby_tip[MENU_MAX_LOBBIES][96];         // 920..1495 (IDs 110..115 tooltips)
    uint32_t online;                              // 1496: pages of the game open right now, this one included; 0 = unknown
} MenuBridge;

_Static_assert(offsetof(MenuBridge, magic) == 0 && offsetof(MenuBridge, version) == 4 &&
               offsetof(MenuBridge, ui_gen) == 8 && offsetof(MenuBridge, cmd_head) == 12 &&
               offsetof(MenuBridge, cmd_tail) == 16 && offsetof(MenuBridge, subs) == 20 && offsetof(MenuBridge, role) == 24 &&
               offsetof(MenuBridge, peer_connected) == 28 && offsetof(MenuBridge, peer_ready) == 32 &&
               offsetof(MenuBridge, local_ready) == 36 && offsetof(MenuBridge, is_public) == 40 &&
               offsetof(MenuBridge, afk_kick) == 44 && offsetof(MenuBridge, share_cheats) == 48 &&
               offsetof(MenuBridge, cheats_mask) == 52 && offsetof(MenuBridge, effective_cheats) == 56 &&
               offsetof(MenuBridge, lobby_count) == 60 && offsetof(MenuBridge, cmd_type) == 64 &&
               offsetof(MenuBridge, cmd_arg) == 96 && offsetof(MenuBridge, lobby_enabled) == 128 &&
               offsetof(MenuBridge, status_text) == 152 && offsetof(MenuBridge, action_text) == 216 &&
               offsetof(MenuBridge, lobby_text) == 248 && offsetof(MenuBridge, status_tip) == 632 &&
               offsetof(MenuBridge, action_tip) == 728 && offsetof(MenuBridge, chapter_tip) == 824 &&
               offsetof(MenuBridge, lobby_tip) == 920 && offsetof(MenuBridge, online) == 1496 && sizeof(MenuBridge) == 1500, "MenuBridge v3 layout");

static MenuBridge mb_box = {
    .magic = MENU_BRIDGE_MAGIC,
    .version = MENU_BRIDGE_VER,
    .afk_kick = 1u,
    .is_public = 1u,
    .status_text = "Quick Join",
    .action_text = "Host Game",
    .lobby_text = {"No Open Games", "", "", "", "", ""},
    .status_tip = "No open games - Opens a public one for you",
    .action_tip = "Open a public game for anyone to join",
    .chapter_tip = "Pick a chapter to play together",
};

uint32_t rn_menu_bridge(void) { return (uint32_t)(uintptr_t)&mb_box; }
uint32_t rn_subs_on(void) { return __atomic_load_n(&mb_box.subs, __ATOMIC_ACQUIRE); }   // host/dsound.c: name story cues for web/subs.js

int rn_personal_god(void) {
    return (__atomic_load_n(&mb_box.effective_cheats, __ATOMIC_ACQUIRE) & CHEAT_GOD) != 0;
}

static uint32_t g_menu_mode, g_root_page, g_coop_page, g_lobbies_page, g_confirm_page, g_cheats_page, g_chapters_page;
static uint32_t g_cheats_warning_page, g_options_page;
static int g_cheats_acknowledged;
static uint32_t g_load_page, g_save_page;
static uint32_t g_prev_chap_page, g_last_active_page, g_applied_ui_gen;
static uint64_t g_lobbies_poll_us;
static uint32_t g_note, g_note_page;     // the small text beside Root's "Co-op" line or the Co-op headline: P_Text*, page it is placed on
static char g_note_text[32], g_last_root_tip[96];   // tip "" = Root was rebuilt, reapply
static int g_pending_chapter = -1;
static uint32_t g_last_ch, g_last_eff, g_last_bt_frame;
static float g_god_last_hp;
static int g_has_last_abs;
static float g_last_abs_x, g_last_abs_y;

static uint32_t live_player(Ctx *c, uint32_t *out_gm);

static int in_mem(Ctx *c, uint32_t p, uint32_t n) { return p >= LOW && n <= c->memsz && p <= c->memsz - n; }

static void emit_cmd(uint32_t type, uint32_t arg) {
    uint32_t head = __atomic_load_n(&mb_box.cmd_head, __ATOMIC_RELAXED);
    uint32_t tail = __atomic_load_n(&mb_box.cmd_tail, __ATOMIC_ACQUIRE);
    if (head - tail >= MENU_CMD_RING) return; // ring full: never overwrite unread commands
    uint32_t slot = head & (MENU_CMD_RING - 1u);
    mb_box.cmd_type[slot] = type;
    mb_box.cmd_arg[slot] = arg;
    __atomic_store_n(&mb_box.cmd_head, head + 1u, __ATOMIC_RELEASE);
}

static uint32_t custom_enabled(uint32_t id) {
    uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
    uint32_t share = __atomic_load_n(&mb_box.share_cheats, __ATOMIC_ACQUIRE);
    if (id == 100) return 1;                                               // Solo: Quick Join (opens a game if none waits); room: Invite
    if (id == 101) return 1;                                               // Open This Game / Close Room / Leave Room
    if (id == 102) return role == 0 || (role == 1 && __atomic_load_n(&mb_box.peer_connected, __ATOMIC_ACQUIRE));   // Join by Code; a host with a partner: Kick Partner
    if (id == 103) return 1;                                               // Select Chapter: Host jumps, Client suggests + Ready
    if (id >= 110 && id < 110 + MENU_MAX_LOBBIES)
        return role == 0 && __atomic_load_n(&mb_box.lobby_enabled[id - 110], __ATOMIC_ACQUIRE) != 0;
    if (id == 116 || id == 120 || id == 121) return 1;                     // Refresh / Wait / Jump Anyway
    if (id >= 200 && id < 200 + MENU_CHAPTER_COUNT) return 1;              // Chapters: Host jumps, Client suggests + Ready
    if (id >= 10 && id <= 14) return !(role == 2 && share);                // Cheats locked when Host shares cheats
    if (id == 20 || id == 22 || id == 23) return role != 2;                // Public / AFK Kick / Share Cheats: Host or pre-host
    if (id == 21) return role == 2;                                        // Ready: Client P2 only
    return 1;
}

static void scan_page(Ctx *c, uint32_t page, int depth) {
    if (depth > 4 || !in_mem(c, page, 0x40)) return;
    uint32_t pid = ld(c, page + LINE_ID, 4);
    if (pid == PAGE_CHEATS) g_cheats_page = page;
    else if (pid == PAGE_CHEATS_WARNING) g_cheats_warning_page = page;
    else if (pid == PAGE_COOP) g_coop_page = page;
    else if (pid == PAGE_LOBBIES) g_lobbies_page = page;
    else if (pid == PAGE_CONFIRM) g_confirm_page = page;
    else if (pid == PAGE_CHAPTERS) g_chapters_page = page;
    else if (pid == PAGE_HOST_OPTIONS) g_options_page = page;

    uint32_t n = ld(c, page + PAGE_COUNT, 4), arr = ld(c, page + PAGE_ITEMS, 4);
    if (!n || n > 64 || !in_mem(c, arr, 4 * n)) return;
    for (uint32_t i = 0; i < n; i++) {
        uint32_t child = ld(c, arr + 4 * i, 4);
        if (!in_mem(c, child, 0x40)) continue;
        if (ld(c, child, 4) == VT_PAGE) {
            uint32_t cid = ld(c, child + LINE_ID, 4);
            if (pid == PAGE_COOP && cid == PAGE_CONFIRM && i + 1 == n) {
                g_confirm_page = child;
                st(c, page + PAGE_COUNT, n - 1, 4); // hide confirm page from Co-op's visible list; still openable via 0x6317d0
                continue;
            }
            if (pid == 0 && cid == PAGE_SAVE) {
                g_save_page = child;
            } else if (pid == 0 && (cid == 0 || cid == PAGE_LOAD)) {
                uint32_t cn = ld(c, child + PAGE_COUNT, 4), carr = ld(c, child + PAGE_ITEMS, 4);
                if (cn > 0 && cn <= 64 && in_mem(c, carr, 4 * cn)) {
                    uint32_t first = ld(c, carr, 4);
                    if (in_mem(c, first, 4) && ld(c, first, 4) == VT_LOAD) {
                        g_load_page = child;
                        if (cid == 0) st(c, child + LINE_ID, PAGE_LOAD, 4);
                    }
                }
            }
            scan_page(c, child, depth + 1);
        }
    }
    if (page == g_root_page && n >= 2 && g_cheats_page && g_cheats_warning_page &&
        ld(c, arr + 4 * (n - 2), 4) == g_cheats_page &&
        ld(c, arr + 4 * (n - 1), 4) == g_cheats_warning_page) {
        st(c, page + PAGE_COUNT, n - 2, 4); // hide the tail pages while retaining their native Back target
        // 0x634080 centred the column over all n lines: move it down the half of the two hidden ones, off the MAX PAYNE logo.
        for (uint32_t i = 0; i < n - 2; i++) {
            uint32_t line = ld(c, arr + 4 * i, 4), t = in_mem(c, line, 0x24) ? ld(c, line + LINE_TEXT, 4) : 0;
            if (in_mem(c, t, 0x190)) stf(c, t + 0x170, ldf(c, t + 0x170) + ldf(c, g_menu_mode + MODE_PITCH));
        }
    }
}

static void ensure_pages(Ctx *c, uint32_t mm) {
    if (!in_mem(c, mm, 0x100)) return;
    uint32_t root = ld(c, mm + MODE_ROOT, 4);
    if (!in_mem(c, root, 0x40)) return;
    if (g_root_page == root && g_menu_mode == mm) return;
    g_menu_mode = mm;
    g_root_page = root;
    g_coop_page = g_lobbies_page = g_confirm_page = g_cheats_page = g_chapters_page = g_load_page = g_save_page = 0;
    g_cheats_warning_page = g_options_page = 0;
    g_note = g_note_page = 0;                    // it went with the old menu's scene
    g_last_root_tip[0] = 0;
    scan_page(c, root, 0);
}

static void open_page(Ctx *c, uint32_t mm, uint32_t page) {
    if (!in_mem(c, mm, 0x100) || !in_mem(c, page, 0x40)) return;
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = mm;
    call_guest(c, 0x6317d0u, 1, &page); // X_MenuMode::setPage(page), ret 4
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
}

static void open_cheats(Ctx *c, uint32_t mm) {
    open_page(c, mm, g_cheats_acknowledged ? g_cheats_page : g_cheats_warning_page);
}

// X_MenuToggle::refresh (0x639030) never calls isEnabled (0x42a740) and only reads +0x10 for greying & focus skip.
static void grey_toggles(Ctx *c, uint32_t page) {
    if (!in_mem(c, page, 0x40)) return;
    uint32_t n = ld(c, page + PAGE_COUNT, 4), arr = ld(c, page + PAGE_ITEMS, 4);
    if (!n || n > 64 || !in_mem(c, arr, 4 * n)) return;
    for (uint32_t i = 0; i < n; i++) {
        uint32_t line = ld(c, arr + 4 * i, 4);
        if (!in_mem(c, line, 0x20) || ld(c, line, 4) != VT_TOGGLE) continue;
        uint32_t id = ld(c, line + LINE_ID, 4);
        if (id >= 10 && id <= 29) c->mem[line + LINE_ENABLED] = (uint8_t)custom_enabled(id);
    }
}

// Child line of `page` by pointer (want_ptr != 0) or by ID. X_MenuPage children are built by 0x633fe0, which runs the
// X_MenuLine ctor 0x636710 on the same object: +0x04 P_Text*, +0x0c ID, +0x11 toolTip hold for submenu lines too.
// Matching a submenu by pointer avoids ID clashes between pages and toggles (Co-op: page 21 vs toggle 21 "Ready").
static uint32_t find_line(Ctx *c, uint32_t page, uint32_t want_id, uint32_t want_ptr, uint32_t *idx) {
    if (!in_mem(c, page, 0x40)) return 0;
    uint32_t n = ld(c, page + PAGE_COUNT, 4), arr = ld(c, page + PAGE_ITEMS, 4);
    if (!n || n > 64 || !in_mem(c, arr, 4 * n)) return 0;
    for (uint32_t i = 0; i < n; i++) {
        uint32_t line = ld(c, arr + 4 * i, 4);
        if (!in_mem(c, line, 0x24)) continue;
        if (want_ptr ? line != want_ptr : ld(c, line + LINE_ID, 4) != want_id) continue;
        *idx = i;
        return line;
    }
    return 0;
}

// P_Text::print rebuilds the line's own P_Text; X_MenuPage::refresh (0x635be0) only recolours (+0x168) and never reprints,
// so no refresh is needed for a new label (and Root is never refreshed: its focus must not move).
static void print_text(Ctx *c, uint32_t ptext, const char *text) {
    if (!in_mem(c, ptext, 0x190)) return;
    size_t len = strlen(text);
    if (len > 63) len = 63;
    uint32_t scratch = JUMP_ADDR + 0xf80u;
    memcpy(c->mem + scratch, text, len);
    c->mem[scratch + len] = 0;
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = ptext;
    call_guest(c, 0x10103ae0u, 1, &scratch); // e2mfc P_Text::print(const char*), ret 4
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
}

static void set_line_text(Ctx *c, uint32_t page, uint32_t want_id, const char *text) {
    uint32_t i, line = text ? find_line(c, page, want_id, 0, &i) : 0;
    if (line) print_text(c, ld(c, line + LINE_TEXT, 4), text);
}

// Update X_MenuLine::toolTip (std::rs at +0x11) via rlmfc!std::rs::assign (0x10002260, ret 4).
// If this line is focused and the bottom tooltip P_Text ([mm+0x15b]) is already visible, redraw it immediately via 0x631860.
static void tip_line(Ctx *c, uint32_t mm, uint32_t page, uint32_t i, uint32_t line, const char *tip) {
    size_t len = strlen(tip);
    if (len > 95) len = 95;
    uint32_t scratch = JUMP_ADDR + 0xf80u;
    memcpy(c->mem + scratch, tip, len);
    c->mem[scratch + len] = 0;
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = line + LINE_TOOLTIP;
    call_guest(c, 0x10002260u, 1, &scratch); // rlmfc std::rs::assign(const char*), ret 4
    if (c->halt || c->skipped) return;
    if (mm && in_mem(c, mm, 0x170) && ld(c, mm + MODE_PAGE, 4) == page) {
        uint32_t focus = ld(c, page + PAGE_FOCUS, 4);
        uint32_t pt = ld(c, mm + MODE_TIP_TEXT, 4);
        if (focus == i && in_mem(c, pt, 0x190) && (c->mem[pt + 0xe0] & 1u)) {
            uint32_t rs_ptr = line + LINE_TOOLTIP;
            c->r[ECX] = mm;
            call_guest(c, 0x631860u, 1, &rs_ptr); // X_MenuModeBase::showToolTip(const std::rs*), ret 4
        }
    }
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
}

static void set_line_tooltip(Ctx *c, uint32_t mm, uint32_t page, uint32_t want_id, const char *tip) {
    uint32_t i, line = (tip && tip[0]) ? find_line(c, page, want_id, 0, &i) : 0;
    if (line) tip_line(c, mm, page, i, line, tip);
}

static uint32_t method(Ctx *c, uint32_t self, uint32_t fn, int n, const uint32_t *args) {
    uint32_t ecx = c->r[ECX];
    c->r[ECX] = self;
    uint32_t v = call_guest(c, fn, n, args);
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
    return v;
}

// The note: who is there, in the game's small hint font, on the baseline of the word it stands beside: Root's "Co-op" line or the
// Co-op headline. The word itself never changes. Built as the game builds a line's own text (0x636710). Runs on a page or state change.
static void draw_note(Ctx *c, uint32_t cur) {
    uint32_t i, line = cur && cur == g_root_page ? find_line(c, cur, 0, g_coop_page, &i) : 0;
    uint32_t word = line ? ld(c, line + LINE_TEXT, 4) : cur && cur == g_coop_page ? ld(c, cur + PAGE_HEAD, 4) : 0;
    if (!in_mem(c, word, 0x190)) word = 0;
    if (!g_note) {
        uint32_t size = 0x190, args[2] = {ld(c, g_menu_mode + MODE_SMALL_FONT, 4), 1}, scene = ld(c, g_menu_mode + MODE_SCENE, 4);
        if (!word || !g_note_text[0] || !args[0] || !scene) return;
        uint32_t t = call_guest_cdecl(c, 0x76f5b6u, 1, &size);           // operator new
        if (c->halt || c->skipped || !in_mem(c, t, size)) return;
        method(c, t, 0x101033f0u, 2, args);                              // P_Text(font, 1 = x is the left edge, y the middle)
        if (c->halt || c->skipped) return;
        method(c, t, ld(c, ld(c, t, 4) + 8, 4), 1, &scene);              // attach
        if (c->halt || c->skipped) return;
        st(c, t + 0x110, 0xc3, 4);                                       // layer of the menu lines
        g_note = t;
    }
    uint32_t show = word && g_note_text[0], out = JUMP_ADDR + 0xf80u;
    if (show) {
        print_text(c, g_note, g_note_text);
        if (c->halt || c->skipped) return;
        method(c, word, 0x101040c0u, 1, &out);                           // getViewportSize(out)
        if (c->halt || c->skipped) return;
        stf(c, g_note + 0x16c, floorf(ldf(c, word + 0x16c) + ldf(c, out) * 0.5f + NOTE_GAP));   // whole units, or the small glyphs smear
        stf(c, g_note + 0x170, ldf(c, word + 0x170) + NOTE_DROP);
        const float grey[4] = {NOTE_GREY, NOTE_GREY, NOTE_GREY, 255.f};
        memcpy(c->mem + out, grey, sizeof grey);
        method(c, g_note, 0x10102ef0u, 1, &out);                         // setColor
        if (c->halt || c->skipped) return;
    }
    method(c, g_note, ld(c, ld(c, g_note, 4) + 0x10, 4), 1, &show);      // setVisible
}

static void update_coop_labels(Ctx *c) {
    uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
    uint32_t peer = __atomic_load_n(&mb_box.peer_connected, __ATOMIC_ACQUIRE);
    uint32_t lob = __atomic_load_n(&mb_box.lobby_count, __ATOMIC_ACQUIRE);
    uint32_t online = __atomic_load_n(&mb_box.online, __ATOMIC_ACQUIRE);
    uint32_t ready = __atomic_load_n(role == 1 ? &mb_box.peer_ready : &mb_box.local_ready, __ATOMIC_ACQUIRE);
    char tip[96];
    g_note_text[0] = 0;
    if (role == 0 && lob > 0) {
        snprintf(g_note_text, sizeof g_note_text, menu_tr(lob == 1 ? "1 open" : "%u open"), lob);
        if (online > 1) snprintf(tip, sizeof tip, menu_tr("Open games: %u - Players online: %u - Join or host"), lob, online);
        else snprintf(tip, sizeof tip, menu_tr(lob == 1 ? "%u public co-op game open now - Join or host" : "%u public co-op games open now - Join or host"), lob);
    } else if (role == 0 && online > 1) {
        snprintf(g_note_text, sizeof g_note_text, menu_tr("%u online"), online);
        snprintf(tip, sizeof tip, menu_tr("%u players online now - Quick Join finds you a partner"), online);
    } else if (role == 0) {
        snprintf(tip, sizeof tip, "%s", menu_tr("Play online with a friend - Host a game or join one"));
    } else if (peer) {
        snprintf(g_note_text, sizeof g_note_text, "%s", ready ? menu_tr("2/2 ready") : "2/2");
        snprintf(tip, sizeof tip, "%s", menu_tr("Playing co-op (2/2) - Manage room, kick or leave"));
    } else if (role == 1) {
        snprintf(g_note_text, sizeof g_note_text, "1/2");
        snprintf(tip, sizeof tip, "%s", menu_tr("Hosting a game (1/2) - Waiting for a partner"));
    } else {
        snprintf(g_note_text, sizeof g_note_text, "%s", menu_tr("reconnecting"));
        snprintf(tip, sizeof tip, "%s", menu_tr("Host disconnected - Waiting or leave to solo"));
    }
    uint32_t i, line = g_coop_page ? find_line(c, g_root_page, 0, g_coop_page, &i) : 0;
    if (!line || !strcmp(g_last_root_tip, tip)) return;
    tip_line(c, g_menu_mode, g_root_page, i, line, tip);
    if (!c->halt && !c->skipped) snprintf(g_last_root_tip, sizeof g_last_root_tip, "%s", tip);
}

static const char *const CHEAT_BASE_TIPS[5] = {
    "You take no damage - on until the page reloads",
    "Every weapon and ammo - on until the page reloads",
    "Unlimited ammo - on until the page reloads",
    "Unlimited Bullet Time - on until the page reloads",
    "Walk through walls - on until the page reloads",
};

static void refresh_page(Ctx *c, uint32_t page) {
    if (!in_mem(c, page, 0x40)) return;
    grey_toggles(c, page);
    uint32_t ecx = c->r[ECX], arg = 0;
    c->r[ECX] = page;
    call_guest(c, 0x635be0u, 1, &arg); // X_MenuPage::refresh(0), ret 4
    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
}

// ---- MaxPayne_MenuMode hooks ----------------------------------------------------------------------------------------------------

// 0x42c020: X_MenuMode::onKey(vk, ch), ret 8. F1 uses the same entry as the Root item.
int rn_cheats_key(Ctx *c) {
    uint32_t sp = c->r[ESP], mm = c->r[ECX];
    if (in_mem(c, mm, 0x100)) ensure_pages(c, mm);
    if (ld(c, sp + 4, 4) != VK_F1 || !g_cheats_page) return 0;
    open_cheats(c, mm);
    if (c->halt || c->skipped) return 1;
    c->ret = ld(c, c->r[ESP], 4);
    c->r[ESP] += 4 + 8;
    return 1;
}

// 0x42a740: MaxPayne_MenuMode::isEnabled(id), ret 4. Retail switches on 5..10.
int rn_menu_item_enabled(Ctx *c) {
    uint32_t sp = c->r[ESP], mm = c->r[ECX], id = ld(c, sp + 4, 4);
    if (in_mem(c, mm, 0x100)) ensure_pages(c, mm);
    uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
    if (id == 5 && role != 0) {
        // MENUID_ITEM_RESUME: in Co-op allow resuming a live level (Pause Menu), block loading solo save from Main Menu (0x421ab0).
        uint32_t p_gm = in_mem(c, mm, 0x1ca) ? ld(c, mm + 0x1c6, 4) : 0;
        uint32_t ok_lvl = 0;
        if (in_mem(c, p_gm, 4)) {
            uint32_t ecx = c->r[ECX];
            c->r[ECX] = p_gm;
            ok_lvl = call_guest(c, 0x421ab0u, 0, NULL) & 0xffu;
            if (c->halt || c->skipped) return 1;
            c->r[ECX] = ecx;
        }
        c->r[EAX] = ok_lvl ? 1u : 0u;
        c->ret = ld(c, sp, 4);
        c->r[ESP] += 8;
        return 1;
    }
    if (!((id >= 10 && id <= 29) || (id >= 100 && id <= 225))) return 0;
    c->r[EAX] = custom_enabled(id);
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 8;
    return 1;
}

// 0x42bba0: MaxPayne_MenuMode::isSubmenuEnabled(id), slot 37 (+0x94), ret 4. Retail handles 0..5.
int rn_menu_submenu_enabled(Ctx *c) {
    uint32_t sp = c->r[ESP], mm = c->r[ECX], id = ld(c, sp + 4, 4);
    if (in_mem(c, mm, 0x100)) ensure_pages(c, mm);
    uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
    if (id == PAGE_SAVE && role != 0) {
        c->r[EAX] = 0u; // Save Game disabled during Co-op (prevents .mps contamination)
        c->ret = ld(c, sp, 4);
        c->r[ESP] += 8;
        return 1;
    }
    if (id == PAGE_LOAD) {
        c->r[EAX] = (role == 0) ? 1u : 0u; // Load Game disabled during Co-op (prevents same-level desync)
        c->ret = ld(c, sp, 4);
        c->r[ESP] += 8;
        return 1;
    }
    if (id != PAGE_LOBBIES) return 0;
    c->r[EAX] = (role == 0) ? 1u : 0u; // Open Games greyed while already hosting or joined
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 8;
    return 1;
}

// 0x42a500: MaxPayne_MenuMode::onItemSelect(id), ret 4. Retail switches on 2..6.
int rn_menu_item_select(Ctx *c) {
    uint32_t sp = c->r[ESP], mm = c->r[ECX], id = ld(c, sp + 4, 4);
    if (id < 100 || id > 225) return 0;
    ensure_pages(c, mm);
    uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
    uint32_t peer = __atomic_load_n(&mb_box.peer_connected, __ATOMIC_ACQUIRE);
    uint32_t ready = __atomic_load_n(&mb_box.peer_ready, __ATOMIC_ACQUIRE);

    if (id == 100) {
        if (role == 0) {
            emit_cmd(MCMD_QUICK_JOIN, 0);
        } else {
            emit_cmd(MCMD_INVITE, 0);
        }
    } else if (id == 101) {
        emit_cmd(MCMD_TOGGLE_ROOM, 0);
    } else if (id == 102) {
        if (role == 0) emit_cmd(MCMD_JOIN_CODE, 0);
        else if (role == 1 && peer) emit_cmd(MCMD_KICK_PARTNER, 0);
    } else if (id == 103) {
        if (g_chapters_page) open_page(c, mm, g_chapters_page);
    } else if (id >= 110 && id < 110 + MENU_MAX_LOBBIES) {
        if (role == 0 && __atomic_load_n(&mb_box.lobby_enabled[id - 110], __ATOMIC_ACQUIRE))
            emit_cmd(MCMD_JOIN_LOBBY, id - 110);
    } else if (id == 116) {
        emit_cmd(MCMD_REFRESH_LOBBIES, 0);
    } else if (id == 120) {
        g_pending_chapter = -1;
        emit_cmd(MCMD_CONFIRM_WAIT, 0);
        open_page(c, mm, g_prev_chap_page ? g_prev_chap_page : g_coop_page);
    } else if (id == 121) {
        int ch = g_pending_chapter;
        g_pending_chapter = -1;
        if (ch >= 0 && ch < MENU_CHAPTER_COUNT) emit_cmd(MCMD_JUMP_CHAPTER, (uint32_t)ch);
        if (g_coop_page) open_page(c, mm, g_coop_page);
    } else if (id == ITEM_OPEN_CHEATS) {
        open_cheats(c, mm);
    } else if (id == ITEM_ACCEPT_CHEATS) {
        if (g_cheats_page && g_cheats_warning_page && g_cheats_warning_page == ld(c, mm + MODE_PAGE, 4)) {
            g_cheats_acknowledged = 1;
            open_cheats(c, mm);
        }
    } else if (id == ITEM_LANG) {
        emit_cmd(MCMD_LANG, 0);
    } else if (id >= 200 && id < 200 + MENU_CHAPTER_COUNT) {
        uint32_t chap = id - 200;
        if (role == 1 && peer && !ready && g_confirm_page) {
            g_pending_chapter = (int)chap;
            g_prev_chap_page = ld(c, mm + MODE_PAGE, 4);
            open_page(c, mm, g_confirm_page);
        } else if (role == 0) {
            // Solo: the game itself starts the chapter, as New Game does (host/jump.c jump_chapter); All Weapons already arms Max.
            uint32_t eff = __atomic_load_n(&mb_box.effective_cheats, __ATOMIC_ACQUIRE);
            jump_chapter(c, MENU_CHAPTERS[chap], (eff & CHEAT_WEAPONS) ? "" : MENU_CHAPTER_LOADOUT[chap]);
        } else {
            // Host jumps and pulls the partner in; Client suggests the chapter to Host and marks Ready (web/coop.js).
            emit_cmd(MCMD_JUMP_CHAPTER, chap);
        }
    }
    if (c->halt || c->skipped) return 1;
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 8;
    return 1;
}

// 0x42b7b0: MaxPayne_MenuMode::getToggle(id), ret 4. Retail handles 1..8.
int rn_menu_get_toggle(Ctx *c) {
    uint32_t sp = c->r[ESP], mm = c->r[ECX], id = ld(c, sp + 4, 4);
    if (id < 10 || id > 29) return 0;
    ensure_pages(c, mm);
    uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
    uint32_t share = __atomic_load_n(&mb_box.share_cheats, __ATOMIC_ACQUIRE);
    uint32_t val = 0;
    if (id >= 10 && id <= 14) {
        uint32_t mask = (role == 2 && share)
            ? __atomic_load_n(&mb_box.effective_cheats, __ATOMIC_ACQUIRE)
            : __atomic_load_n(&mb_box.cheats_mask, __ATOMIC_ACQUIRE);
        val = (mask >> (id - 10)) & 1u;
    } else if (id == 20) val = __atomic_load_n(&mb_box.is_public, __ATOMIC_ACQUIRE) != 0;
    else if (id == 21) val = __atomic_load_n(&mb_box.local_ready, __ATOMIC_ACQUIRE) != 0;
    else if (id == 22) val = __atomic_load_n(&mb_box.afk_kick, __ATOMIC_ACQUIRE) != 0;
    else if (id == 23) val = share != 0;
    else if (id == 24) val = rn_subs_on() != 0;
    c->r[EAX] = val;
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 8;
    return 1;
}

// 0x42b700: MaxPayne_MenuMode::setToggle(id, val), ret 8. Retail handles 1..8.
int rn_menu_set_toggle(Ctx *c) {
    uint32_t sp = c->r[ESP], mm = c->r[ECX], id = ld(c, sp + 4, 4), val = ld(c, sp + 8, 4) != 0;
    if (id < 10 || id > 29) return 0;
    ensure_pages(c, mm);
    if (!custom_enabled(id) || (id >= 10 && id <= 14 && val && !g_cheats_acknowledged)) {
        c->ret = ld(c, sp, 4);
        c->r[ESP] += 12;
        return 1;
    }
    if (id >= 10 && id <= 14) {
        uint32_t m = __atomic_load_n(&mb_box.cheats_mask, __ATOMIC_ACQUIRE);
        if (val) m |= (1u << (id - 10)); else m &= ~(1u << (id - 10));
        __atomic_store_n(&mb_box.cheats_mask, m, __ATOMIC_RELEASE);
        __atomic_store_n(&mb_box.effective_cheats, m, __ATOMIC_RELEASE);
        // Console commands cannot run while the native Pause menu is open. Clear a stale save/revive floor now;
        // the normal frame applier sends C_SetImmortal(false) as soon as gameplay resumes.
        if (id == 10 && !val) {
            uint32_t ch = live_player(c, NULL);
            if (ch) c->mem[ch + 0x454] = 0;
        }
    } else if (id == 20) __atomic_store_n(&mb_box.is_public, val, __ATOMIC_RELEASE);
    else if (id == 21) __atomic_store_n(&mb_box.local_ready, val, __ATOMIC_RELEASE);
    else if (id == 22) __atomic_store_n(&mb_box.afk_kick, val, __ATOMIC_RELEASE);
    else if (id == 23) __atomic_store_n(&mb_box.share_cheats, val, __ATOMIC_RELEASE);
    else if (id == 24) __atomic_store_n(&mb_box.subs, val, __ATOMIC_RELEASE);
    emit_cmd(MCMD_TOGGLE, (id << 8) | val);
    c->ret = ld(c, sp, 4);
    c->r[ESP] += 12;
    return 1;
}

// ---- In-game persistent cheats & real God Mode (fixes F3 + Coop revive C+0x454 collision) ---------------------------------------

static const char *const GOD_ON[] = {"player->C_SetImmortal ( false );", "player->C_SetHealth(1);", "player->C_SetImmortal ( true );"};
static const char *const GOD_OFF[] = {"player->C_SetImmortal ( false );"};
static const char *const NOCLIP_ON[] = {"player->C_EnableDOCollisions( false );"};
static const char *const NOCLIP_OFF[] = {"player->C_EnableDOCollisions( true );"};
// Weapon names from x_data.ras weaponid.h + console.txt:73,121-122 ("mp5" IS the Colt Commando; "coltcommando" throws 0x8924ac).
static const char *const WEAPONS[] = {
    "player->c_pickupweapon ( \"leadpipe\" );", "player->c_setinfiniteammo( \"leadpipe\", true);", "player->c_pickupweapon ( \"baseballbat\" );",
    "player->c_setinfiniteammo( \"baseballbat\", true);", "player->c_pickupweapon ( \"beretta\" );", "player->c_pickupweapon ( \"berettadual\" );",
    "player->c_pickupammo( \"berettadual\", 1000 );", "player->c_pickupweapon ( \"deserteagle\" );", "player->c_pickupammo( \"deserteagle\", 1000 );",
    "player->c_pickupweapon ( \"sawedshotgun\" );", "player->c_pickupammo( \"sawedshotgun\", 1000 );", "player->c_pickupweapon ( \"pumpshotgun\" );",
    "player->c_pickupammo( \"pumpshotgun\", 1000 );", "player->c_pickupweapon ( \"ingram\" );", "player->c_pickupweapon ( \"ingramdual\" );",
    "player->c_pickupammo( \"ingramdual\", 1000 );", "player->c_pickupweapon ( \"sniper\" );", "player->c_pickupammo(\"sniper\", 1000 );",
    "player->c_pickupweapon ( \"mp5\" );", "player->c_pickupammo( \"mp5\", 1000 );", "player->c_pickupweapon ( \"jackhammer\" );",
    "player->c_pickupammo( \"jackhammer\", 1000 );", "player->c_pickupweapon ( \"m79\" );", "player->c_pickupammo( \"m79\", 20 );",
    "player->c_pickupweapon ( \"grenade\" );", "player->c_pickupammo( \"grenade\", 20 );", "player->c_pickupweapon ( \"molotov\" );",
    "player->c_pickupammo( \"molotov\", 20 );", "player->c_pickupweapon ( \"painkiller\" );", "player->c_pickupammo( \"painkiller\", 20 );",
    "player->c_addhealth( 1000 );"};
static const char *const AMMO_WEAPONS[] = {
    "beretta", "berettadual", "deserteagle", "sawedshotgun", "pumpshotgun", "ingram",
    "ingramdual", "mp5", "jackhammer", "sniper", "m79", "grenade", "molotov"};
#define N(a) (int)(sizeof a / sizeof *a)

static uint32_t live_player(Ctx *c, uint32_t *out_gm) {
    uint32_t ms = ld(c, 0x8a6338 + 0xc8, 4);
    if (!in_mem(c, ms, 0x100)) return 0;
    uint32_t gm = ld(c, ms + 0x80, 4);
    if (!in_mem(c, gm, 0x12f4) || !ld(c, gm + 0x1074, 4)) return 0;
    uint32_t pw = ld(c, gm + 0x1080, 4);
    if (!in_mem(c, pw, 12)) return 0;
    uint32_t ch = ld(c, pw + 8, 4);
    if (!in_mem(c, ch, 0x500)) return 0;
    if (out_gm) *out_gm = gm;
    return ch;
}

static void cheat_send(Ctx *c, const char *const *l, int n) {
    for (int i = 0; i < n && !c->halt && !c->skipped; i++)
        if (!jump_send_line(c, l[i])) break;
}

static void set_inf_ammo(Ctx *c, int on) {
    char line[96];
    for (int i = 0; i < N(AMMO_WEAPONS) && !c->halt && !c->skipped; i++) {
        snprintf(line, sizeof line, "player->c_setinfiniteammo( \"%s\", %s );", AMMO_WEAPONS[i], on ? "true" : "false");
        if (!jump_send_line(c, line)) break;
    }
}

static void apply_effective_cheats(Ctx *c, uint32_t ch, uint32_t prev, uint32_t eff, int fresh_player) {
    if ((eff & CHEAT_GOD) && (fresh_player || !(prev & CHEAT_GOD))) {
        cheat_send(c, GOD_ON, N(GOD_ON));
        jump_send_line(c, "player->c_addhealth( 1000 );");
    } else if (!(eff & CHEAT_GOD) && (fresh_player || (prev & CHEAT_GOD))) {
        cheat_send(c, GOD_OFF, N(GOD_OFF));
    }
    if ((eff & CHEAT_WEAPONS) && (fresh_player || !(prev & CHEAT_WEAPONS)))
        cheat_send(c, WEAPONS, N(WEAPONS));
    if ((eff & CHEAT_INF_AMMO) && (fresh_player || !(prev & CHEAT_INF_AMMO)))
        set_inf_ammo(c, 1);
    else if (!(eff & CHEAT_INF_AMMO) && !fresh_player && (prev & CHEAT_INF_AMMO))
        set_inf_ammo(c, 0);
    if ((eff & CHEAT_BT) && (fresh_player || !(prev & CHEAT_BT)))
        jump_send_line(c, "maxpayne_gamemode->GM_SetPlayerControlledSlowMotion(1);");
    if ((eff & CHEAT_NOCLIP) && (fresh_player || !(prev & CHEAT_NOCLIP)))
        cheat_send(c, NOCLIP_ON, N(NOCLIP_ON));
    else if (!(eff & CHEAT_NOCLIP) && !fresh_player && (prev & CHEAT_NOCLIP))
        cheat_send(c, NOCLIP_OFF, N(NOCLIP_OFF));
    // The save keeps C+0x454 (0x692c10) and each pool's infinite flag (0x748050, pool+0xc), so a save made with a cheat on
    // loads with it while the toggle is off. No level script makes the player immortal or gives a gun infinite ammo, so a new
    // player object gets both cleared, in co-op too (coop_revive.c sets its own health floor again every frame, after this).
    if (fresh_player) {
        if (!(eff & CHEAT_GOD)) c->mem[ch + 0x454] = 0;
        if (!(eff & CHEAT_INF_AMMO)) set_inf_ammo(c, 0);
    }
}

// host/jump.c '@cheats:<mask>': the launcher's picks, as if toggled in the Cheats page (web/coop.js hears each one).
void rn_cheats_enable(uint32_t mask) {
    uint32_t m = __atomic_load_n(&mb_box.cheats_mask, __ATOMIC_ACQUIRE) | (mask & 31u);
    __atomic_store_n(&mb_box.cheats_mask, m, __ATOMIC_RELEASE);
    __atomic_store_n(&mb_box.effective_cheats, m, __ATOMIC_RELEASE);
    for (uint32_t i = 0; i < 5; i++)
        if (mask >> i & 1) emit_cmd(MCMD_TOGGLE, ((10 + i) << 8) | 1);
}

// Called every frame from coop_poll() (even in Solo and in Menu mode).
// A line answers only inside the box of its letters (0x635810): on a phone some 41 x 20 points, and a tap 4 points beside "Fugitive" did
// nothing. A finger that lands on a row, up to FINGER units beside its letters, goes to the middle of them. Only lines with the plain
// handler (vtable +0x2c = 0x636bc0): sliders and toggles read where on them the finger is.
#define FINGER 60.f
static void finger_row(Ctx *c, uint32_t cur, float *mx, float *my) {
    uint32_t n = ld(c, cur + PAGE_COUNT, 4), items = ld(c, cur + PAGE_ITEMS, 4), box = JUMP_ADDR + 0xf80u;
    if (n > 64 || !in_mem(c, items, 4 * n)) return;
    float best = ldf(c, g_menu_mode + MODE_PITCH) * .5f + .5f, bx = 0, by = 0; int hit = 0;
    uint32_t ecx = c->r[ECX], edx = c->r[EDX];
    for (uint32_t i = 0; i < n; i++) {
        uint32_t line = ld(c, items + 4 * i, 4), text;
        if (!in_mem(c, line, 0x20) || ld(c, ld(c, line, 4) + 0x2c, 4) != 0x636bc0u || !in_mem(c, text = ld(c, line + LINE_TEXT, 4), 0x190)) continue;
        c->r[ECX] = box; c->r[EDX] = box + 8;
        call_guest(c, 0x635980u, 1, &text);                              // the box of the letters: min x, y at ecx, max at edx
        if (c->halt || c->skipped) return;
        float x0 = ldf(c, box), y0 = ldf(c, box + 4), x1 = ldf(c, box + 8), y1 = ldf(c, box + 12), d = fabsf(*my - (y0 + y1) * .5f);
        if (x1 <= x0 || d > best || *mx < x0 - FINGER || *mx > x1 + FINGER) continue;
        best = d; bx = (x0 + x1) * .5f; by = (y0 + y1) * .5f; hit = 1;
    }
    c->r[ECX] = ecx; c->r[EDX] = edx;
    if (hit) { *mx = bx; *my = by; }
}

void menu_bridge_tick(Ctx *c) {
    if (c->halt || c->skipped) return;
    uint32_t mode = 0, fade = 0, frame = 0;
    int ready = 0, control = 0;
    const char *level = "";
    gamestate_view(&mode, &fade, &ready, &control, &level, &frame);

    uint32_t ms = ld(c, 0x8a6338 + 0xc8, 4);
    uint32_t ms_cur = in_mem(c, ms, 0x90) ? ld(c, ms + 0x19, 4) : 0;
    uint32_t ms_menu = in_mem(c, ms, 0x90) ? ld(c, ms + 0x7c, 4) : 0;
    int in_menu = (ms_cur && ms_cur == ms_menu);

    if (in_menu) {
        // A load can reuse the same character allocation. Reapply inactive cheats on Resume so
        // God Mode's saved C+0x454 floor and C_SetImmortal state are both cleared.
        g_last_ch = 0;
        ensure_pages(c, ms_menu);
        if (!g_menu_mode || !in_mem(c, g_menu_mode, 0x100)) return;
        uint32_t cur = ld(c, g_menu_mode + MODE_PAGE, 4);
        // Desktop absolute cursor placement + hover hitTest before X_MenuModeBase::update (0x6313e0) skips hitTest on 0 delta.
        float mx, my;
        uint32_t sprite = ld(c, g_menu_mode + 0x9e, 4);
        int abs_by;
        if (sprite && in_mem(c, sprite + 0x188, 8) && (abs_by = input_menu_abs(&mx, &my))) {
            if (abs_by == 2 && cur && in_mem(c, cur, 0x40) && ld(c, cur, 4) == VT_PAGE) finger_row(c, cur, &mx, &my);
            if (c->halt || c->skipped) return;
            if (mx < 0.f) mx = 0.f; else if (mx > 640.f) mx = 640.f;
            if (my < 0.f) my = 0.f; else if (my > 480.f) my = 480.f;
            memcpy(c->mem + sprite + 0x188, &mx, 4);
            memcpy(c->mem + sprite + 0x18c, &my, 4);
            int moved = !g_has_last_abs || fabsf(mx - g_last_abs_x) > 0.25f || fabsf(my - g_last_abs_y) > 0.25f;
            extern int dinput8_button_down(int b);
            // Skip hover hitTest(0,0) while LMB is held: X_MenuSlider::vt[11] (0x638950) clears its drag latch when down==0,
            // and 0x6313e0 already runs hitTest(pos, pressed, down=1) on the same frame when button 0 is down.
            if (moved && !dinput8_button_down(0) && c->mem[ms + 0x0d] != 3 && cur && in_mem(c, cur, 0x40) &&
                ld(c, cur, 4) == VT_PAGE && ld(c, cur + PAGE_COUNT, 4) > 0 && ld(c, cur + PAGE_ITEMS, 4)) {
                g_last_abs_x = mx;
                g_last_abs_y = my;
                g_has_last_abs = 1;
                uint32_t scratch = JUMP_ADDR + 0xf80u;
                float pos[2] = {mx, my};
                memcpy(c->mem + scratch, pos, 8);
                uint32_t args[3] = {scratch, 0, 0};
                uint32_t ecx = c->r[ECX];
                c->r[ECX] = cur;
                call_guest(c, 0x635810u, 3, args); // X_MenuPage::hitTest(&pos, pressed=0, down=0), ret 12
                if (c->halt || c->skipped) return;
                c->r[ECX] = ecx;
                cur = ld(c, g_menu_mode + MODE_PAGE, 4);
            }
        }
        uint32_t role_now = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
        if (role_now != 0 && cur && (cur == g_load_page || cur == g_save_page) && g_root_page) {
            open_page(c, g_menu_mode, g_root_page);
            if (c->halt || c->skipped) return;
            cur = g_root_page;
        }
        int page_changed = cur != g_last_active_page;
        uint64_t now = now_us();
        // Solo on Root / Co-op / Open Games: poll public lobbies on entry and every 4 s so the note beside "Co-op",
        // Quick Join and Open Games stay live.
        int poll_lobbies = role_now == 0 && cur && (cur == g_root_page || cur == g_coop_page || cur == g_lobbies_page);
        if (page_changed) {
            g_last_active_page = cur;
            if (cur != g_confirm_page) g_pending_chapter = -1;
            if (poll_lobbies) { emit_cmd(MCMD_OPEN_LOBBIES, 0); g_lobbies_poll_us = now; }
            if (cur && (cur == g_options_page || cur == g_coop_page || cur == g_cheats_page)) refresh_page(c, cur);
        } else if (poll_lobbies && now - g_lobbies_poll_us >= 4000000ull) {
            g_lobbies_poll_us = now;
            emit_cmd(MCMD_OPEN_LOBBIES, 0);
        }
        uint32_t gen = __atomic_load_n(&mb_box.ui_gen, __ATOMIC_ACQUIRE);
        // Empty cache = Root was rebuilt (ensure_pages): reapply even when ui_gen did not move.
        int fresh_tip = gen != g_applied_ui_gen || !g_last_root_tip[0];
        if (fresh_tip) update_coop_labels(c);
        if (c->halt || c->skipped) return;
        if (fresh_tip || g_note_page != cur) {
            g_note_page = cur;
            draw_note(c, cur);
            if (c->halt || c->skipped) return;
        }
        if (gen != g_applied_ui_gen) {
            g_applied_ui_gen = gen;
            if (g_coop_page) {
                set_line_text(c, g_coop_page, 100, mb_box.status_text);
                set_line_text(c, g_coop_page, 101, mb_box.action_text);
                int kick = mb_box.role == 1 && mb_box.peer_connected;
                set_line_text(c, g_coop_page, 102, menu_tr(kick ? "Kick Partner" : "Join by Code"));
                set_line_tooltip(c, g_menu_mode, g_coop_page, 102, menu_tr(kick ? "Remove partner to their own solo game and reopen 1/2" : "Enter a game code or paste an invite link"));
                set_line_tooltip(c, g_menu_mode, g_coop_page, 100, mb_box.status_tip);
                set_line_tooltip(c, g_menu_mode, g_coop_page, 101, mb_box.action_tip);
                set_line_tooltip(c, g_menu_mode, g_coop_page, 103, mb_box.chapter_tip);
            }
            if (g_lobbies_page) {
                for (uint32_t i = 0; i < MENU_MAX_LOBBIES; i++) {
                    set_line_text(c, g_lobbies_page, 110 + i, mb_box.lobby_text[i]);
                    set_line_tooltip(c, g_menu_mode, g_lobbies_page, 110 + i, mb_box.lobby_tip[i]);
                }
                // If rooms just populated while focus defaulted to Refresh List (slot 6), snap focus to slot 0 cleanly.
                if (cur == g_lobbies_page && __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE) == 0 &&
                    __atomic_load_n(&mb_box.lobby_enabled[0], __ATOMIC_ACQUIRE) != 0 &&
                    ld(c, g_lobbies_page + PAGE_FOCUS, 4) == MENU_MAX_LOBBIES) {
                    st(c, g_lobbies_page + PAGE_FOCUS, 0, 4);
                    uint32_t ecx = c->r[ECX];
                    c->r[ECX] = g_menu_mode;
                    call_guest(c, 0x631810u, 0, NULL); // resetToolTip so slot 0's rich tooltip displays cleanly
                    if (!c->halt && !c->skipped) c->r[ECX] = ecx;
                }
            }
            if (g_cheats_page) {
                uint32_t role = __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE);
                uint32_t share = __atomic_load_n(&mb_box.share_cheats, __ATOMIC_ACQUIRE);
                int locked = (role == 2 && share != 0);
                for (uint32_t i = 0; i < 5; i++)
                    set_line_tooltip(c, g_menu_mode, g_cheats_page, 10 + i,
                        menu_tr(locked ? "Set by host while Share Cheats is on" : CHEAT_BASE_TIPS[i]));
            }
            // Once a player joins from Open Games and connects, take them straight to Co-op to see Room + Ready.
            if (cur && cur == g_lobbies_page && g_coop_page &&
                __atomic_load_n(&mb_box.role, __ATOMIC_ACQUIRE) != 0 &&
                __atomic_load_n(&mb_box.peer_connected, __ATOMIC_ACQUIRE) != 0) {
                open_page(c, g_menu_mode, g_coop_page);
                cur = g_coop_page;
                g_last_active_page = cur;
            }
            if (cur && (cur == g_coop_page || cur == g_options_page || cur == g_lobbies_page || cur == g_cheats_page || cur == g_chapters_page))
                refresh_page(c, cur);
        }
        return;
    }
    g_has_last_abs = 0;

    if (mode != 3 || !ready) {
        g_last_ch = 0;
        g_god_last_hp = 0.f;
        return;
    }
    uint32_t gm = 0, ch = live_player(c, &gm);
    if (!ch) { g_last_ch = 0; g_god_last_hp = 0.f; return; }
    // Never fire console messages during mode fades, pending level/save loads (GM+0xb4 1/2), or while dead (C+0x235).
    uint32_t pending = ld(c, gm + 0xb4, 4);
    if (fade != 1 || pending == 1 || pending == 2 || c->mem[ch + 0x235]) { g_god_last_hp = 0.f; return; }
    uint32_t eff = __atomic_load_n(&mb_box.effective_cheats, __ATOMIC_ACQUIRE);
    int fresh = (ch != g_last_ch);
    if (fresh || eff != g_last_eff) {
        if (control || !fresh) {
            uint32_t prev = g_last_eff;
            g_last_ch = ch;
            g_last_eff = eff;
            g_god_last_hp = 0.f;
            apply_effective_cheats(c, ch, prev, eff, fresh);
        }
    }
    if ((eff & CHEAT_GOD) && !c->mem[ch + 0x235]) {
        c->mem[ch + 0x454] = 1;
        float hp = ldf(c, ch + 0x2b3);
        // Only refill via c_addhealth(1000) when damaged or near-zero: respects every difficulty's true max_health (18..120) with zero 60Hz spam.
        if (hp < 1.f || (g_god_last_hp > 0.f && hp < g_god_last_hp - 0.1f)) {
            jump_send_line(c, "player->c_addhealth( 1000 );");
            hp = ldf(c, ch + 0x2b3);
        }
        g_god_last_hp = hp;
    } else {
        g_god_last_hp = 0.f;
    }
    // Free Bullet Time meter is f32 at GM+0x12f0 (rea/map/mechanics.md:49, verified vs GM+0x1094 sentinel).
    if ((eff & CHEAT_BT) && frame != g_last_bt_frame && (frame % 30u) == 0 && in_mem(c, gm, 0x12f4)) {
        g_last_bt_frame = frame;
        if (ldf(c, gm + 0x12f0) < 0.85f)
            jump_send_line(c, "maxpayne_gamemode->GM_SetPlayerControlledSlowMotion(1);");
    }
}
// host/moment.c: the menu pages and lines this file added to the game's menus live in guest memory.
int cheats_born(Ctx *c) {
    (void)c;
    SNAP(g_menu_mode); SNAP(g_root_page); SNAP(g_coop_page); SNAP(g_lobbies_page); SNAP(g_confirm_page); SNAP(g_cheats_page); SNAP(g_chapters_page);
    SNAP(g_cheats_warning_page); SNAP(g_options_page); SNAP(g_cheats_acknowledged); SNAP(g_load_page); SNAP(g_save_page);
    SNAP(g_prev_chap_page); SNAP(g_last_active_page); SNAP(g_note); SNAP(g_note_page); SNAP(g_last_ch);
    return 0;
}

// ---- Runtime language patch on seed wake (one English snapshot serves all 12 shipped languages) ---------------------------------
static int read_rs(Ctx *c, uint32_t rs, char *out, size_t cap) {
    if (!in_mem(c, rs, 16)) return 0;
    uint32_t p = ld(c, rs + 4, 4), len = ld(c, rs + 8, 4), cap_rs = ld(c, rs + 12, 4);
    if (!len || len > cap_rs || len >= cap || !in_mem(c, p, len + 1) || c->mem[p + len] != 0) return 0;
    memcpy(out, c->mem + p, len + 1);
    return (int)len;
}

static void assign_rs_long(Ctx *c, uint32_t rs, const char *s) {
    if (!s || !in_mem(c, rs, 16) || c->halt || c->skipped) return;
    size_t len = strlen(s);
    if (len > 511) len = 511;
    uint32_t scratch = JUMP_ADDR + 0x1000u;
    memcpy(c->mem + scratch, s, len);
    c->mem[scratch + len] = 0;
    method(c, rs, 0x10002260u, 1, &scratch); // rlmfc std::rs::assign(const char*), ret 4
}

static void print_text_long(Ctx *c, uint32_t pt, const char *s) {
    if (!s || !in_mem(c, pt, 0x190) || ld(c, pt, 4) != 0x10149560u || c->halt || c->skipped) return;
    size_t len = strlen(s);
    if (len > 511) len = 511;
    uint32_t scratch = JUMP_ADDR + 0x1000u;
    memcpy(c->mem + scratch, s, len);
    c->mem[scratch + len] = 0;
    method(c, pt, 0x10103ae0u, 1, &scratch); // e2mfc P_Text::print(const char*), ret 4
}

static int patch_rs_en(Ctx *c, uint32_t rs) {
    char cur[512];
    if (!read_rs(c, rs, cur, sizeof cur)) return 0;
    const char *tr = menulang_tr_en(cur);
    if (!tr || !strcmp(tr, cur)) return 0;
    assign_rs_long(c, rs, tr);
    return 1;
}

static int patch_ptext_en(Ctx *c, uint32_t pt, int force) {
    if (!in_mem(c, pt, 0x190) || ld(c, pt, 4) != 0x10149560u) return 0;
    char cur[512];
    if (!read_rs(c, pt + 0x158, cur, sizeof cur)) return 0;
    const char *tr = menulang_tr_en(cur);
    if (tr && strcmp(tr, cur) != 0) {
        print_text_long(c, pt, tr);
        return 1;
    }
    if (force) {
        print_text_long(c, pt, cur);
        return 1;
    }
    return 0;
}

static int reload_pfont(Ctx *c, uint32_t pf, uint32_t tmp, const char *col, const char *alp) {
    if (!in_mem(c, pf, 0x2450u) || ld(c, pf, 4) != 0x1021210cu || c->halt || c->skipped) return 0;
    uint32_t a0 = JUMP_ADDR + 0x1000u, a1 = JUMP_ADDR + 0x1200u;
    snprintf((char *)(c->mem + a0), 256, "%s", col);
    snprintf((char *)(c->mem + a1), 256, "%s", alp);
    uint32_t args[2] = {a0, a1};
    memset(c->mem + tmp, 0, 0x2450u);
    method(c, tmp, 0x10101b20u, 2, args); // e2mfc P_Font::P_Font(const char*, const char*), ret 8
    if (c->halt || c->skipped) return 0;
    uint32_t new_tex = ld(c, tmp + 0x44, 4), new_mat = ld(c, tmp + 0x48, 4), new_h = ld(c, tmp + 0x4c, 4);
    if (!in_mem(c, new_tex, 0x40) || !in_mem(c, new_mat, 0x40) || new_h < 8 || new_h > 64) return 0;
    uint32_t old_mat = ld(c, pf + 0x48, 4);
    if (in_mem(c, old_mat, 0x20)) {
        uint32_t tv = ld(c, old_mat + 0x0c, 4);
        if (in_mem(c, tv, 4)) st(c, tv, new_tex, 4); // keep old P_Material pointing at valid rebuilt texture
    }
    memcpy(c->mem + pf + 0x42, c->mem + tmp + 0x42, 0x2450u - 0x42u);
    return 1;
}

void menulang_born_apply(Ctx *c) {
    if (!menulang_active() || c->halt || c->skipped) return;
    uint64_t t0 = now_us();
    uint32_t ms = ld(c, 0x8a6338u + 0xc8u, 4);
    if (!in_mem(c, ms, 0xb0)) return;
    uint32_t hud = ld(c, ms + 0x78, 4), menu = ld(c, ms + 0x7c, 4), gn = ld(c, ms + 0x84, 4), sdb = ld(c, ms + 0x88, 4);
    int n_fonts = 0, n_st = 0, n_menu = 0, n_hud = 0;
    int has_small = menulang_has_font(), has_big = menulang_has_hud_font();

    // 1. Rebuild font atlases in-place when this language needs extra glyphs (2 small for es/it/pt; 7 for pl/cs/tr/ru/uk).
    if (has_small) {
        uint32_t fsz = 0x2450u;
        uint32_t tmp = call_guest_cdecl(c, 0x76f5b6u, 1, &fsz);
        if (!c->halt && !c->skipped && in_mem(c, tmp, fsz)) {
            if (in_mem(c, menu, 0x160)) {
                n_fonts += reload_pfont(c, ld(c, menu + 0x157, 4), tmp, "\\data\\menu\\bitmaps\\menu_font_univers_verysmall.tga", "\\data\\menu\\bitmaps\\menu_font_univers_verysmall_alpha.tga");
                if (has_big) {
                    n_fonts += reload_pfont(c, ld(c, menu + 0xa2, 4), tmp, "\\data\\menu\\bitmaps\\menu_font_univers.tga", "\\data\\menu\\bitmaps\\menu_font_univers_alpha.tga");
                    n_fonts += reload_pfont(c, ld(c, menu + 0xa6, 4), tmp, "\\data\\menu\\bitmaps\\menu_font_univers_bright.tga", "\\data\\menu\\bitmaps\\menu_font_univers_alpha.tga");
                }
            }
            if (in_mem(c, gn, 0x140)) {
                n_fonts += reload_pfont(c, ld(c, gn + 0x117, 4), tmp, "\\data\\menu\\bitmaps\\menu_font_univers_verysmall.tga", "\\data\\menu\\bitmaps\\menu_font_univers_verysmall_alpha.tga");
                if (has_big)
                    n_fonts += reload_pfont(c, ld(c, gn + 0x12c, 4), tmp, "\\data\\hud\\bitmaps\\Hud_Universal_Medium.tga", "\\data\\hud\\bitmaps\\Hud_Universal_Medium_alpha.tga");
            }
            if (has_big && in_mem(c, hud, 0x180)) {
                n_fonts += reload_pfont(c, ld(c, hud + 0xc0, 4), tmp, "\\data\\hud\\bitmaps\\Hud_Universal_Medium.tga", "\\data\\hud\\bitmaps\\Hud_Universal_Medium_alpha.tga");
                n_fonts += reload_pfont(c, ld(c, hud + 0x174, 4), tmp, "\\data\\hud\\bitmaps\\Hud_Universal_Medium.tga", "\\data\\hud\\bitmaps\\Hud_Universal_Medium_alpha.tga");
            }
        }
    }
    if (c->halt || c->skipped) return;

    // 2. X_SharedDBStringTable RB-tree ([sdb + 0x3c]): all TIP_*, OBJ_*, HUDPRINT_*, STRING_* entries.
    if (in_mem(c, sdb, 0x44)) {
        uint32_t st = ld(c, sdb + 0x3c, 4);
        if (in_mem(c, st, 0x20) && ld(c, st, 4) == 0x7d08b8u) {
            uint32_t hnode = ld(c, st + 0x09, 4);
            if (in_mem(c, hnode, 0x30)) {
                uint32_t stk[512]; int sp = 0, seen = 0;
                uint32_t root = ld(c, hnode + 4, 4);
                if (root && root != hnode) stk[sp++] = root;
                while (sp > 0 && seen < 512 && !c->halt && !c->skipped) {
                    uint32_t nd = stk[--sp];
                    if (!nd || nd == hnode || !in_mem(c, nd, 0x30)) continue;
                    seen++;
                    uint32_t l = ld(c, nd, 4), r = ld(c, nd + 8, 4);
                    if (l && l != hnode && sp < 512) stk[sp++] = l;
                    if (r && r != hnode && sp < 512) stk[sp++] = r;
                    char key[256];
                    if (read_rs(c, nd + 0x0c, key, sizeof key)) {
                        const char *tr = menulang_tr_key_ci(key);
                        if (tr) { assign_rs_long(c, nd + 0x1c, tr); n_st++; }
                    }
                }
            }
        }
    }

    // 3. globalconfig.txt SGID_* save/load messages ([MS + 0xa4] + 0x10..0x70) and SGID_OUTOFTIME (0x8a8308).
    uint32_t sg = ld(c, ms + 0xa4, 4);
    if (in_mem(c, sg, 0x80))
        for (uint32_t d = 0x10; d <= 0x70; d += 0x10) n_hud += patch_rs_en(c, sg + d);
    if (in_mem(c, 0x8a8308u, 128) && !strncmp((const char *)(c->mem + 0x8a8308u), "You ran out of time!", 20)) {
        const char *tr = menulang_tr_en("You ran out of time!");
        if (tr) { snprintf((char *)(c->mem + 0x8a8308u), 128, "%s", tr); n_hud++; }
    }

    // 4. graphicnovel.txt GNID_* (gn + 0x134 Paused, and 7 button tooltips at gn + 0x8b vector -> btn + 0x69a).
    if (in_mem(c, gn, 0x150)) {
        n_hud += patch_rs_en(c, gn + 0x134);
        uint32_t b0 = ld(c, gn + 0x8b, 4), b1 = ld(c, gn + 0x8f, 4);
        if (b0 && b1 > b0 && (b1 - b0) <= 64 && in_mem(c, b0, b1 - b0))
            for (uint32_t p = b0; p < b1; p += 4) {
                uint32_t btn = ld(c, p, 4);
                if (in_mem(c, btn, 0x6b0)) n_hud += patch_rs_en(c, btn + 0x69a);
            }
    }

    // 5. menu.txt strings (GCID_UNASSIGNED, GCID_SEPARATOR, bottom tooltip, all pages/lines/headlines/tooltips + hidden pages).
    if (in_mem(c, menu, 0x190)) {
        ensure_pages(c, menu);
        n_menu += patch_rs_en(c, menu + 0x167);
        n_menu += patch_rs_en(c, menu + 0x177);
        n_menu += patch_ptext_en(c, ld(c, menu + 0x15b, 4), has_small);
        uint32_t q[64], vis[64]; int qh = 0, qt = 0, nvis = 0;
        uint32_t seeds[4] = {g_root_page, g_cheats_page, g_cheats_warning_page, g_confirm_page};
        for (int s = 0; s < 4; s++) if (seeds[s] && qt < 64) q[qt++] = seeds[s];
        while (qh < qt && !c->halt && !c->skipped) {
            uint32_t pg = q[qh++];
            if (!in_mem(c, pg, 0x40)) continue;
            int dup = 0;
            for (int k = 0; k < nvis; k++) if (vis[k] == pg) { dup = 1; break; }
            if (dup || nvis >= 64) continue;
            vis[nvis++] = pg;
            n_menu += patch_ptext_en(c, ld(c, pg + PAGE_HEAD, 4), has_big);
            uint32_t cnt = ld(c, pg + PAGE_COUNT, 4), arr = ld(c, pg + PAGE_ITEMS, 4);
            if (!cnt || cnt > 64 || !in_mem(c, arr, 4 * cnt)) continue;
            for (uint32_t i = 0; i < cnt && !c->halt && !c->skipped; i++) {
                uint32_t ch = ld(c, arr + 4 * i, 4);
                if (!in_mem(c, ch, 0x40)) continue;
                uint32_t vt = ld(c, ch, 4);
                n_menu += patch_ptext_en(c, ld(c, ch + LINE_TEXT, 4), has_big);
                n_menu += patch_rs_en(c, ch + LINE_TOOLTIP);
                if (vt == 0x7d4bccu) n_menu += patch_rs_en(c, ch + 0x2a); // X_MenuInputConfiguration::activeToolTip
                if (vt == VT_PAGE && qt < 64) q[qt++] = ch;
            }
        }
        g_last_root_tip[0] = 0; // force update_coop_labels() to refresh localized root Co-op tooltip + note
    }

    // 6. Live HUD P_Text elements (messages, F2 objectives, counters).
    if (in_mem(c, hud, 0x1a0)) {
        static const uint32_t vec_offs[2] = {0xdc, 0xf0};
        for (int vi = 0; vi < 2; vi++) {
            uint32_t p0 = ld(c, hud + vec_offs[vi], 4), p1 = ld(c, hud + vec_offs[vi] + 4, 4);
            if (p0 && p1 > p0 && (p1 - p0) <= 128 && in_mem(c, p0, p1 - p0))
                for (uint32_t p = p0; p < p1; p += 4) n_hud += patch_ptext_en(c, ld(c, p, 4) + 0x50, has_big);
        }
        static const uint32_t el_offs[11] = {0x110, 0x114, 0x11c, 0x178, 0x17c, 0x180, 0x184, 0x188, 0x18c, 0x190, 0x194};
        for (int ei = 0; ei < 11; ei++) n_hud += patch_ptext_en(c, ld(c, hud + el_offs[ei], 4) + 0x50, has_big);
    }

    rn_log("born: lang patch (%d fonts, %d st, %d menu, %d hud) in %.1f ms", n_fonts, n_st, n_menu, n_hud, (now_us() - t0) / 1000.0);
}
