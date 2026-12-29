#!/bin/bash
# One live run on the test machine: tools/mid/live.sh <port> <name> "<extra query>" [secs] [shots]   (server up, empty save dir, both gone after)
P=$1; case "$P" in 61[2-4][0-9]) ;; *) echo "port 6120-6149 only" >&2; exit 2;; esac
export PATH="$HOME/mp/node/bin:$PWD/.venv/bin:$PATH"; S="$(dirname "$(cd "${GAME:-$HOME/mp/game}" && pwd)")/save-$P"; rm -rf "$S"; mkdir -p "$S" build/mid
nice -n 10 python3 tools/serve.py "${GAME:-$HOME/mp/game}" "$P" > "build/mid/serve$P.log" 2>&1 & s=$!; trap 'kill $s; wait $s 2>/dev/null; rm -rf "$S" build/chrome-gate-'"$P"'-mid' EXIT; sleep 2
nice -n 10 node "${LIVE:-tools/mid/live.mjs}" "$@"
