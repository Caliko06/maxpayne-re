#!/usr/bin/env python3
"""Max Payne RAS archives (Remedy RL): list and extract, as rlmfc.dll reads them. A test oracle for the port.

Format (REA on rlmfc.dll, rea/c/rlmfc.dll): R_File::loadArchiveHeader 0x100103a0 / FUN_1001088b, R_File::load 0x10011e20,
R_File::decryptWithSeed 0x100134a0, R_File::decompress 0x100138e0, R_File::CRC32 0x10013a40.
- Header 0x2c bytes: magic, seed, then 0x24 bytes encrypted with that seed: file count, dir count, file table size,
  dir table size, version (float 1.2), header CRC (computed with itself zeroed), file table CRC, dir table CRC, (unused).
- File table (encrypted, same seed): per file "name\\0" + 0x28 bytes: original size, stored size, ?, dir index, seed,
  method (1 LZSS, 2 encrypted + LZSS, 3 stored), 16 bytes (time). Data follow the tables in table order.
- A stored LZSS blob: 12-byte header (+8 = length of the code that follows), then Okumura LZSS (N 4096, F 18, fill 0x20).
write() builds a stored-only archive (cipher inverse, CRCs as read above); cheats_archive() makes a_cheats.ras for tools/serve.py.
Usage: python3 tools/ras.py <archive.ras> [list | extract <out dir> [suffix]]   |   python3 tools/ras.py <game dir> cheats <out.ras>
"""
import os, struct, sys


def _key(n, seed):
    """Per byte i of the cipher (R_File::decryptWithSeed 0x100134a0): (i % 5, (i + 3) * 6 & 0xff, s & 0xff)."""
    s = seed or 1
    for i in range(n):
        # s = s * 0xab + (s / 0xb1) * -0x763d, 32-bit signed, division truncating toward zero
        q = int(s / 0xb1) if s >= 0 else -int(-s / 0xb1)
        s = (s * 0xab + q * -0x763d) & 0xffffffff
        if s >= 1 << 31:
            s -= 1 << 32
        yield i % 5, ((i + 3) * 6) & 0xff, s & 0xff


def decrypt(buf, seed):
    out = bytearray(len(buf))
    for i, (b, (r, k, a)) in enumerate(zip(buf, _key(len(buf), seed))):
        b = ((b << r) | (b >> (8 - r))) & 0xff
        out[i] = ((k ^ b) + a) & 0xff
    return bytes(out)


def encrypt(buf, seed):
    """The inverse of decrypt: un-add, un-xor, rotate right."""
    out = bytearray(len(buf))
    for i, (o, (r, k, a)) in enumerate(zip(buf, _key(len(buf), seed))):
        b = ((o - a) & 0xff) ^ k
        out[i] = ((b >> r) | (b << (8 - r))) & 0xff
    return bytes(out)


def lzss(blob, size):
    n = struct.unpack_from("<I", blob, 8)[0]
    src, end = 12, 12 + n
    text = bytearray(b" " * 4096)
    r, out, flags = 0xfee, bytearray(), 0
    while True:
        flags >>= 1
        if not flags & 0x100:
            if src >= end:
                break
            flags = blob[src] | 0xff00
            src += 1
        if flags & 1:
            if src >= end:
                break
            c = blob[src]; src += 1
            out.append(c); text[r] = c; r = (r + 1) & 0xfff
        else:
            if src + 1 >= end:
                break
            i, j = blob[src], blob[src + 1]
            src += 2
            i |= (j & 0xf0) << 4
            for k in range((j & 0xf) + 3):
                c = text[(i + k) & 0xfff]
                out.append(c); text[r] = c; r = (r + 1) & 0xfff
    return bytes(out[:size]) if size else bytes(out)


def crc32(data):
    import zlib
    return zlib.crc32(data) & 0xffffffff


