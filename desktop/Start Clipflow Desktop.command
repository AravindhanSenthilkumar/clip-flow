#!/bin/bash
set -euo pipefail
DESKTOP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DESKTOP_DIR"

export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
unset ELECTRON_RUN_AS_NODE

ELECTRON_BIN="$DESKTOP_DIR/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -f "$ELECTRON_BIN" ]; then
  echo "Restoring Electron runtime..."
  if [ -f "$DESKTOP_DIR/node_modules/electron/install.js" ]; then
    node "$DESKTOP_DIR/node_modules/electron/install.js"
  else
    npm install
  fi
fi

echo "Starting Clipflow Desktop Studio..."
env -u ELECTRON_RUN_AS_NODE "$ELECTRON_BIN" "$DESKTOP_DIR" "$@"
