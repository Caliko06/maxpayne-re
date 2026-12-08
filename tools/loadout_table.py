#!/usr/bin/env python3
"""Per-chapter loadout table for a chapter entered directly ("a player who picked up everything").
Source of truth = the game data only, read from the OWNER's archives (no guessing from names):
  - item types  : x_data.ras d11 (Level_Items/<type>.txt): OnFirstPickup / OnPickUp messages, amounts are the
                  3_level_items.h macros (HIGH difficulty values; the engine scales them, 0x699570 n * AmmoFoundMultiplier)
  - weapon pools: x_data.ras d310 (InventoryID, Pocketsize) + 3_weaponid.h / 3_shooting.h macros
  - placed items: each .ldb object record is `\\r\\x14\\x00 \\r\\x14<len><type> \\r\\x14<len><::object name>`; the TYPE string
                  (not the object name, which designers copied around) selects the item type
  - scripted gives: player->c_removeallweapons / c_pickupweapon / c_pickupammo / c_setinfiniteammo lines, read from the
                  .ldb at the offsets in PHASES (offsets are the ones rea/map/levels/*.md cite)
Engine semantics used (rea/map/names/MaxPayne.exe.tsv, rea/map/gameplay.md:237):
  C_RemoveAllWeapons(x) 0x6992f0 zeroes every pool and owned flag and keeps x owned with infinite ammo;
  C_PickupWeapon 0x699120 = owned flag only; C_PickupAmmo 0x699570 adds n * AmmoFoundMultiplier, clamped to Pocketsize.
Model: chapter K starts with the state left by chapters before K in story order; inside a chapter the ordered scripted phases
run first (start strip, early cutscene resets), then every placed pickup is taken (clamped to Pocketsize).
Not counted (UNKNOWN, see rea/map/loadout.md): weapons only carried by enemies.
Usage: python3 tools/loadout_table.py <game dir> [--out web/loadout.js] [--tsv rea/map/loadout.tsv]"""
import json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ras

ORDER = ("part0_level1 part1_level1 part1_level1b part1_level2 part1_level2b part1_level3 part1_level3b part1_level4 "
         "part1_level5 part1_level6 part2_level0 part2_level1 part2_level2 part2_level2b part2_level3 part2_level4 "
         "part3_level1 part3_level2 part3_level2b part3_level3 part3_level4 part3_level5 part3_level5b part3_level6 "
         "part3_level7").split()
LDB = {'part0': 'x_level1', 'part1': 'x_level1', 'part2': 'x_level2', 'part3': 'x_level3'}

# Scripted player phases in level order: (lo, hi) offsets into the RAS-extracted .ldb. Each cites its level md.
# Everything not listed here (no player->c_* weapon line in the level) is placed pickups only.
PHASES = {
    'part0_level1': [(14034604, 14034700),   # ::startroom::startFSM start: strip, painkiller flag (part0_level1.md)
                     (14035612, 14035800)],  # ::startroom::t_hell: reset(beretta), beretta + 99 rounds
    'part1_level1': [(27604052, 27604100),   # ::startroom::post_process strips Max (part1_level1.md)
                     (31306219, 31306480)],  # st01 cutscene: reset(beretta), 40 beretta, leadpipe inf, painkiller
    'part2_level0': [(14929947, 14930000)],  # ::StartRoom::fsm_start (part2_level0.md)
    'part2_level1': [(28977029, 28977130),   # ::boiler_room::startup_fsm: strip, painkiller, leadpipe inf
                     (29721794, 29721800)],  # ::boiler_room::camera3.DO: reset(baseballbat) (part2_level1.md)
    'part3_level1': [(25780093, 25780200),   # start: strip, painkiller (part3_level1.md)
                     (26057711, 26058100)],  # exit block Camera_Last Animation_0 -> gm_init(part3_level2); wins over the RedMaze resets
    'part3_level2': [(17119335, 17119400)],  # player->c_pickupweapon(painkiller)
    'part3_level6': [(23017756, 23018990)],  # ::StartRoom::FSM_Startup full kit (part3_level6.md)
}
# Chapters whose own start script strips Max before anything else: a direct entry gets nothing from the table there.
START_STRIPS = {'part0_level1', 'part1_level1', 'part2_level0', 'part2_level1', 'part3_level1'}

