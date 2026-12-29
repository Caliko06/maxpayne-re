#!/usr/bin/env python3
"""Single-table builder and validator for all 12 languages: tools/lang.tsv -> web/menu_<lang>.json.

tools/lang.tsv holds every menu string (GCID_*, LNID_*, port entries, co-op card) and every web page string (T() in web/stop.js)
with one column per language (en plus every shipped translation). Adding a language = adding one column to tools/lang.tsv and
running `python3 tools/menu_lang.py --build`. check_contracts.py runs this in check mode.
Usage: python3 tools/menu_lang.py [--build] [game dir]
"""
import csv, json, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import menu_font, ras

TSV = os.path.join(ROOT, "tools", "lang.tsv")


def read(p):
    with open(os.path.join(ROOT, p), encoding="utf-8") as f:
        return f.read()


def load_table():
    """Returns (langs, menu_rows, game_rows, page_rows) where langs excludes 'en' and rows map key -> {lang: text}."""
    with open(TSV, encoding="utf-8", newline="") as f:
        r = csv.reader(f, delimiter="\t")
        header = next(r)
        assert header[:3] == ["scope", "key", "en"], f"bad header in tools/lang.tsv: {header[:3]}"
        langs = tuple(header[3:])
        menu, game, page = {}, {}, {}
        for line_no, row in enumerate(r, 2):
            if not row or row[0].startswith("#"):
                continue
            if len(row) != len(header):
                raise SystemExit(f"tools/lang.tsv:{line_no}: expected {len(header)} columns, got {len(row)}")
            scope, key = row[0], row[1]
            vals = dict(zip(header[2:], row[2:]))
            if scope == "menu":
                menu[key] = vals
            elif scope == "game":
                game[key] = vals
            else:
                page[key] = vals
    return langs, menu, game, page


def port_keys():
    """(keys of the static pages, keys printed at run time through a fixed buffer)"""
    pages = ras.menu_patch_chapters() + ras.menu_patch_pages() + ras.menu_patch_subs() + ras.menu_patch_cheats() + ras.menu_patch_lang()
    static = set(re.findall(r'(?:Name|ToolTip|Headline) = "([^"]+)";', pages))
    c, js = read("host/cheats.c"), read("web/coop.js")
    live = set()
    for call in re.findall(r'menu_tr\(((?:[^()"]|"[^"]*"|\([^()"]*\))*)\)', c):
        live |= set(re.findall(r'"([^"]+)"', call))
    live |= set(re.findall(r'"([^"]+)"', c.split("CHEAT_BASE_TIPS[5] = {", 1)[1].split("};", 1)[0]))
    block = js.split("function formatLobbyLabel", 1)[1].split("function syncMenuBridge", 1)[0]
    live |= {s for s in re.findall(r"'([^'\n]*)'", block) if s not in ("host", "client", "-", "")} | {"Game open - waiting for a player", "No Open Games", "Part", "Ch.", "Prologue", "Tutorial"}
    card = js.split("function drawLobby", 1)[1].split("function draw()", 1)[0]          # the open-games card
    live |= set(re.findall(r"\['\.[^']+', '([^']+)'\]", card)) | {s for call in re.findall(r"\bL\(([^()]*)\)", card) for s in re.findall(r"'([^']+)'", call)}
    return static, live


def page_keys():
    """The keys of web/stop.js PAGE_EN and every T('...') of the page."""
    js = read("web/stop.js")
    keys = set(re.findall(r"(?:^|[ ,{])(\w+): '", js.split("const PAGE_EN = {", 1)[1].split("\n};", 1)[0], flags=re.M))
    for f in ("web/index.html", "web/resume.js", "web/touch.js", "web/screens.js", "web/input.js", "web/audio.js", "web/hint.js", "web/coop.js"):
        keys |= {k.replace("\\'", "'") for k in re.findall(r"(?:\b[TP]\(|\bsay\('[^']+', )'((?:[^'\\]|\\.)*)'\s*[,)]", read(f))}
    return keys


def build_lang(lang, menu_rows, game_rows, page_rows):
    """Build the dict for web/menu_<lang>.json from the unified table and shared font bank."""
    out = {}
    chars = set()
    for rows in (menu_rows, game_rows):
        for k, vals in rows.items():
            v = vals[lang]
            out[k] = v
            chars |= set(v)
    cp_str, glyphs = menu_font.pack(chars)
    if cp_str:
        out["_cp"] = cp_str
    out |= glyphs
    out["page"] = {k: vals[lang] for k, vals in page_rows.items()}
    return out


def build_en_inc(menu_rows, game_rows):
    """Build host/menulang_en.h: sorted English -> key table for runtime language patching of an English snapshot."""
    pairs = {}
    for rows in (menu_rows, game_rows):
        for k, vals in rows.items():
            en = vals["en"]
            if k != en and en not in pairs:
                pairs[en] = k
    esc = lambda s: s.replace("\\", "\\\\").replace('"', '\\"')
    lines = ["// Generated from tools/lang.tsv by tools/menu_lang.py --build. Do not edit.",
             "static const struct { const char *en, *k; } MENULANG_EN[] = {"]
    for en, k in sorted(pairs.items()):
        lines.append(f'    {{"{esc(en)}", "{esc(k)}"}},')
    lines.append("};")
    return "\n".join(lines) + "\n"


