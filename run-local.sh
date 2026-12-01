#!/bin/sh
# Start the authoring tool on this computer: ./run-local.sh [library folder] [port]
# Then open http://localhost:8000 in Chrome or Firefox. Ctrl+C to stop.
# To reach it from a phone on the same Wi-Fi: HOST=0.0.0.0 ./run-local.sh
#   Set passwords first (config.php, see config.example.php), or anyone on the network can edit.
DIR="$(cd "$(dirname "$0")" && pwd)"
export LIBRARY_ROOT="${1:-/path/to/library}"
PORT="${2:-8000}"
HOST="${HOST:-127.0.0.1}"
command -v php >/dev/null || { echo "PHP is needed: sudo apt install php-cli"; exit 1; }
echo "Library: $LIBRARY_ROOT"
echo "Open http://localhost:$PORT (authoring)  ·  http://localhost:$PORT/app/ (player)"
if [ "$HOST" != "127.0.0.1" ]; then
  for ip in $(hostname -I 2>/dev/null); do echo "  or http://$ip:$PORT (other devices on the network)"; done
  if [ -z "$PARTEB_READ_PASSWORD$PARTEB_EDIT_PASSWORD" ] && ! grep -Eqs "^\s*\\\$(READ|EDIT)_PASSWORD\s*=\s*'[^']+'" "$DIR/config.php"; then
    echo "WARNING: no password set (config.php), anyone on this network can edit the library."
  fi
fi
# A few workers so a PDF download does not block the page (PHP >= 7.4, Linux).
export PHP_CLI_SERVER_WORKERS="${PHP_CLI_SERVER_WORKERS:-4}"
exec php -S "$HOST:$PORT" -t "$DIR" "$DIR/router.php"
