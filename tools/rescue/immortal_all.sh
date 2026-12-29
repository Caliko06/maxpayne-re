#!/bin/bash
# tools/rescue/immortal.mjs at every moment, three at a time, one server each: tools/rescue/immortal_all.sh <package> [first port] [moments...]
# <moment>[_gl|_lite][_kill][_hang][_next]: WebGL 2, the in-app engine, a dead GPU process, a hang that goes on in WebGL 2, then another level; a number after a colon repeats the loss in one session (play:3).
D=$1 P=${2:-5721}; shift 2; W=${*:-play comic scene load pause play_kill}; mkdir -p build/early; export D
one() { local p=$1 w=${2%:*} n=1 q=; [[ $2 == *:* ]] && n=${2#*:}; [[ $w == *_gl* ]] && q='&gl=webgl2'; [[ $w == *_lite* ]] && q="$q&engine=lite"; [[ $w == *_kill* ]] && export KILL=1; [[ $w == *_hang* ]] && q="$q&gpuhang=1"; [[ $w == *_next* ]] && export NEXT=part1_level2
  while lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null; do p=$((p + 20)); done
  node tools/startup_weight.mjs "$D" --serve --port $p >/dev/null 2>&1 & s=$!; sleep 1.5
  node tools/rescue/immortal.mjs http://localhost:$p ${w%%_*} $n "$q" > build/early/imm_$w.txt 2>&1; r=$?
  kill $s; rm -rf build/chrome-gate-$p-imm*; grep -E 'PASS|FAIL|NEVER' build/early/imm_$w.txt | cut -c1-220 || echo "$w: exit $r, $(tail -1 build/early/imm_$w.txt | cut -c1-200)"; return $r; }
export -f one; i=0; for w in $W; do echo "$((P + i++)) $w"; done | xargs -P 3 -L 1 bash -c 'one $0 $1'