def read(path):
    f = open(path, "rb")
    hdr = f.read(0x2c)
    if len(hdr) < 0x2c or hdr[:4] != b"RAS\0":     # a truncated or non-RAS file: say which file, not a struct.error from offset 4
        f.close()
        raise ValueError(f"{path}: not a RAS archive ({len(hdr)} header bytes, magic {hdr[:4]!r})")
    seed = struct.unpack_from("<i", hdr, 4)[0]
    h = decrypt(hdr[8:0x2c], seed)
    nfiles, ndirs, ftsize, dtsize = struct.unpack_from("<4I", h, 0)
    ver, = struct.unpack_from("<f", h, 16)
    ft = decrypt(f.read(ftsize), seed)
    files, p, off = [], 0, 0
    for _ in range(nfiles):
        e = ft.index(b"\0", p)
        name = ft[p:e].decode("latin-1")
        d = struct.unpack_from("<6I", ft, e + 1)
        files.append({"name": name, "size": d[0], "stored": d[1], "dir": d[3], "seed": d[4], "method": d[5], "rel": off})
        off += d[1]
        p = e + 0x29
    dt = decrypt(f.read(dtsize), seed)
    base = 0x2c + ftsize + dtsize
    for x in files:
        x["offset"] = base + x["rel"]
    return f, seed, ver, files, dt


def extract(f, x):
    f.seek(x["offset"])
    blob = f.read(x["stored"])
    if x["method"] == 2:
        blob = decrypt(blob, x["seed"])
    if x["method"] in (1, 2):
        return lzss(blob, x["size"])
    return blob[:x["size"]]


def write(entries, dirs, seed=0x1badf00d, time=bytes(16), flags=3):
    """A RAS archive, every file stored (method 3). entries: [(dir index, name, bytes)]; dirs: [b"\\data\\menu\\", ...].
    Layout read by R_File::loadArchiveHeader 0x100103a0 / FUN_1001088b; header CRC over the plain 0x2c bytes, its field zeroed."""
    ft, data, off = bytearray(), bytearray(), 0
    for d, name, blob in entries:
        ft += name.encode("latin-1") + b"\0" + struct.pack("<6I", len(blob), len(blob), 0, d, seed & 0xffffffff, 3) + time
        data += blob
    dt = b"".join(p + b"\0" + bytes(16) for p in dirs)
    head = struct.pack("<4If4I", len(entries), len(dirs), len(ft), len(dt), 1.2, 0, crc32(bytes(ft)), crc32(dt), flags)
    plain = b"RAS\0" + struct.pack("<i", seed) + head
    head = head[:20] + struct.pack("<I", crc32(plain)) + head[24:]
    return b"RAS\0" + struct.pack("<i", seed) + encrypt(head, seed) + encrypt(bytes(ft), seed) + encrypt(dt, seed) + bytes(data)


# ---- native Co-op + Cheats menu pages (rea/map/cheats_menu.md + host/cheats.c + host/files.c) ----------------------------------
# Levels from x_data's 36_levels.txt (LevelName -> section); startup_level and end_combat are not playable on their own.
LEVELS = [("Tutorial", [("tutorial", "LNID_TUTORIAL")]),
          ("Part I", [("part0_level1", "LNID_PART1_PROLOGUE")] + [(n, f"LNID_PART1_CHAPTER{i}") for i, n in enumerate(
              ("part1_level1", "part1_level1b", "part1_level2", "part1_level2b", "part1_level3", "part1_level3b", "part1_level4", "part1_level5", "part1_level6"), 1)]),
          ("Part II", [("part2_level0", "LNID_PART2_PROLOGUE")] + [(n, f"LNID_PART2_CHAPTER{i}") for i, n in enumerate(
              ("part2_level1", "part2_level2", "part2_level2b", "part2_level3", "part2_level4"), 1)]),
          ("Part III", [("part3_level1", "LNID_PART3_PROLOGUE")] + [(n, f"LNID_PART3_CHAPTER{i}") for i, n in enumerate(
              ("part3_level2", "part3_level2b", "part3_level3", "part3_level4", "part3_level5", "part3_level5b", "part3_level6", "part3_level7"), 1)])]

