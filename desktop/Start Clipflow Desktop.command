#!/bin/bash
set -euo pipefail
DESKTOP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DESKTOP_DIR"

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "Starting Clipflow Desktop Studio..."
npm start
