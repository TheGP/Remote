#!/bin/sh
# Copies the shared desktop chat page into the app bundle. Usage: stage-web.sh <destination>
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$1
if [ ! -f "$root/node_modules/marked/lib/marked.umd.js" ] || [ ! -f "$root/node_modules/dompurify/dist/purify.min.js" ]; then
  echo "error: Run npm ci in $root first." >&2
  exit 1
fi
rm -rf "$out"
mkdir -p "$out/assets" "$out/node_modules/marked/lib" "$out/node_modules/dompurify/dist"
cd "$root"
cp style.css renderer.js path-mapping.js title-icons.js workflow-rules.js handoff.js openrouter.js shortcut-files.js android/web/android.css android/web/android.js android/web/dictation.js ios/web/ios.css ios/web/controls.js ios/web/orders.js ios/web/work.js "$out/"
cp assets/completion.wav "$out/assets/"
cp node_modules/marked/lib/marked.umd.js "$out/node_modules/marked/lib/"
cp node_modules/dompurify/dist/purify.min.js "$out/node_modules/dompurify/dist/"
awk '
  /machine-settings[.]|src="machines[.]js"/ { next }
  /name="viewport"/ { sub(/initial-scale=1/, "initial-scale=1, viewport-fit=cover"); viewport = /viewport-fit=cover/ }
  /src="renderer.js"/ {
    print "  <link rel=\"stylesheet\" href=\"android.css\">"
    print "  <link rel=\"stylesheet\" href=\"ios.css\">"
    print "  <script src=\"openrouter.js\" defer></script>"
    print "  <script src=\"shortcut-files.js\" defer></script>"
    print "  <script src=\"android.js\" defer></script>"
    print "  <script src=\"dictation.js\" defer></script>"
    print "  <script src=\"controls.js\" defer></script>"
    print "  <script src=\"orders.js\" defer></script>"
    print "  <script src=\"work.js\" defer></script>"
    renderer = 1
  }
  { print }
  END { if (!viewport || !renderer) exit 1 }
' index.html > "$out/index.html" || { echo "error: index.html no longer has the expected viewport or renderer line." >&2; exit 1; }
