#!/bin/bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "$0")" && pwd)"
FRONTEND_DIR="$PROJECT_ROOT/frontend"
PYTHON="$PROJECT_ROOT/.venv/bin/python"
ANGULAR="$FRONTEND_DIR/node_modules/.bin/ng"
REQUIREMENTS="$PROJECT_ROOT/backend/requirements.txt"
PACKAGE_LOCK="$FRONTEND_DIR/package-lock.json"
APP_URL="http://localhost:4200"
BACKEND_URL="http://127.0.0.1:8000"
backend_pid=""
frontend_pid=""
cleanup_done=0

backend_ready() {
  curl -fsS --max-time 1 "$BACKEND_URL/api/health" 2>/dev/null | grep -q '"status":"ok"'
}

frontend_ready() {
  curl -fsS --max-time 1 "$APP_URL/" 2>/dev/null | grep -q '<app-root'
}

port_is_listening() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

port_is_owned_by_project() {
  local port="$1"
  local expected_directory="$2"
  local listener_pid
  local listener_pids
  local process_directory

  listener_pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  [ -n "$listener_pids" ] || return 1
  while IFS= read -r listener_pid; do
    process_directory="$(lsof -a -p "$listener_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
    if [ "$process_directory" = "$expected_directory" ]; then
      return 0
    fi
  done <<< "$listener_pids"
  return 1
}

cleanup() {
  if [ "$cleanup_done" -eq 1 ]; then
    return
  fi
  cleanup_done=1
  trap - EXIT INT TERM

  if [ -n "$frontend_pid" ]; then
    kill "$frontend_pid" 2>/dev/null || true
    wait "$frontend_pid" 2>/dev/null || true
  fi
  if [ -n "$backend_pid" ]; then
    kill "$backend_pid" 2>/dev/null || true
    wait "$backend_pid" 2>/dev/null || true
  fi
  if [ -n "$frontend_pid" ] || [ -n "$backend_pid" ]; then
    echo
    echo "Clipflow servers started by this launcher have stopped."
  fi
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for command_name in curl lsof open python3 node npm; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required command was not found: $command_name"
    exit 1
  fi
done

if [ ! -f "$REQUIREMENTS" ] || [ ! -f "$PACKAGE_LOCK" ] || [ ! -f "$FRONTEND_DIR/package.json" ]; then
  echo "This folder does not contain the complete Clipflow project."
  echo "Keep Start Clipflow.command beside the backend and frontend folders."
  exit 1
fi

if [ ! -x "$PYTHON" ]; then
  echo "Creating the project Python environment..."
  if ! python3 -m venv "$PROJECT_ROOT/.venv"; then
    echo "Could not create .venv. Install Python 3 and try again."
    exit 1
  fi
fi

if ! "$PYTHON" -c 'import fastapi, uvicorn, multipart, yt_dlp, dotenv, requests, cloudinary, google.auth, google_auth_oauthlib, googleapiclient, google.genai' >/dev/null 2>&1; then
  echo "Installing Python backend dependencies..."
  if ! "$PYTHON" -m pip install -r "$REQUIREMENTS"; then
    echo "Python dependencies could not be installed. Check your internet connection and try again."
    exit 1
  fi
fi

if [ ! -x "$ANGULAR" ]; then
  echo "Installing frontend dependencies..."
  if ! npm ci --prefix "$FRONTEND_DIR"; then
    echo "Frontend dependencies could not be installed. Check your internet connection and try again."
    exit 1
  fi
fi

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "FFmpeg and FFprobe are required. Install them and try again."
  exit 1
fi

if backend_ready && port_is_owned_by_project 8000 "$PROJECT_ROOT"; then
  echo "Using the existing Clipflow backend on port 8000."
elif port_is_listening 8000; then
  echo "Port 8000 is already in use by another project or service. Stop it and try again."
  exit 1
else
  echo "Starting Clipflow backend..."
  (
    cd "$PROJECT_ROOT"
    exec "$PYTHON" -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
  ) &
  backend_pid=$!
fi

if frontend_ready && port_is_owned_by_project 4200 "$FRONTEND_DIR"; then
  echo "Using the existing Clipflow frontend on port 4200."
elif port_is_listening 4200; then
  echo "Port 4200 is already in use by another project or service. Stop it and try again."
  exit 1
else
  echo "Starting Clipflow frontend..."
  (
    cd "$FRONTEND_DIR"
    exec "$ANGULAR" serve --host 127.0.0.1 --port 4200 --no-open
  ) &
  frontend_pid=$!
fi

for ((attempt = 0; attempt < 120; attempt++)); do
  if [ -n "$backend_pid" ] && ! kill -0 "$backend_pid" 2>/dev/null; then
    echo "The backend stopped before it became ready. Check the error above."
    exit 1
  fi
  if [ -n "$frontend_pid" ] && ! kill -0 "$frontend_pid" 2>/dev/null; then
    echo "The frontend stopped before it became ready. Check the error above."
    exit 1
  fi

  if backend_ready && frontend_ready; then
    break
  fi
  if [ "$attempt" -eq 119 ]; then
    echo "Clipflow did not finish starting in time."
    exit 1
  fi
  sleep 1
done

echo
echo "Clipflow is ready at $APP_URL"
open "$APP_URL" || echo "Open $APP_URL in your browser to use Clipflow."
echo "Keep this Terminal window open while you use the app."
echo "Press Control-C to stop the servers started by this launcher."

if [ -z "$backend_pid" ] && [ -z "$frontend_pid" ]; then
  echo "Both servers were already running; this launcher can now close."
  trap - EXIT INT TERM
  exit 0
fi

while true; do
  if [ -n "$backend_pid" ] && ! kill -0 "$backend_pid" 2>/dev/null; then
    echo "The Clipflow backend stopped."
    exit 1
  fi
  if [ -n "$frontend_pid" ] && ! kill -0 "$frontend_pid" 2>/dev/null; then
    echo "The Clipflow frontend stopped."
    exit 1
  fi
  sleep 2
done
