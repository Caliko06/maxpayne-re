#!/bin/bash
# Offload heavy builds, browser E2E, and sweeps to a second machine over ssh so the main one stays responsive.
# The machine comes from tools/local.env (gitignored): AIR_HOST=user@host, optional AIR_KEY, AIR_REPO, AIR_GAME.
# Usage:
#   tools/air.sh status
#   tools/air.sh sync
#   tools/air.sh build-web [--br 0|11] [--pull]
#   tools/air.sh pull   (web/out from the Air, mirrored and SHA-256 checked)
#   tools/air.sh test-e2e [--port 5196]
#   tools/air.sh sweep [sweep.mjs args...]
#   tools/air.sh busy   (non-build processes over 40% CPU: timing from the Air is void while any print)
#   tools/air.sh webgate "<query>" [secs] [port]   (one headless run on a test port with an empty save dir; never 5181)
#   tools/air.sh run <cmd...>
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# AIR_* set by the caller win over local.env: with the usual address down, `AIR_HOST=<user>@<name>.local tools/air.sh ...`
# reaches the same machine on the LAN (2026-12-11: the env value was silently overwritten and the build timed out).
_air_env="$(env | grep '^AIR_' || true)"
if [ -f "$ROOT/tools/local.env" ]; then . "$ROOT/tools/local.env"; fi
while IFS='=' read -r _k _v; do [ -n "$_k" ] && printf -v "$_k" '%s' "$_v"; done <<< "$_air_env"
AIR_HOST="${AIR_HOST:?set AIR_HOST=user@host in tools/local.env}"
AIR_KEY="${AIR_KEY:-$HOME/.ssh/id_ed25519}"
AIR_REPO="${AIR_REPO:-mp/repo}"
AIR_REPO="${AIR_REPO#\~/}"
AIR_GAME="${AIR_GAME:-mp/game}"
AIR_GAME="${AIR_GAME#\~/}"

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -i "$AIR_KEY")

sh_quote() {
  local out="" a q
  for a in "$@"; do
    q="$(printf '%s' "$a" | sed "s/'/'\\\\''/g")"
    out="$out '$q'"
  done
  printf '%s' "${out# }"
}

