#!/bin/sh
# Publish this repo's HEAD to the public GitHub repo as one snapshot commit (the public history is separate from this one).
# Config in tools/local.env (gitignored): PUB_DIR (clone of the public repo), PUB_REPO (owner/name), PUB_AUTHOR ("Name <email>").
# Usage: tools/publish_snapshot.sh                       build the commit on branch `snapshot` in PUB_DIR, check it, push nothing
#        MP_OWNER_GO=1 tools/publish_snapshot.sh --owner-go [--force]   then push snapshot:main over https (gh credentials)
# --force replaces the public history (only the first rewrite needs it).
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/tools/local.env" ] && . "$ROOT/tools/local.env"
: "${PUB_DIR:?set PUB_DIR in tools/local.env}" "${PUB_REPO:?set PUB_REPO}" "${PUB_AUTHOR:?set PUB_AUTHOR}"
name="${PUB_AUTHOR% <*}"; email="${PUB_AUTHOR#*<}"; email="${email%>}"

[ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no -- . ':!docs/forensic_reconciliation_book.md' | head -1)" ] ||
  echo "publish_snapshot: note: uncommitted changes are not in the snapshot (it is HEAD)" >&2

cd "$PUB_DIR"
git checkout -q snapshot 2>/dev/null || git checkout -q --orphan snapshot
git rm -rq --cached . >/dev/null 2>&1 || true
find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
git -C "$ROOT" archive HEAD | tar -x -C "$PUB_DIR"
git add -A
if git diff --cached --quiet 2>/dev/null && git rev-parse -q --verify HEAD >/dev/null; then
  echo "publish_snapshot: nothing changed since the last snapshot"
else
  GIT_AUTHOR_NAME="$name" GIT_AUTHOR_EMAIL="$email" GIT_COMMITTER_NAME="$name" GIT_COMMITTER_EMAIL="$email" \
    git commit -q -m "Snapshot of $(git -C "$ROOT" log -1 --format=%cs) ($(git -C "$ROOT" rev-parse --short HEAD))"
fi
python3 "$ROOT/tools/check_contracts.py" --only opsec --root "$PUB_DIR"
bad="$(git log --format='%an <%ae>|%cn <%ce>' | grep -v "^$PUB_AUTHOR|$PUB_AUTHOR\$" | head -1 || true)"
[ -z "$bad" ] || { echo "publish_snapshot: a commit on snapshot is not by $PUB_AUTHOR: $bad" >&2; exit 1; }
echo "snapshot $(git rev-parse --short HEAD): $(git rev-list --count HEAD) commit(s), $(git ls-files | wc -l | tr -d ' ') files, opsec PASS"

[ "${1:-}" = "--owner-go" ] && [ "${MP_OWNER_GO:-}" = "1" ] || { echo "push skipped: needs MP_OWNER_GO=1 and --owner-go"; exit 0; }
force=""; [ "${2:-}" = "--force" ] && force="--force"
git -c credential.helper= -c credential.helper='!gh auth git-credential' push $force "https://github.com/$PUB_REPO.git" snapshot:main
gh api "repos/$PUB_REPO/commits?per_page=100" --jq '.[]|.commit.author.name+" <"+.commit.author.email+">"' | sort | uniq -c