CHAPTER_LIST = [lvl for _, items in LEVELS for lvl, _ in items]  # 26 chapters -> item IDs 200..225

# Custom menu IDs handled by host/cheats.c (outside retail ranges: items 2..6, enabled 5..10, toggles 1..8, pages 1..5).
MENU_ANCHOR = "\t[Menu]\n\t{\n\t\t[Properties]\n\t\tName = GCID_CREDITS;"
MENU_END_ANCHOR = "\t\tToolTip = GCID_QUIT_NO_TIP;\n\t\tID = 0;\n\t}\n"
CHAPTERS_ANCHOR = "\t[Menu]\n\t{\n\t\t[Properties]\n\t\tName = GCID_LOAD;"     # Root: right after New Game
# x_data menu.txt header: 11 Root lines with Chapters need a lower center to clear the logo and stay above the tooltip.
MENU_OFFSET_OLD = "MenuTextOffsetY \t= 265;"
MENU_OFFSET_NEW = "MenuTextOffsetY \t= 274;"
ONINIT_ANCHOR = '\t[Message] String = "maxpayne_gamemode->gm_enablegamelevel( \\"\\", "normal" );";\n'
ONINIT_EXTRA = "".join(ONINIT_ANCHOR.replace("normal", m) for m in ("nightmare", "hell", "timedmode"))
# Options > Sound: the Subtitles toggle (id 24, host/cheats.c) goes right after the effects volume slider.
SUBS_ANCHOR = "\t\t\tID = MENUID_SLIDER_SFXVOLUME;\n\t\t\tTicks =\t25;\n"
# Options: Language item (id 124, host/cheats.c) goes right before Options' Back line (after Sound).
LANG_ANCHOR = "\t\t\tID = 0;\n\t\t}\n\n\t\t[Back]\n\t\tName = GCID_BACK;"


def _item(name, tab, item_id="MENUID_ITEM", tip="", msgs=()):
    t = "\t" * tab
    return (f"{t}[Item]\n{t}{{\n{t}\t[General]\n{t}\tName = {name};\n{t}\tToolTip = \"{tip}\";\n{t}\tID = {item_id};\n" +
            "".join(f'{t}\t[Message] String = "{m}";\n' for m in msgs) + f"{t}}}\n")


def _toggle(name, toggle_id, tab, tip=""):
    t = "\t" * tab
    return f'{t}[Toggle]\n{t}Name = "{name}";\n{t}ToolTip = "{tip}";\n{t}ID = {toggle_id};\n'


def _page(name, head, body, tab, pid=None, tip="", tail=""):
    t = "\t" * tab
    return (f'{t}[Menu]\n{t}{{\n{t}\t[Properties]\n{t}\tName = "{name}";\n{t}\tToolTip = "{tip}";\n{t}\tHeadline = "{head}";\n' +
            (f"{t}\tid = {pid};\n" if pid else "") + body +
            f'{t}\t[Back]\n{t}\tName = GCID_BACK;\n{t}\tToolTip = GCID_BACK_TIP;\n{t}\tID = 0;\n' +
            tail + f'{t}}}\n')


def menu_patch_chapters():
    """Chapters page (id 23) on Root before Load Game; Co-op and Cheats -> Select Chapter (item 103) open it."""
    idx = 200
    chap_body = _item("LNID_TUTORIAL", 2, idx, "Start the tutorial")
    idx += 1
    for part, lv in LEVELS[1:]:
        sub = ""
        for _lvl, lnid in lv:
            sub += _item(lnid, 3, idx, "Jump to this chapter with its starting gear")
            idx += 1
        chap_body += _page(part, part, sub, 2, tip=f"{part} chapters")
    assert idx == 200 + len(CHAPTER_LIST)
    return _page("Jump to Chapter", "Jump to Chapter", chap_body, 1, 23, "Start any chapter with the gear you would carry by then") + "\n"


