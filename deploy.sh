#!/bin/sh
# Deploy the editor and the player to the server with rsync over SSH.
#
#   ./deploy.sh user@server:/var/www/parteb     first time (the target is remembered in .deploy-target)
#   ./deploy.sh                                  next times
#   ./deploy.sh -n                               dry run: show what would change, change nothing
#
# Sends the last commit (not uncommitted edits), only the app files. Files deleted from the app are
# deleted on the server too; config.php and anything else on the server is never touched.
# Permissions are reset on every deploy (folders 755, files 644) so Apache can always read the app.
# First time only: create config.php on the server (see config.example.php and README).
set -e
cd "$(dirname "$0")"

DRY=""
if [ "$1" = "-n" ]; then DRY="--dry-run"; shift; fi
if [ -n "$1" ]; then echo "$1" > .deploy-target; fi
DEST="$(cat .deploy-target 2>/dev/null || true)"
[ -n "$DEST" ] || { echo "Usage: ./deploy.sh [-n] user@server:/path/to/web/folder"; exit 1; }

[ -z "$(git status --porcelain --untracked-files=no)" ] || echo "Note: uncommitted changes are NOT deployed (only the last commit is)."

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git archive HEAD index.html style.css api.php library.php .htaccess js app | tar -x -C "$TMP"

echo "Deploying $(git log -1 --format='%h %s') to $DEST ${DRY:+(dry run)}"
rsync -rlpz --checksum --delete --itemize-changes $DRY --chmod=D755,F644 \
  --include='/index.html' --include='/style.css' --include='/api.php' --include='/library.php' --include='/.htaccess' \
  --include='/js/***' --include='/app/***' --exclude='*' \
  "$TMP/" "$DEST/"
echo "Done. Players get the new version the next time they open the app online."
