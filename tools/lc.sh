#!/bin/sh
# tools/lc.sh <port> <from> <to[,to2]> [query] [out]: serve.py with an empty save dir + tools/levelchange.mjs, and nothing left behind.
p=$1; shift
rm -rf "$HOME/mp/save-$p" "build/chrome-gate-$p-lc"; mkdir -p "$HOME/mp/save-$p" build/lane
python3 tools/serve.py "$HOME/mp/game" "$p" > "build/lane/serve$p.log" 2>&1 & sp=$!
trap 'kill $sp 2>/dev/null; rm -rf "build/chrome-gate-$p-lc" "$HOME/mp/save-$p"' EXIT
sleep 1.5; node tools/levelchange.mjs "$p" "$@"
