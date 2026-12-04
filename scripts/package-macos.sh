#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/native-macos/dist"
APP_BUNDLE="$DIST_DIR/Mashi.app"
ICON_SRC="$ROOT_DIR/web/public/mashi-icon.png"
INFO_PLIST_SRC="$ROOT_DIR/native-macos/Resources/Info.plist"

BUILD_CONFIG="${1:-release}"
MAKE_DMG=0
STANDALONE=1
if [ "$BUILD_CONFIG" = "debug" ]; then
  STANDALONE=0
fi
for arg in "$@"; do
  case "$arg" in
    --dmg) MAKE_DMG=1 ;;
    --thin) STANDALONE=0 ;;
    --standalone) STANDALONE=1 ;;
  esac
done

APP_VERSION="0.1.0"
ARCH="$(uname -m)"
DMG_PATH="$DIST_DIR/Mashi-${APP_VERSION}-${ARCH}.dmg"

echo "[Mashi] 1/6 Building web frontend (web/dist)..."
(cd "$ROOT_DIR/web" && pnpm build)

echo "[Mashi] 2/6 Building native macOS shell ($BUILD_CONFIG)..."
if [ "$BUILD_CONFIG" = "debug" ]; then
  (cd "$ROOT_DIR/native-macos" && swift build)
  SWIFT_BIN="$ROOT_DIR/native-macos/.build/debug/TapeApp"
else
  (cd "$ROOT_DIR/native-macos" && swift build -c release)
  SWIFT_BIN="$ROOT_DIR/native-macos/.build/release/TapeApp"
fi

echo "[Mashi] 3/6 Generating AppIcon.icns and assembling Mashi.app..."
TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
mkdir -p "$TMP_ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$ICON_SRC" --out "$TMP_ICONSET/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$ICON_SRC" --out "$TMP_ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
iconutil -c icns "$TMP_ICONSET" -o "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
rm -rf "$(dirname "$TMP_ICONSET")"

cp "$INFO_PLIST_SRC" "$APP_BUNDLE/Contents/Info.plist"
cp "$SWIFT_BIN" "$APP_BUNDLE/Contents/MacOS/TapeApp"
chmod +x "$APP_BUNDLE/Contents/MacOS/TapeApp"

