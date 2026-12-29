#ifndef MENULANG_H
#define MENULANG_H
#include <stddef.h>
#include <stdint.h>

// The game's own menu in the visitor's language (web/menu_<lang>.json -> ENV RN_MENU, web/index.html). No RN_MENU = English,
// and every call below is a no-op.
void menulang_init(void);                         // before the first file is opened (files_set_root)
int menulang_active(void);                        // 1 when RN_MENU loaded translated strings
const char *menu_tr(const char *en);              // the translation in the menu font's code page, or en itself
const char *menulang_tr_en(const char *en);       // NULL if no translation; maps both literal port strings and retail English strings
const char *menulang_tr_key_ci(const char *key);  // case-insensitive key lookup (X_SharedDBStringTable lowercased keys), or NULL
// menu.txt with its GCID_/LNID_ names and quoted port strings replaced; malloc'd, or NULL when there is nothing to do.
uint8_t *menulang_menu(const uint8_t *in, size_t n, size_t *out_n);
// globalconfig.txt / graphicnovel.txt: replace SGID_/GNID_ tokens (outside strings/comments); malloc'd, or NULL.
uint8_t *menulang_defines(const uint8_t *in, size_t n, size_t *out_n);
// stringtable.txt: replace String = "..." values for [KEY] entries found in RN_MENU; malloc'd, or NULL.
uint8_t *menulang_stringtable(const uint8_t *in, size_t n, size_t *out_n);
// Extra glyphs: 1 when RN_MENU brings letters the game's strips lack. menulang_font builds strip i (0..4 menu, 5..6 HUD)
// from its original bytes and those of its set's colour strip (whose row 0 has the cell dashes); malloc'd, or NULL.
int menulang_has_font(void);
int menulang_has_hud_font(void);
enum { MENU_FONTS = 5, HUD_FONTS = 2 };
extern const char *const menu_font_names[MENU_FONTS];
extern const char *const hud_font_names[HUD_FONTS];
uint8_t *menulang_font(int i, const uint8_t *tga, size_t n, const uint8_t *color, size_t color_n, size_t *out_n);
#endif
