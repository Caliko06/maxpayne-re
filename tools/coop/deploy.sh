#!/bin/sh
# Deploy the co-op relay Worker (wrangler.toml) behind maxpayne.cc/ws/*.
# Run ONLY with the OWNER's go for this upload: needs BOTH the env MP_OWNER_GO=1 and the flag --owner-go.
# Usage: MP_OWNER_GO=1 tools/coop/deploy.sh --owner-go
set -e
if [ "$MP_OWNER_GO" != "1" ] || [ "$1" != "--owner-go" ]; then
  echo "deploy.sh: refused. Needs the OWNER's go: MP_OWNER_GO=1 tools/coop/deploy.sh --owner-go" >&2
  exit 2
fi
cd "$(dirname "$0")"
set -a; . ~/.config/cloudflare/credentials.env; set +a
npx --yes wrangler@4 deploy --config wrangler.toml
