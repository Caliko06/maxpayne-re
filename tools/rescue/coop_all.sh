#!/bin/bash
# Each side of an online pair loses its GPU, in play and while a level loads: two pairs at a time (one while the machine is loaded over 2 per core), one verdict line each, logs and pictures of both
# sides in build/early/. Exit 1 if any does not come back. tools/rescue/coop_all.sh <package> [first port, 20 used] [cases...]   (_kill: Chrome's GPU process really dies)
D=$1 P=${2:-5800}; shift 2; W=${*:-host_play client_play host_load client_load}; mkdir -p build/early; export D
one() { [ "$(df -g "$PWD" | awk 'NR==2{print $4}')" -ge "${MIN_GB:-15}" ] || { echo "$2: NOT RUN, disk under ${MIN_GB:-15} GB"; return 1; }
  local c=${2%_kill}; [ "$c" = "$2" ] || export KILL=1
  node tools/rescue/coop.mjs "$D" ${c%_*} ${c#*_} "$1" > "build/early/coop_$2.txt" 2>&1; r=$?; echo "$2: exit $r, $(tail -1 "build/early/coop_$2.txt" | cut -c1-420)"; return $r; }
L=$(uptime | sed 's/.*averages*: *//' | cut -d. -f1 | cut -d, -f1); N=2; [ "$L" -gt $((2 * $(getconf _NPROCESSORS_ONLN))) ] && N=1
export -f one; i=0; for w in $W; do echo "$((P + 5 * i++)) $w"; done | xargs -P $N -L 1 bash -c 'one $0 $1'
