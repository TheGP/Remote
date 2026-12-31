#!/bin/sh
# Builds "Remote Codex Screen.app" for Macs with Apple silicon. Usage: build.sh <folder> [signing identity]
# Sign every build with the same identity. macOS otherwise asks for its two permissions again after each update.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1
identity=${2:--}
app="$out/Remote Codex Screen.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$here/bundle/Info.plist" "$app/Contents/Info.plist"
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos15.0 -o "$app/Contents/MacOS/RemoteCodexScreen" "$here"/*.swift "$here/../ios/RemoteCodex/ScreenWire.swift"
codesign --force --options runtime --sign "$identity" "$app"
echo "$app"