OPRX = re.compile(rb'player->c_(removeallweapons|pickupweapon|pickupammo|setinfiniteammo)\(([^)]*)\)', re.I)


def macros(text):
    d = {}
    for m in re.finditer(r'#define\s+(\w+)\s+([^\r\n/]+)', text):
        d[m.group(1).upper()] = m.group(2).strip()
    return d


def expand(v, mac):
    v = v.strip()
    return int(mac.get(v.upper(), v)) if not re.fullmatch(r'-?\d+', v) else int(v)


def load(game):
    ras_ = lambda n: ras.read(os.path.join(game, n + '.ras'))
    f, _, _, files, _ = ras_('x_data')
    data = {}
    for x in files:
        data.setdefault(x['dir'], {})[x['name']] = ras.extract(f, x).decode('latin-1')
    mac = {}
    for n in ('weaponid.h', 'shooting.h', 'level_items.h'):
        mac.update(macros(data[3][n]))
    return f, data, mac


def main():
    args = sys.argv[1:]
    game = args[0]
    opt = dict(zip(args[1::2], args[2::2]))
    out, tsv = opt.get('--out', 'web/loadout.js'), opt.get('--tsv', 'rea/map/loadout.tsv')
    _, data, mac = load(game)

    # weapon table: name -> (pool InventoryID, Pocketsize); pool canonical name = first weapon with that pool
    weap, pools = {}, {}
    for name, txt in data[310].items():
        w = name[:-4].lower()
        inv = re.search(r'InventoryID\s*=\s*(\w+)', txt, re.I)
        pk = re.search(r'Pocketsize\s*=\s*(\w+)', txt, re.I)
        if inv and pk:
            weap[w] = (expand(inv.group(1), mac), expand(pk.group(1), mac))
    # item types (d11): messages of OnFirstPickup / OnPickUp
    items = {}
    for name, txt in data[11].items():
        t = name[:-4].lower()
        d = {'match': re.search(r'MatchingWeaponID\s*=\s*(\w+)', txt).group(1)}
        for sec in ('OnFirstPickup', 'OnPickUp'):
            body = re.search(r'\[%s\]\s*\{(.*?)\}' % sec, txt, re.S).group(1)
            ops = []
            for s in re.findall(r'string\s*=\s*"(.*?)";\s*(?:\r?\n|$)', body):
                s = s.replace('" ', '').replace(' "', '').replace('"', '')
                m = re.search(r'c_pickupweapon\(\s*(\w+)\s*\)', s, re.I)
                if m: ops.append(('own', m.group(1).lower())); continue
                m = re.search(r'c_pickupammo\(\s*(\w+)\s*,\s*(\w+)\s*\)', s, re.I)
                if m: ops.append(('ammo', m.group(1).lower(), expand(m.group(2), mac)))
            d[sec] = ops
        items[t] = d
    wid = {k[len('WEAPONID_'):].lower(): int(v) for k, v in mac.items() if k.startswith('WEAPONID_')}
    id2w = {v: k for k, v in wid.items()}
    for t, d in items.items():
        d['match'] = id2w[expand(d['match'], mac)]

    rx = re.compile(rb'\r\x14\x00\r\x14(.)([A-Za-z0-9_]+)\r\x14(.)(::[^\r\x00]+)', re.S)
    st = {'owned': set(), 'ammo': {}, 'inf': set()}
    pool_of = lambda w: weap[w][0]
    canon = {}
    for w, (p, _) in sorted(weap.items(), key=lambda kv: wid.get(kv[0], 99)):
        canon.setdefault(p, w)
    cap = lambda w: weap[w][1]

    def reset(keep):
        st['owned'] = set() if keep == 'empty' else {keep}
        st['ammo'] = {}
        st['inf'] = {keep}

    def own(w): st['owned'].add(w)

    def ammo(w, n):
        p = pool_of(w)
        st['ammo'][p] = min(cap(w), st['ammo'].get(p, 0) + n)

    def apply(op):
        k = op[0]
        if k == 'removeallweapons': reset(op[1])
        elif k == 'pickupweapon': own(op[1])
        elif k == 'pickupammo': ammo(op[1], op[2])
        elif k == 'setinfiniteammo':
            (st['inf'].add if op[2] else st['inf'].discard)(op[1])
        elif k == 'own': own(op[1])
        elif k == 'ammo': ammo(op[1], op[2])

    table, rows, detail = {}, [], {}
    for lv in ORDER:
        entry = {'owned': sorted(st['owned']), 'ammo': {canon[p]: n for p, n in sorted(st['ammo'].items())},
                 'infinite': sorted(st['inf']), 'wiped_by_start': lv in START_STRIPS}
        table[lv] = entry
        f, _, _, files, _ = ras.read(os.path.join(game, LDB[lv[:5]] + '.ras'))
        x = next(y for y in files if y['name'].lower() == lv + '.ldb')
        b = ras.extract(f, x)
        got = []
        # scripted phases, ordered
        for lo, hi in PHASES.get(lv, []):
            seg = [(m.start(), m) for m in OPRX.finditer(b, lo, hi + 80) if lo <= m.start() <= hi]
            assert seg, (lv, lo, hi, 'no scripted player line found: offsets are stale')
            for off, m in seg:
                kind, a = m.group(1).decode().lower(), [s.strip().lower() for s in m.group(2).decode().split(',')]
                if kind == 'removeallweapons': op = (kind, a[0])
                elif kind == 'pickupweapon': op = (kind, a[0])
                elif kind == 'pickupammo': op = (kind, a[0], int(a[1]))
                else: op = (kind, a[0], a[1] == 'true')
                apply(op); got.append(f'{off}:{kind}({",".join(a)})')
        # placed pickups
        placed = []
        for m in rx.finditer(b):
            t = m.group(2).decode().lower()
            if t in items and m.group(1)[0] == len(m.group(2)):
                placed.append((m.start(), t, m.group(4)[:m.group(3)[0]].decode('latin-1')))
        seen = set()
        for off, t, nm in placed:
            if nm in seen: continue
            seen.add(nm)
            sec = 'OnPickUp' if items[t]['match'] in st['owned'] and items[t]['match'] != 'painkiller' else 'OnFirstPickup'
            if t == 'medipack_small': sec = 'OnPickUp'
            for op in items[t][sec]: apply(op)
        cnt = {}
        for _, t, _ in placed: cnt[t] = cnt.get(t, 0) + 1
        detail[lv] = {'scripted': got, 'placed': dict(sorted(cnt.items()))}
        end = {'owned': sorted(st['owned']), 'ammo': {canon[p]: n for p, n in sorted(st['ammo'].items())}}
        rows.append((lv, entry, detail[lv], end))

    # web/loadout.js: only chapters that keep what is given (a start script that strips Max wins, so nothing is sent there)
    js = {lv: {'own': e['owned'], 'ammo': e['ammo'], 'inf': e['infinite']} for lv, e in table.items() if not e['wiped_by_start']}
    assert all('beretta' in e['own'] and 'beretta' not in e['inf'] for e in js.values()), 'host/jump.c inv_line keeps the beretta'
    with open(out, 'w') as o:
        o.write('// GENERATED by tools/loadout_table.py from the game data (rea/map/loadout.md): do not edit.\n'
                '// Inventory a chapter entered directly starts with = what the chapters before it left (a player who picked up everything).\n'
                'window.MP_LOADOUT = ' + json.dumps(js, indent=1, sort_keys=True) + ';\n')
    with open(tsv, 'w') as t:
        t.write('chapter\twiped_by_start\towned_at_entry\tammo_at_entry(pool weapon=n, cap Pocketsize)\tinfinite\tscripted_phases(@offset)\tplaced_items\n')
        for lv, e, d, _ in rows:
            t.write('\t'.join([lv, 'yes' if e['wiped_by_start'] else '', ' '.join(e['owned']),
                               ' '.join(f'{k}={v}' for k, v in e['ammo'].items()), ' '.join(e['infinite']),
                               ' '.join(d['scripted']), ' '.join(f'{k}x{v}' for k, v in d['placed'].items())]) + '\n')
    print(open(tsv).read())


if __name__ == '__main__':
    main()
