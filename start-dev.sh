#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "[Mashi] Starting Python local backend on 127.0.0.1:18920..."
(cd "$ROOT_DIR/backend" && .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 18920) &
BACKEND_PID=$!

echo "[Mashi] Starting Web frontend on 127.0.0.1:5173..."
(cd "$ROOT_DIR/web" && pnpm dev) &
WEB_PID=$!

cleanup() {
  echo "[Mashi] Shutting down..."
  kill "$BACKEND_PID" "$WEB_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

APP_BUNDLE="$ROOT_DIR/native-macos/dist/Mashi.app"
APP_BIN="$APP_BUNDLE/Contents/MacOS/TapeApp"
NEEDS_BUILD=0
if [ ! -f "$APP_BIN" ] || [ ! -f "$APP_BUNDLE/Contents/Resources/AppIcon.icns" ]; then
  NEEDS_BUILD=1
elif [ -n "$(find "$ROOT_DIR/native-macos/Sources" "$ROOT_DIR/native-macos/Package.swift" "$ROOT_DIR/native-macos/Resources" -newer "$APP_BIN" 2>/dev/null)" ]; then
  NEEDS_BUILD=1
fi

if [ "$NEEDS_BUILD" -eq 1 ]; then
  echo "[Mashi] Rebuilding Mashi.app (debug)..."
  bash "$ROOT_DIR/scripts/package-macos.sh" debug
fi

sleep 2
echo "[Mashi] Launching Mashi.app..."
open -W "$APP_BUNDLE"
