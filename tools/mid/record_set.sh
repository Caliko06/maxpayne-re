#!/bin/bash
# The recordings docs/debug.md's numbers for ?mid=1 come from: tools/mid/record_set.sh <out dir> [extra query]; two browsers at a time, ports 6450 and 6460.
O=$1; Q=$2; W="a@1:KeyW+Turn4+Wait500,b@2:KeyW+Turn13+Wait500,c@3:KeyD+Turn4+Tilt4+Wait500"
( for l in part0_level1 part1_level3 part2_level1; do SPEC=$W tools/mid/record.sh 6450 $l "$O/$l" "$Q" 2>&1 | sed "s/^/$l: /"; done ) & 
( for l in part1_level1 part2_level2b; do SPEC=$W tools/mid/record.sh 6460 $l "$O/$l" "$Q" 2>&1 | sed "s/^/$l: /"; done ) & wait
