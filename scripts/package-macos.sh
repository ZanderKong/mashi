#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/native-macos/dist"
APP_BUNDLE="$DIST_DIR/Mashi.app"
ICON_SRC="$ROOT_DIR/web/public/mashi-icon.png"
INFO_PLIST_SRC="$ROOT_DIR/native-macos/Resources/Info.plist"
BUILD_CONFIG="${1:-release}"

echo "[Mashi] 1/4 Building web frontend (web/dist)..."
(cd "$ROOT_DIR/web" && pnpm build)

echo "[Mashi] 2/4 Building native macOS shell ($BUILD_CONFIG)..."
if [ "$BUILD_CONFIG" = "debug" ]; then
  (cd "$ROOT_DIR/native-macos" && swift build)
  SWIFT_BIN="$ROOT_DIR/native-macos/.build/debug/TapeApp"
else
  (cd "$ROOT_DIR/native-macos" && swift build -c release)
  SWIFT_BIN="$ROOT_DIR/native-macos/.build/release/TapeApp"
fi

echo "[Mashi] 3/4 Generating AppIcon.icns from $ICON_SRC..."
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

echo "[Mashi] 4/4 Code-signing Mashi.app..."
SIGN_IDENTITY="${MASHI_CODESIGN_IDENTITY:-${TAPE_CODESIGN_IDENTITY:--}}"
codesign --force --deep --sign "$SIGN_IDENTITY" "$APP_BUNDLE"
codesign --verify --strict "$APP_BUNDLE"

echo ""
echo "[Mashi] Packaged successfully:"
echo "  $APP_BUNDLE"
