#!/bin/bash
# tools/mid/holes.mjs on every recording of some folders, 6 at a time: tools/mid/holes.sh <name> <folder...>   pictures: <folder>/<name>.<recording>.png
N=$1; shift; ls $(printf '%s/*.pkt ' "$@") | xargs -P 6 -I{} sh -c 'd=$(dirname {}); b=$(basename {} .pkt); OUT=$d/'"$N"'.$b node tools/mid/holes.mjs {} '"${MAX:-20}"' 2>&1 | sed "s|^|$(basename $d)/|"'
