#!/bin/bash
# Recordings of a turning player for tools/mid/holes.mjs: tools/mid/record.sh <port 6450-6499> <level> <out dir> [extra query] ; SPEC: moments (tools/soft_capture.mjs)
# Turn4, 13, 27: about 200, 600 and 1200 degrees a second.
P=$1; case "$P" in 64[5-9][0-9]) ;; *) echo "port 6450-6499 only" >&2; exit 2;; esac
G="${GAME:-$HOME/mp/game}"; S="$(dirname "$(cd "$G" && pwd)")/save-$P"; rm -rf "$S"; mkdir -p "$S" "$3"
python3 tools/serve.py "$G" "$P" > "$3/serve$P.log" 2>&1 & s=$!; trap 'kill $s; wait $s 2>/dev/null; rm -rf "$S" "build/chrome-gate-'"$P"'-cap"' EXIT; sleep 1.5
TEXMAX=${TEXMAX:-64} node tools/soft_capture.mjs "http://127.0.0.1:$P/?nolauncher&gpuworker=0&files=server&profile=low&born=0&level=$2$4" "$3" "${SPEC:-t200@2:Turn4+Wait400,t600@4:Turn13+Wait400,t1200@6:Turn27+Wait400}" ${N:-36}
