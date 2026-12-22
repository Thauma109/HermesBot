#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$MACOS_DIR/../.." && pwd)"

APP_NAME="Hermes Bot"
EXECUTABLE_NAME="HermesBotMac"
BUNDLE_ID="com.thauma109.hermesbot.native"
VERSION="${HERMES_NATIVE_VERSION:-0.1.0}"
BUILD_NUMBER="${HERMES_NATIVE_BUILD:-1}"

SKIP_TESTS=0
MAKE_DMG=0

for arg in "$@"; do
  case "$arg" in
    --skip-tests) SKIP_TESTS=1 ;;
    --dmg) MAKE_DMG=1 ;;
    -h|--help)
      echo "Usage: $0 [--skip-tests] [--dmg]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: Hermes Bot native macOS app must be built on macOS (Darwin)." >&2
  exit 1
fi

cd "$MACOS_DIR"

if [[ "$SKIP_TESTS" -eq 0 ]]; then
  echo "==> Running HermesCore unit tests..."
  swift test
fi

echo "==> Building release binary ($EXECUTABLE_NAME)..."
swift build -c release --product "$EXECUTABLE_NAME"

BIN_DIR="$(swift build -c release --show-bin-path)"
BIN_PATH="$BIN_DIR/$EXECUTABLE_NAME"
if [[ ! -x "$BIN_PATH" ]]; then
  echo "Error: Built executable not found at $BIN_PATH" >&2
  exit 1
fi

DIST_DIR="$MACOS_DIR/dist"
APP_DIR="$DIST_DIR/$APP_NAME.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_BIN_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_BIN_DIR" "$RESOURCES_DIR"

cp "$BIN_PATH" "$MACOS_BIN_DIR/$EXECUTABLE_NAME"
chmod +x "$MACOS_BIN_DIR/$EXECUTABLE_NAME"

ICON_SOURCE="$REPO_ROOT/build/hermes-face.icns"
ICON_PLIST_ENTRY=""
if [[ -f "$ICON_SOURCE" ]]; then
  cp "$ICON_SOURCE" "$RESOURCES_DIR/AppIcon.icns"
  ICON_PLIST_ENTRY="<key>CFBundleIconFile</key><string>AppIcon</string>"
fi

cat > "$CONTENTS_DIR/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>${EXECUTABLE_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${BUILD_NUMBER}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.productivity</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Hermes Bot needs microphone access for voice input.</string>
  ${ICON_PLIST_ENTRY}
</dict>
</plist>
PLIST

plutil -lint "$CONTENTS_DIR/Info.plist" >/dev/null

# Ad-hoc local sign so macOS Keychain & Launch Services behave cleanly on local machines.
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP_DIR"
  codesign --verify --deep --strict "$APP_DIR"
fi

APP_SIZE="$(du -sh "$APP_DIR" | awk '{print $1}')"
echo "==> Built app bundle: $APP_DIR ($APP_SIZE)"

if [[ "$MAKE_DMG" -eq 1 ]]; then
  ARCH="$(uname -m)"
  DMG_PATH="$DIST_DIR/Hermes-Bot-Native-${VERSION}-${ARCH}.dmg"
  STAGING_DIR="$DIST_DIR/.dmg-staging"
  rm -rf "$STAGING_DIR" "$DMG_PATH"
  mkdir -p "$STAGING_DIR"
  cp -R "$APP_DIR" "$STAGING_DIR/"
  ln -s /Applications "$STAGING_DIR/Applications"
  hdiutil create -volname "$APP_NAME" -srcfolder "$STAGING_DIR" -ov -format UDZO "$DMG_PATH" >/dev/null
  rm -rf "$STAGING_DIR"
  DMG_SIZE="$(du -sh "$DMG_PATH" | awk '{print $1}')"
  echo "==> Built DMG installer: $DMG_PATH ($DMG_SIZE)"
fi