def menu_patch_pages():
    """Root's Co-op page and Cheats entry, inserted before Credits."""

    # Open Games submenu (id 21): 6 live lobby slots renamed at runtime via P_Text::print + Refresh.
    lobbies_body = "".join(
        _item(f'"{"No Open Games" if i == 0 else ""}"', 3, 110 + i, "Join this game")
        for i in range(6)
    ) + _item('"Refresh"', 3, 116, "Refresh the open games list")
    lobbies_page = _page("Open Games", "Open Games", lobbies_body, 2, 21, "Browse public co-op games")

    # Hidden confirmation page (id 22) placed after Co-op's [Back]; host/cheats.c pops it out of Co-op's visible count
    # and opens it via 0x6317d0 when Host picks a chapter while P2 is not Ready.
    confirm_body = (_item('"Keep Waiting"', 3, 120, "Stay in menu until your partner is ready") +
                    _item('"Start Anyway"', 3, 121, "Load the chapter now and bring your partner in"))
    confirm_page = _page("", "Partner Not Ready", confirm_body, 2, 22)

    # Who can find, stay in and cheat in the host's game: set once, so one level down (id 26) like the game's own Options.
    options_body = (_toggle("Public Game", 20, 3, "Anyone can find your game under Open Games") +
                    _toggle("Kick Idle Partner", 22, 3, "Remove a partner who does nothing for 90 seconds") +
                    _toggle("Share Cheats", 23, 3, "Give both players the host's active cheats"))
    options_page = _page("Host Options", "Host Options", options_body, 2, 26, "Who can join your game and what they share")

    # Get in a game, then start it, then its rules. host/cheats.c renames 100 and 101 with the state and writes the count beside the headline.
    coop_body = (
        _item('"Quick Join"', 2, 100, "Join an open public game right now") +
        lobbies_page +
        _item('"Join by Code"', 2, 102, "Enter a game code or paste an invite link") +
        _item('"Host Game"', 2, 101, "Open a public game for anyone to join") +
        _item('"Select Chapter"', 2, 103, "Pick a chapter to play together") +
        _toggle("Ready", 21, 2, "Signal the host you are ready to play") +
        options_page
    )
    coop_page = _page("Co-op", "Co-op", coop_body, 1, 20, "Play online with a friend - Host a game or join one",
                      tail=confirm_page)
    return coop_page + "\n" + _item('"Cheats"', 1, 122, "Cheats and chapter select (F1)") + "\n"


def menu_patch_subs():
    """Sound page toggle: subtitles of every spoken line, in the visitor's language (web/subs.js)."""
    return "\n" + _toggle("Subtitles", 24, 3, "Show what the characters say as text")


def menu_patch_lang():
    """Options page item: opens the language picker (id 124, host/cheats.c -> web/stop.js MPPickLang)."""
    return "\n" + _item('"Language"', 2, 124, "Choose the language of menus and subtitles")


def menu_patch_cheats():
    """Root's two hidden tail pages. Their native Back lines both return to Root."""
    cheats_body = (
        _toggle("God Mode", 10, 2, "You take no damage - on until the page reloads") +
        _toggle("All Weapons", 11, 2, "Every weapon and ammo - on until the page reloads") +
        _toggle("Infinite Ammo", 12, 2, "Unlimited ammo - on until the page reloads") +
        _toggle("Bullet Time", 13, 2, "Unlimited Bullet Time - on until the page reloads") +
        _toggle("Walk Through Walls", 14, 2, "Walk through walls - on until the page reloads") +
        _item('"Select Chapter"', 2, 103, "Jump to any chapter")
    )
    cheats_page = _page("", "Cheats", cheats_body, 1, 6)
    warning_body = _item('"Continue to Cheats"', 2, 123, "With Share Cheats on, host cheats affect both players")
    warning_page = _page("", "Cheats change gameplay", warning_body, 1, 25)
    return "\n" + cheats_page + "\n" + warning_page


