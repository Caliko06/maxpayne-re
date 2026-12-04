#!/bin/sh
# Sweeps every level across this Mac and a second Mac, then merges both reports.
# Odd-position levels run here, even-position ones on the remote. Extra args pass through.
set -u
cd "$(dirname "$0")/.." || exit 1
REMOTE=${MP_REMOTE:-angel1@100.123.252.86}
KEY=${MP_REMOTE_KEY:-$HOME/.ssh/id_air}
RSH="ssh -o BatchMode=yes -i $KEY"
DRY=0; Q=''; LA=''
for a in "$@"; do
  if [ "$a" = --dry-run ]; then DRY=1; continue; fi
  Q="$Q '$(printf '%s' "$a" | sed "s/'/'\\\\''/g")'"; LA="$LA $a"
done
LEVELS=$(awk -F'\t' '!seen[$1]++ {print $1}' web/level_hint.tsv)
i=0; L=''; R=''
for lv in $LEVELS; do
  i=$((i+1))
  if [ $((i % 2)) -eq 1 ]; then L=${L:+$L,}$lv; else R=${R:+$R,}$lv; fi
done
STAMP=$(date +%Y%m%d-%H%M%S)
OUT=out/sweep_all/$STAMP
if [ "$DRY" -eq 1 ]; then
  printf 'local levels:  %s\nremote levels: %s\n' "$L" "$R"
  printf 'local  : node tools/sweep.mjs --levels %s%s\n' "$L" "$LA"
  printf 'remote : %s %s "%s"\n' "$RSH" "$REMOTE" \
    "cd \$HOME/mp/repo && PATH=\$HOME/mp/node/bin:\$PATH node tools/sweep.mjs --levels $R$Q"
  exit 0
fi
mkdir -p "$OUT" out/sweep_remote || exit 1
rsync -a -e "$RSH" --exclude rea --exclude ghidra --exclude hopper --exclude __pycache__ tools/ "$REMOTE:mp/repo/tools/" || exit 1
rsync -a -e "$RSH" --exclude 'out/maxpayne.wasm.br' web/ "$REMOTE:mp/repo/web/" || exit 1
node tools/sweep.mjs --levels "$L" "$@" > "$OUT/local.log" 2>&1 &
LPID=$!
RPID=$($RSH "$REMOTE" "cd \$HOME/mp/repo || exit 1; PATH=\$HOME/mp/node/bin:\$PATH nohup node tools/sweep.mjs --levels $R$Q > \$HOME/mp/sweep_all-$STAMP.log 2>&1 & echo \$!")
printf 'local pid %s, remote pid %s, stamp %s\n' "$LPID" "$RPID" "$STAMP"
while $RSH "$REMOTE" "kill -0 $RPID 2>/dev/null"; do sleep 30; done
wait "$LPID"; LOCAL_RC=$?
LDIR=$(head -1 "$OUT/local.log" 2>/dev/null)
RDIR=$($RSH "$REMOTE" "head -1 \$HOME/mp/sweep_all-$STAMP.log" 2>/dev/null)
RDST=out/sweep_remote/${RDIR##*/}
if [ -n "$RDIR" ]; then rsync -a -e "$RSH" "$REMOTE:$RDIR/" "$RDST/" || exit 1; fi
FAILS=$(python3 -I - "$LDIR" "$RDST" "$OUT" <<'PY'
import json, os, sys
l, r, o = sys.argv[1:4]
def load(d):
    f = os.path.join(d, 'results.json')
    return json.load(open(f)) if d and os.path.exists(f) else {'options': {}, 'results': []}
a, b = load(l), load(r)
rows = [dict(x, machine='local', base=l) for x in a['results']]
rows += [dict(x, machine='remote', base=r) for x in b['results']]
os.makedirs(o, exist_ok=True)
json.dump({'options': a['options'], 'results': [{k: v for k, v in x.items() if k != 'base'} for x in rows]}, open(o + '/results.json', 'w'), indent=2)
def td(v): return '<td>%s</td>' % ('-' if v is None or v == '' else v)
def shot(x, k):
    p = x.get('screenshots', {}).get(k)
    if not p: return '<td>-</td>'
    q = os.path.relpath(os.path.join(x['base'], p), o)
    return '<td><a href="%s"><img src="%s" alt="%s"></a></td>' % (q, q, k)
cols = ('machine', 'level', 'status', 'reason', 'inControlSeconds', 'fpsP50', 'fpsP1', 'worstFrameMs', 'deaths', 'exit')
tr = ''.join('<tr class="%s">' % x.get('status') + ''.join(td(x.get(c)) for c in cols) + ''.join(shot(x, k) for k in ('control', 'mid', 'end')) + '</tr>' for x in rows)
head = ('Machine', 'Level', 'Status', 'Reason', 'Control (s)', 'FPS p50', 'FPS p1', 'Worst (ms)', 'Deaths', 'Exit', 'Control', 'Mid', 'End')
open(o + '/report.html', 'w').write('<!doctype html><meta charset="utf-8"><title>Sweep all</title><style>td,th{border:1px solid #ccc;padding:6px}img{width:140px}</style><h1>Sweep all</h1><table><tr>' + ''.join('<th>%s</th>' % h for h in head) + '</tr>' + tr + '</table>')
print(sum(1 for x in rows if x.get('status') == 'FAIL'))
PY
)
[ -n "$FAILS" ] || FAILS=1
printf 'merged report: %s/report.html (%s FAIL, local rc %s)\n' "$OUT" "$FAILS" "$LOCAL_RC"
exit "$FAILS"
