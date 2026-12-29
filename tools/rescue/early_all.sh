#!/bin/bash
# Every moment the GPU can die in, three at a time, against a package: one verdict line each, logs in build/early/. Exit 1 if any does not come back.
# tools/rescue/early_all.sh <package> [first port] [moments...]   (_gl: on WebGL 2, where no device is rebuilt in place; _hard: a Hard-Boiled game; _lite: the in-app browsers' engine, _lite2: the same on WebGL 2;
# _kill, _litekill: Chrome's GPU process really dies, where the others only destroy the device)
D=$1 P=${2:-5221}; shift 2; W=${*:-comic scene load load_hard load_gl boot_gl pause play boot}; mkdir -p build/early
export D
one() { local p=$1 w=$2 s r q= d=; case $w in *_gl) q='&gl=webgl2';; *_lite) q='&engine=lite';; *_lite2) q='&engine=lite&gl=webgl2';; *_litekill) q='&engine=lite'; export KILL=1;; *_kill) export KILL=1;; *_hard) d='maxpayne_gamemode->gm_setgamelevel(nightmare);|';; esac
  while lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null; do p=$((p + 20)); done      # another program has it (5306, 2026-12-24)
  node tools/startup_weight.mjs "$D" --serve --port $p >/dev/null 2>&1 & s=$!; sleep 1.5
  node tools/rescue/early.mjs http://localhost:$p ${w%_*} part1_level1 "$q" "$d" > build/early/$w.txt 2>&1; r=$?
  kill $s; echo "$w: $(tail -1 build/early/$w.txt | cut -c1-260)"; return $r; }
export -f one; i=0; for w in $W; do echo "$((P + i++)) $w"; done | xargs -P 3 -L 1 bash -c 'one $0 $1'