def _c_str(s):
    out = ['"']
    for ch in s:
        if ch == "\\": out.append("\\\\")
        elif ch == '"': out.append('\\"')
        elif ch == "\n": out.append('\\n"\n"')
        elif ch == "\r": out.append("\\r")
        elif ch == "\t": out.append("\\t")
        else: out.append(ch)
    out.append('"')
    return "".join(out)


def chapter_loadouts():
    """Per chapter, the host/jump.c '@inv:' spec (own:weapon=n,...:infinite) from web/loadout.js (tools/loadout_table.py), "" if none."""
    import json
    src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web", "loadout.js")).read()
    table = json.loads(src[src.index("{"):src.rindex("}") + 1])
    return [":".join((",".join(t["own"]), ",".join(f"{w}={n}" for w, n in t["ammo"].items()), ",".join(t["inf"])))
            if (t := table.get(lvl)) else "" for lvl in CHAPTER_LIST]


def menu_patch_inc():
    """C header fragment (build/gen/menu_patch.inc) included by host/files.c and host/cheats.c."""
    pages = menu_patch_pages().replace("\n", "\r\n")
    anchor = MENU_ANCHOR.replace("\n", "\r\n")
    end_anchor = MENU_END_ANCHOR.replace("\n", "\r\n")
    cheats = menu_patch_cheats().replace("\n", "\r\n")
    chapters = menu_patch_chapters().replace("\n", "\r\n")
    chapters_anchor = CHAPTERS_ANCHOR.replace("\n", "\r\n")
    oninit_anchor = ONINIT_ANCHOR.replace("\n", "\r\n")
    oninit_extra = ONINIT_EXTRA.replace("\n", "\r\n")
    subs_anchor = SUBS_ANCHOR.replace("\n", "\r\n")
    subs = menu_patch_subs().replace("\n", "\r\n")
    lang_anchor = LANG_ANCHOR.replace("\n", "\r\n")
    lang_anchor_head = "\t\t\tID = 0;\r\n\t\t}\r\n"
    lang = menu_patch_lang().replace("\n", "\r\n")
    chaps = ", ".join(f'"{lvl}"' for lvl in CHAPTER_LIST)
    loads = ", ".join(f'"{s}"' for s in chapter_loadouts())
    return (
        "// GENERATED by tools/ras.py menu_patch_inc() via tools/recomp/build.py: do not edit.\n"
        f"#define MENU_CHAPTER_COUNT {len(CHAPTER_LIST)}\n"
        f"static const char *const MENU_CHAPTERS[{len(CHAPTER_LIST)}] = {{{chaps}}};\n"
        f"static const char *const MENU_CHAPTER_LOADOUT[{len(CHAPTER_LIST)}] = {{{loads}}};\n"
        f"static const char MENU_PATCH_ANCHOR[] = {_c_str(anchor)};\n"
        f"static const char MENU_PATCH_PAGES[] = {_c_str(pages)};\n"
        f"static const char MENU_PATCH_END_ANCHOR[] = {_c_str(end_anchor)};\n"
        f"static const char MENU_PATCH_CHEATS[] = {_c_str(cheats)};\n"
        f"static const char MENU_PATCH_ONINIT_ANCHOR[] = {_c_str(oninit_anchor)};\n"
        f"static const char MENU_PATCH_ONINIT_EXTRA[] = {_c_str(oninit_extra)};\n"
        f"static const char MENU_PATCH_CHAPTERS_ANCHOR[] = {_c_str(chapters_anchor)};\n"
        f"static const char MENU_PATCH_CHAPTERS_PAGE[] = {_c_str(chapters)};\n"
        f"static const char MENU_PATCH_SUBS_ANCHOR[] = {_c_str(subs_anchor)};\n"
        f"static const char MENU_PATCH_SUBS[] = {_c_str(subs)};\n"
        f"static const char MENU_PATCH_LANG_ANCHOR[] = {_c_str(lang_anchor)};\n"
        f"static const char MENU_PATCH_LANG_HEAD[] = {_c_str(lang_anchor_head)};\n"
        f"static const char MENU_PATCH_LANG[] = {_c_str(lang)};\n"
        f"static const char MENU_PATCH_OFFSET_OLD[] = {_c_str(MENU_OFFSET_OLD)};\n"
        f"static const char MENU_PATCH_OFFSET_NEW[] = {_c_str(MENU_OFFSET_NEW)};\n"
    )


