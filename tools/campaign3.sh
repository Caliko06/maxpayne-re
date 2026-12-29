#!/bin/bash
# All 25 levels of the campaign, played on from one to the next, in three parts at once.   tools/campaign3.sh <package> <out> [page switches]
# Ends with the counts that decide: levels passed, stops, saves refused, lost sounds.
set -u; D=$1; O=$2; export GATE_QUERY=${3:-}; mkdir -p "$O"
run() { node tools/campaign_gate.mjs --dist "$D" --mode chain --levels "$3" --port-base "$2" --out "$O/$1" > "$O/$1.txt" 2>&1; }
run a 6060 part0_level1,part1_level1,part1_level1b,part1_level2,part1_level2b,part1_level3,part1_level3b,part1_level4,part1_level5 &
run b 6090 part1_level6,part2_level0,part2_level1,part2_level2,part2_level2b,part2_level3,part2_level4,part3_level1,part3_level2 &
run c 6120 part3_level2b,part3_level3,part3_level4,part3_level5,part3_level5b,part3_level6,part3_level7 &
wait
echo "passed $(cat "$O"/?.txt | grep -c '^CHAIN.* PASS') of 25"; grep -h '^CHAIN' "$O"/?.txt | grep -v ' PASS '
grep -rhoE 'STOP.{0,160}|QuotaExceeded.{0,80}|slot of a picture still shown.{0,40}|pipeline refused.{0,120}|webgpu: .{0,120}|dsound cue lost: [^ ]+' "$O"/?/chain/console.log | sort | uniq -c | sort -rn | head -30