def write_all():
    langs, menu_rows, game_rows, page_rows = load_table()
    for lang in langs:
        obj = build_lang(lang, menu_rows, game_rows, page_rows)
        out_path = os.path.join(ROOT, "web", f"menu_{lang}.json")
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=0)
            f.write("\n")
    with open(os.path.join(ROOT, "host", "menulang_en.h"), "w", encoding="utf-8") as f:
        f.write(build_en_inc(menu_rows, game_rows))
    return langs


def problems(game=None):
    bad = []
    langs, menu_rows, game_rows, page_rows = load_table()
    static, live = port_keys()
    want_page = page_keys()
    bad += [f"tools/lang.tsv: page: '{k}' is missing or not used" for k in sorted(want_page ^ set(page_rows))]
    ids = {k for k in menu_rows if re.match(r"(GCID|LNID)_", k)}
    if game:
        f, _, _, files, _ = ras.read(os.path.join(game, "x_data.ras"))
        x = next(x for x in files if x["name"].lower() == "menu.txt" and x["dir"] == 349)
        text = re.sub(r"//[^\n]*|/\*.*?\*/", "", ras.extract(f, x).decode("latin-1"), flags=re.S)
        f.close()
        ids |= set(re.findall(r"\bGCID_\w+", text))
    want_menu = ids | static | live
    bad += [f"tools/lang.tsv: menu: no '{k}'" for k in sorted(want_menu - set(menu_rows))]
    bad += [f"tools/lang.tsv: menu: '{k}' is no string of the menu" for k in sorted(set(menu_rows) - want_menu)]
    overlap = set(menu_rows) & set(game_rows)
    bad += [f"tools/lang.tsv: game: '{k}' collides with menu key" for k in sorted(overlap)]
    for lang in langs:
        at = f"web/menu_{lang}.json"
        for k, vals in page_rows.items():
            if not vals[lang].strip():
                bad.append(f"tools/lang.tsv: {lang}: page '{k}' is empty")
            if sorted(re.findall(r"\{\w+\}", vals["en"])) != sorted(re.findall(r"\{\w+\}", vals[lang])):
                bad.append(f"tools/lang.tsv: {lang}: page '{k}': other {{name}} parts than the English")
        for k, vals in menu_rows.items():
            v = vals[lang]
            odd = (set(v) - menu_font.SUPPORTED) | (set(v) & set('"\t\n\\'))
            if odd or not v.strip():
                bad.append(f"tools/lang.tsv: {lang}: '{k}': unsupported menu chars {sorted(odd)}")
            if sorted(re.findall(r"%.|\{\w+\}", k)) != sorted(re.findall(r"%.|\{\w+\}", v)):
                bad.append(f"tools/lang.tsv: {lang}: '{k}': other %u or {{name}} parts than the English")
            if k in live and len(v) > 95:
                bad.append(f"tools/lang.tsv: {lang}: '{k}': {len(v)} letters, 95 fit")
        for k, vals in game_rows.items():
            v = vals[lang]
            odd = (set(v) - menu_font.SUPPORTED) | (set(v) & set('"\t\n\\'))
            if odd or not v.strip():
                bad.append(f"tools/lang.tsv: {lang}: game '{k}': unsupported chars {sorted(odd)}")
            if sorted(re.findall(r"#[A-Z]+#|%.", vals["en"])) != sorted(re.findall(r"#[A-Z]+#|%.", v)):
                bad.append(f"tools/lang.tsv: {lang}: game '{k}': other #TOKEN# or %i parts than the English")
        for act in ("Host Game", "Leave Game", "End Co-op"):
            if len(menu_rows.get(act, {}).get(lang, "")) > 31:
                bad.append(f"tools/lang.tsv: {lang}: '{act}': MenuBridge.action_text holds 31 letters")
        try:
            expected = build_lang(lang, menu_rows, game_rows, page_rows)
        except ValueError as e:
            bad.append(f"{at}: {e}")
            continue
        path = os.path.join(ROOT, at)
        if not os.path.exists(path):
            bad.append(f"{at}: missing, run python3 tools/menu_lang.py --build")
        elif json.loads(read(at)) != expected:
            bad.append(f"{at}: differs from tools/lang.tsv + tools/menu_font.py, run python3 tools/menu_lang.py --build")
    # Verify host/menulang_en.h matches tools/lang.tsv
    inc_at = "host/menulang_en.h"
    inc_path = os.path.join(ROOT, inc_at)
    want_inc = build_en_inc(menu_rows, game_rows)
    if not os.path.exists(inc_path) or read(inc_at) != want_inc:
        bad.append(f"{inc_at}: differs from tools/lang.tsv, run python3 tools/menu_lang.py --build")
    # Verify web/index.html lists every language from tools/lang.tsv
    idx = read("web/index.html")
    m = re.search(r"MP_LANGS\s*=\s*\[([^\]]+)\]", idx)
    if not m or set(re.findall(r"'(\w+)'", m.group(1))) != {"en", *langs}:
        bad.append("web/index.html: MP_LANGS does not match tools/lang.tsv columns")
    return bad


if __name__ == "__main__":
    args = sys.argv[1:]
    if "--build" in args:
        langs = write_all()
        args.remove("--build")
        print(f"built {len(langs)} languages: {', '.join(langs)}")
    out = problems(args[0] if args else None)
    langs, _, _, _ = load_table()
    print("\n".join(out) or f"menu_lang: {', '.join(langs)} ok")
    sys.exit(1 if out else 0)