def cheats_menu(text):
    """x_data's menu.txt (\\data\\menu\\, CRLF): menu center lowered, difficulties unlocked, Chapters (id 23) before
    Load Game, Subtitles toggle on Options > Sound, Language item in Options, Co-op and the Cheats entry before Credits, hidden Cheats pages at the end of Root.
    Same order and bytes as host/files.c init_virtual_menu."""
    t = text.replace("\r\n", "\n")
    assert all(t.count(a) == 1 for a in (MENU_OFFSET_OLD, ONINIT_ANCHOR, CHAPTERS_ANCHOR, SUBS_ANCHOR, LANG_ANCHOR, MENU_ANCHOR, MENU_END_ANCHOR))
    t = t.replace(MENU_OFFSET_OLD, MENU_OFFSET_NEW)
    t = t.replace(ONINIT_ANCHOR, ONINIT_ANCHOR + ONINIT_EXTRA)
    t = t.replace(CHAPTERS_ANCHOR, menu_patch_chapters() + CHAPTERS_ANCHOR)
    t = t.replace(SUBS_ANCHOR, SUBS_ANCHOR + menu_patch_subs())
    t = t.replace(LANG_ANCHOR, "\t\t\tID = 0;\n\t\t}\n" + menu_patch_lang() + "\n\t\t[Back]\n\t\tName = GCID_BACK;")
    t = t.replace(MENU_ANCHOR, menu_patch_pages() + MENU_ANCHOR)
    t = t.replace(MENU_END_ANCHOR, MENU_END_ANCHOR + menu_patch_cheats())
    return t.replace("\n", "\r\n").encode("latin-1")


def cheats_archive(game):
    """a_cheats.ras: just the patched menu.txt. It sorts before x_data.ras, and a loose or earlier archive wins a path (rea/map/ras_overlay.md)."""
    f, seed, ver, files, dt = read(os.path.join(game, "x_data.ras"))
    try:
        menu = next((x for x in files if x["name"].lower() == "menu.txt" and x["dir"] == 349), None)
        if menu is None:                        # a localized/other build: name the file the Cheats page is built from
            raise ValueError(f"{game}/x_data.ras: no menu.txt in dir 349 (the Cheats page source)")
        return write([(2, "menu.txt", cheats_menu(extract(f, menu).decode("latin-1")))], [b"\\", b"\\data\\", b"\\data\\menu\\"])
    finally:
        f.close()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__.strip().splitlines()[-1])
    try:
        if len(sys.argv) > 3 and sys.argv[2] == "cheats":      # ras.py <game dir> cheats <out.ras>
            with open(sys.argv[3], "wb") as out:
                out.write(cheats_archive(sys.argv[1]))
            sys.exit(0)
        f, seed, ver, files, dt = read(sys.argv[1])
    except (OSError, ValueError, struct.error) as exc:          # one line, not a traceback from inside the parser
        sys.exit(f"ras: {exc}")
    cmd = sys.argv[2] if len(sys.argv) > 2 else "list"
    print(f"{sys.argv[1]}: version {ver:.1f}, {len(files)} files", file=sys.stderr)
    if cmd == "list":
        for x in files:
            print(f"{x['offset']}\t{x['stored']}\t{x['size']}\tm{x['method']}\td{x['dir']}\t{x['name']}")
    elif cmd == "extract":
        out, suffix = sys.argv[3], (sys.argv[4] if len(sys.argv) > 4 else "").lower()
        os.makedirs(out, exist_ok=True)
        for x in files:
            if suffix and not x["name"].lower().endswith(suffix):
                continue
            open(os.path.join(out, f"{x['dir']}_{x['name']}"), "wb").write(extract(f, x))