remote_repo_expr() {
  case "$AIR_REPO" in
    /*) printf '%s' "$(sh_quote "$AIR_REPO")" ;;
    *) printf '"$HOME"/%s' "$(sh_quote "$AIR_REPO")" ;;
  esac
}

remote_game_expr() {
  case "$AIR_GAME" in
    /*) printf '%s' "$(sh_quote "$AIR_GAME")" ;;
    *) printf '"$HOME"/%s' "$(sh_quote "$AIR_GAME")" ;;
  esac
}

air_ssh() {
  local cmd="$1"
  local repo_expr
  repo_expr="$(remote_repo_expr)"
  ssh "${SSH_OPTS[@]}" "$AIR_HOST" "cd $repo_expr || { echo \"air.sh: missing repo $AIR_REPO\" >&2; exit 2; }; export PATH=\"\$HOME/mp/node/bin:\$PWD/.venv/bin:\$PATH\"; if [ -f \"\$HOME/emsdk/emsdk_env.sh\" ]; then . \"\$HOME/emsdk/emsdk_env.sh\" >/dev/null 2>&1; fi; $cmd"
}

cmd_status() {
  air_ssh '
    echo "host: $(hostname) arch=$(uname -m) cores=$(sysctl -n hw.ncpu) ram_gb=$(( $(sysctl -n hw.memsize) >> 30 ))"
    echo "load: $(uptime | sed "s/.*load averages: //") | disk_avail=$(df -h "$HOME" | awk "NR==2{print \$4}")"
    echo "python: $(command -v python3 || echo MISSING) ($(python3 -V 2>&1 || true))"
    echo "node: $(command -v node || echo MISSING) ($(node -v 2>&1 || true))"
    echo "emcc: $(command -v emcc || echo MISSING) ($(emcc --version 2>/dev/null | head -n 1 || true))"
    echo "wobj_o=$(find build/wobj -maxdepth 1 -name "*.o" 2>/dev/null | wc -l | tr -d " ") img=$(ls -1 build/img 2>/dev/null | wc -l | tr -d " ") game=$(ls -1 "$HOME/Games/maxpayne-cc" 2>/dev/null | wc -l | tr -d " ") (~/Games/maxpayne-cc -> $(readlink "$HOME/Games/maxpayne-cc" 2>/dev/null || echo direct))"
    echo "wasm_ls: $(ls -lh web/out/maxpayne.wasm web/out/maxpayne.wasm.br 2>/dev/null | tr "\n" "; ")"
    echo "ports_519x: $(lsof -nP -iTCP:5190-5199 -sTCP:LISTEN 2>/dev/null | awk "NR>1{print \$1\":\"\$9}" | tr "\n" " ")"
  '
}

cmd_sync() {
  local local_hdr remote_hdr repo_expr
  local_hdr="$(cd "$ROOT" && shasum -a 256 host/*.h | sort)"
  repo_expr="$(remote_repo_expr)"
  remote_hdr="$(ssh "${SSH_OPTS[@]}" "$AIR_HOST" "cd $repo_expr && shasum -a 256 host/*.h 2>/dev/null | sort || true")"
  if [ "$local_hdr" != "$remote_hdr" ]; then
    echo "WARNING: host/*.h differs between Mini and Air -> Air build will recompile build/wobj/*.o (~391 objects)" >&2
  fi

  local rsh="ssh -o BatchMode=yes -o ConnectTimeout=10 -i $AIR_KEY"
  # --checksum without -t: skip unchanged files (preserve warm .o cache), assign current Air mtime to any changed file.
  rsync -rlpzc --delete -e "$rsh" --exclude '.DS_Store' "$ROOT/host/" "$AIR_HOST:$AIR_REPO/host/"
  rsync -rlpzc --delete -e "$rsh" --exclude '.DS_Store' --exclude 'out/' "$ROOT/web/" "$AIR_HOST:$AIR_REPO/web/"
  rsync -rlpzc --delete -e "$rsh" --exclude '.DS_Store' --exclude 'crash/.wrangler/' --exclude '__pycache__/' "$ROOT/tools/" "$AIR_HOST:$AIR_REPO/tools/"
  rsync -rlpzc --delete -e "$rsh" --exclude '.DS_Store' "$ROOT/census/" "$AIR_HOST:$AIR_REPO/census/"
  rsync -lpzc -e "$rsh" "$ROOT/.gitignore" "$ROOT/AGENTS.md" "$ROOT/HANDOFF.md" "$ROOT/WORKLIST.md" "$AIR_HOST:$AIR_REPO/"
  echo "sync ok -> $AIR_HOST:$AIR_REPO"
}

cmd_run() {
  [ $# -ge 1 ] || { echo "usage: tools/air.sh run <cmd...>" >&2; exit 2; }
  if [ $# -eq 1 ]; then
    air_ssh "sh -c $(sh_quote "$1")"
  elif printf '%s' "$1" | grep -Eq '^[A-Za-z_][A-Za-z0-9_]*='; then
    air_ssh "env $(sh_quote "$@")"
  else
    air_ssh "$(sh_quote "$@")"
  fi
}

cmd_pull() {
  # Mirror the Air's web/out exactly: a dev build has no .br, so the Mini's older one goes too (tools/serve.py sends a
  # .br it finds); maxpayne.inputs.json is the build's content stamp (check_contracts.py --strict-fresh).
  local rsh="ssh -o BatchMode=yes -o ConnectTimeout=10 -i $AIR_KEY" files f local_sha remote_sha
  files="$(air_ssh 'ls web/out/maxpayne.js web/out/maxpayne.wasm web/out/maxpayne.wasm.br web/out/maxpayne.deferred.wasm web/out/maxpayne.deferred.wasm.br web/out/split.json web/out/maxpayne.inputs.json 2>/dev/null; true' | tr '\n' ' ')"
  mkdir -p "$ROOT/web/out"
  for f in web/out/maxpayne.wasm.br web/out/maxpayne.deferred.wasm web/out/maxpayne.deferred.wasm.br web/out/split.json web/out/maxpayne.inputs.json; do
    case " $files " in *" $f "*) ;; *) rm -f "$ROOT/$f" ;; esac
  done
  for f in $files; do rsync -lpzc -e "$rsh" "$AIR_HOST:$AIR_REPO/$f" "$ROOT/web/out/"; done
  local_sha="$(cd "$ROOT" && shasum -a 256 $files)"
  remote_sha="$(air_ssh "shasum -a 256 $files")"
  if [ "$local_sha" != "$remote_sha" ]; then
    echo "ERROR: pulled web/out SHA-256 mismatch!" >&2
    printf '%s\n---\n%s\n' "$local_sha" "$remote_sha" >&2
    exit 1
  fi
  echo "pull verified (SHA-256 match):"
  printf '%s\n' "$local_sha"
}

cmd_build_web() {
  local br=0 pull=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --br) br="${2:?missing --br value}"; shift 2 ;;
      --pull) pull=1; shift ;;
      *) echo "unknown option for build-web: $1" >&2; exit 2 ;;
    esac
  done
  case "$br" in
    0|1|2|3|4|5|6|7|8|9|10|11) ;;
    *) echo "invalid --br: $br (expected 0..11)" >&2; exit 2 ;;
  esac
  cmd_sync
  air_ssh "RN_BR=$(sh_quote "$br") .venv/bin/python tools/recomp/build.py web"
  if [ "$pull" -eq 1 ]; then cmd_pull; fi
}

cmd_test_e2e() {
  local port=5196
  while [ $# -gt 0 ]; do
    case "$1" in
      --port) port="${2:?missing --port value}"; shift 2 ;;
      *) echo "unknown option for test-e2e: $1" >&2; exit 2 ;;
    esac
  done
  cmd_sync
  local game_expr
  game_expr="$(remote_game_expr)"
  air_ssh "node tools/test_compact_e2e.mjs --port $(sh_quote "$port") --game $game_expr"
}

cmd_webgate() {
  local q="${1:-}" secs="${2:-120}" port="${3:-5186}" rc=0
  case "$port" in 5181|*[!0-9]*|'') echo "webgate: port must be a test port, not 5181 (the OWNER's saves)" >&2; exit 2 ;; esac
  case "$secs" in *[!0-9]*|'') echo "webgate: secs must be a number" >&2; exit 2 ;; esac
  cmd_sync
  cmd_busy
  local log="build/webgate_$port.log" url game_expr
  url="$(sh_quote "http://127.0.0.1:$port/?$q")"
  game_expr="$(remote_game_expr)"
  air_ssh "rm -rf \"\$HOME/Games/save-$port\" build/webgate_$port.png && mkdir -p \"\$HOME/Games/save-$port\"
    python3 tools/serve.py $game_expr $port > build/serve$port.log 2>&1 & sp=\$!
    sleep 3; node tools/webgate.mjs $url $secs build/webgate_$port.png > $log 2>&1; rc=\$?; kill \$sp 2>/dev/null; wait \$sp 2>/dev/null
    grep -E '^STOP|no lifted|pageerror|abort|RuntimeError|^JS (error|rejection)|^save |^threads: pool exceeded|^gpu.js: pipeline refused' $log | head -3 | cut -c1-200
    for k in 'heap peak' 'threads:' 'Present'; do grep \"\$k\" $log | tail -1 | cut -c1-160; done; tail -1 $log | cut -c1-160
    exit \$rc" || rc=$?
  if scp -q -i "$AIR_KEY" "$AIR_HOST:$AIR_REPO/build/webgate_$port.png" "$ROOT/build/webgate_$port.png"; then echo "shot: build/webgate_$port.png"; fi
  [ "${rc:-0}" = 0 ] || { echo "webgate: FAIL (a gate line or no finish, see Air $AIR_REPO/$log)" >&2; exit 1; }
}

# Timing from a busy Air is void (2026-12-14: a Steam game at 75-125% CPU dropped part1_level1 from 60 to 10 fps and
# wasted a whole A/B). Sweeps and webgates print this first; compare only load-free numbers (bytes, draws) when it fires.
cmd_busy() {
  air_ssh "ps -Ao pcpu=,comm= | awk '\$1>40 && \$0 !~ /chrome|node|python|clang|emcc|wasm|ssh|WindowServer/' | head -3 | sed 's/^/AIR BUSY (timing invalid): /'"
}

cmd_sweep() {
  cmd_sync
  cmd_busy
  air_ssh "[ -e \"\$HOME/Games/maxpayne-cc\" ] || { echo 'missing ~/Games/maxpayne-cc on Air' >&2; exit 2; }; node tools/sweep.mjs $(sh_quote "$@")"
}

sub="${1:-}"
[ -n "$sub" ] || { echo "usage: tools/air.sh <status|sync|build-web|pull|test-e2e|sweep|webgate|run> [args...]" >&2; exit 2; }
shift
case "$sub" in
  status) cmd_status "$@" ;;
  sync) cmd_sync "$@" ;;
  build-web) cmd_build_web "$@" ;;
  pull) cmd_pull ;;
  test-e2e) cmd_test_e2e "$@" ;;
  sweep) cmd_sweep "$@" ;;
  webgate) cmd_webgate "$@" ;;
  busy) cmd_busy ;;
  run) cmd_run "$@" ;;
  *) echo "unknown subcommand: $sub" >&2; exit 2 ;;
esac