if [ "$STANDALONE" -eq 1 ]; then
  echo "[Mashi] 4/6 Bundling self-contained Python runtime, backend/app, and web/dist (zero user data/keys)..."

  # 4a. Bundle clean compiled frontend
  mkdir -p "$APP_BUNDLE/Contents/Resources/web"
  cp -R "$ROOT_DIR/web/dist" "$APP_BUNDLE/Contents/Resources/web/dist"

  # 4b. Bundle ONLY clean backend/app Python source (never data/, .env, tests/, or __pycache__)
  mkdir -p "$APP_BUNDLE/Contents/Resources/backend"
  rsync -a \
    --exclude='__pycache__' \
    --exclude='*.pyc' \
    --exclude='*.pyo' \
    --exclude='.DS_Store' \
    --exclude='.env*' \
    "$ROOT_DIR/backend/app" "$APP_BUNDLE/Contents/Resources/backend/"

  # 4c. Locate relocatable standalone Python 3.11 (Astral python-build-standalone via uv)
  PY_ARCH="$ARCH"
  if [ "$PY_ARCH" = "arm64" ]; then PY_ARCH="aarch64"; fi
  STANDALONE_PY_DIR="${MASHI_STANDALONE_PYTHON:-}"
  if [ -z "$STANDALONE_PY_DIR" ]; then
    STANDALONE_PY_DIR="$(find "$HOME/.local/share/uv/python" -maxdepth 1 -type d -name "cpython-3.11*-macos-${PY_ARCH}*" 2>/dev/null | head -n 1 || true)"
  fi
  if [ -z "$STANDALONE_PY_DIR" ] || [ ! -x "$STANDALONE_PY_DIR/bin/python3.11" ]; then
    if command -v uv >/dev/null 2>&1; then
      echo "[Mashi] Installing standalone Python 3.11 via uv..."
      uv python install 3.11
      STANDALONE_PY_DIR="$(find "$HOME/.local/share/uv/python" -maxdepth 1 -type d -name "cpython-3.11*-macos-${PY_ARCH}*" 2>/dev/null | head -n 1 || true)"
    fi
  fi
  if [ -z "$STANDALONE_PY_DIR" ] || [ ! -x "$STANDALONE_PY_DIR/bin/python3.11" ]; then
    echo "[Mashi] ERROR: Could not locate standalone Python 3.11. Install uv or set MASHI_STANDALONE_PYTHON." >&2
    exit 1
  fi

  echo "[Mashi] Copying relocatable Python from $STANDALONE_PY_DIR..."
  rsync -a \
    --exclude='__pycache__' \
    --exclude='*.pyc' \
    --exclude='lib/python3.11/test' \
    --exclude='lib/python3.11/idlelib' \
    --exclude='lib/python3.11/tkinter' \
    --exclude='lib/python3.11/turtledemo' \
    "$STANDALONE_PY_DIR/" "$APP_BUNDLE/Contents/Resources/python/"

  # 4d. Install clean Python dependencies from backend/pyproject.toml into bundled site-packages
  BUNDLED_SITE="$APP_BUNDLE/Contents/Resources/site-packages"
  mkdir -p "$BUNDLED_SITE"
  if [ -d "$ROOT_DIR/backend/.venv/lib/python3.11/site-packages" ]; then
    echo "[Mashi] Syncing clean Python packages into bundle (excluding editable/local state)..."
    rsync -a \
      --exclude='__pycache__' \
      --exclude='*.pyc' \
      --exclude='*.pyo' \
      --exclude='*.pth' \
      --exclude='_editable_*' \
      --exclude='tape_meeting_copilot_backend*' \
      --exclude='*/tests/' \
      --exclude='*/*/tests/' \
      --exclude='.DS_Store' \
      "$ROOT_DIR/backend/.venv/lib/python3.11/site-packages/" "$BUNDLED_SITE/"
  else
    uv pip install --python "$APP_BUNDLE/Contents/Resources/python/bin/python3.11" \
      --target "$BUNDLED_SITE" \
      --requirement "$ROOT_DIR/backend/pyproject.toml"
  fi

  # 4e. MANDATORY PRIVACY & SECRET AUDIT GATE (fail immediately if anything private leaked into bundle!)
  echo "[Mashi] 5/6 Running privacy & secret audit on $APP_BUNDLE..."
  if find "$APP_BUNDLE" \( -name '.env' -o -name '.env.*' -o -name 'model-settings.json' -o -name '*.wav' -o -name '*.mp3' -o -name '*.m4a' -o -name '*.mov' -o -name '*.sqlite' -o -name '*.db' \) | grep -q .; then
    echo "[Mashi] AUDIT FAILED: Forbidden private/secret/media file found inside $APP_BUNDLE!" >&2
    find "$APP_BUNDLE" \( -name '.env' -o -name '.env.*' -o -name 'model-settings.json' -o -name '*.wav' -o -name '*.mp3' -o -name '*.m4a' -o -name '*.mov' -o -name '*.sqlite' -o -name '*.db' \)
    exit 1
  fi
  if grep -rnE "(sk-[a-zA-Z0-9]{20,}|DEEPSEEK_API_KEY=[^[:space:]\"']+|DASHSCOPE_API_KEY=[^[:space:]\"']+|gh[pous]_[A-Za-z0-9]{20,})" "$APP_BUNDLE/Contents/Resources/backend" "$APP_BUNDLE/Contents/Resources/web" 2>/dev/null; then
    echo "[Mashi] AUDIT FAILED: Potential API key/secret found in bundled app!" >&2
    exit 1
  fi
  if grep -rn "/Users/$USER" "$APP_BUNDLE/Contents/Resources/backend" "$APP_BUNDLE/Contents/Resources/web" "$APP_BUNDLE/Contents/Info.plist" 2>/dev/null; then
    echo "[Mashi] AUDIT FAILED: Personal home path (/Users/$USER) found in bundled app!" >&2
    exit 1
  fi
  echo "[Mashi] Privacy audit PASSED: 0 .env files, 0 API keys, 0 user recordings, 0 personal paths."
else
  echo "[Mashi] 4-5/6 Thin debug bundle mode (uses local dev backend/.venv)."
fi

echo "[Mashi] 6/6 Code-signing Mashi.app..."
SIGN_IDENTITY="${MASHI_CODESIGN_IDENTITY:-${TAPE_CODESIGN_IDENTITY:--}}"
codesign --force --deep --sign "$SIGN_IDENTITY" "$APP_BUNDLE"
codesign --verify --strict "$APP_BUNDLE"

echo ""
echo "[Mashi] Packaged app successfully:"
echo "  $APP_BUNDLE ($(du -sh "$APP_BUNDLE" | awk '{print $1}'))"

if [ "$MAKE_DMG" -eq 1 ]; then
  echo "[Mashi] Creating macOS DMG image ($DMG_PATH)..."
  DMG_STAGE="$(mktemp -d)"
  cp -R "$APP_BUNDLE" "$DMG_STAGE/Mashi.app"
  ln -s /Applications "$DMG_STAGE/Applications"
  rm -f "$DMG_PATH"
  hdiutil create -volname "Mashi" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null
  rm -rf "$DMG_STAGE"
  echo "[Mashi] Packaged DMG successfully:"
  echo "  $DMG_PATH ($(du -sh "$DMG_PATH" | awk '{print $1}'))"
fi
