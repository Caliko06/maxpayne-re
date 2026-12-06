#!/bin/sh
# Create the private bucket maxpayne-crash (once) and deploy the crash Worker (wrangler.toml).
# Run ONLY with the OWNER's go for this upload: needs BOTH the env MP_OWNER_GO=1 and the flag --owner-go.
# Usage: MP_OWNER_GO=1 tools/crash/deploy.sh --owner-go
set -e
if [ "$MP_OWNER_GO" != "1" ] || [ "$1" != "--owner-go" ]; then
  echo "deploy.sh: refused. Needs the OWNER's go: MP_OWNER_GO=1 tools/crash/deploy.sh --owner-go" >&2
  exit 2
fi
cd "$(dirname "$0")"
set -a; . ~/.config/cloudflare/credentials.env; set +a
out="$(npx --yes wrangler@4 r2 bucket create maxpayne-crash 2>&1)" || {
  case "$out" in
    *"already exists"*) ;;
    *) printf '%s\n' "$out" >&2; exit 1 ;;
  esac
}
npx --yes wrangler@4 deploy --config wrangler.toml
