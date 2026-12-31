#!/bin/sh
# Installs the built app for the signed-in user of this Mac. Needs no administrator rights.
# Usage: install.sh <Remote Codex Screen.app>    or    install.sh --uninstall
set -eu
label=com.thegp.remotecodex.screen
home=$HOME/.local/share/remote-codex-screen
agent=$HOME/Library/LaunchAgents/$label.plist
domain=gui/$(id -u)

stop() {
  launchctl bootout "$domain/$label" 2>/dev/null || return 0
  tries=0
  while launchctl print "$domain/$label" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 50 ] || { echo "The old screen helper did not stop." >&2; exit 1; }
    sleep 0.1
  done
}

if [ "${1:-}" = --uninstall ]; then
  stop
  rm -f "$agent" "$home/run/screen.sock"
  rm -rf "$home/Remote Codex Screen.app"
  echo "Removed. You can also remove Remote Codex Screen under Privacy & Security in System Settings."
  exit 0
fi

app=${1:?Usage: install.sh <Remote Codex Screen.app>}
codesign --verify --strict "$app"
mkdir -p "$home/run" "$HOME/Library/LaunchAgents"
chmod 700 "$home" "$home/run"
rm -rf "$home/new.app"
cp -R "$app" "$home/new.app"
stop
rm -rf "$home/Remote Codex Screen.app"
mv "$home/new.app" "$home/Remote Codex Screen.app"
cat > "$agent" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$label</string>
	<key>ProgramArguments</key>
	<array>
		<string>$home/Remote Codex Screen.app/Contents/MacOS/RemoteCodexScreen</string>
		<string>--serve</string>
	</array>
	<key>LimitLoadToSessionType</key>
	<string>Aqua</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>2</integer>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>AssociatedBundleIdentifiers</key>
	<string>$label</string>
</dict>
</plist>
PLIST
launchctl bootstrap "$domain" "$agent"
echo "Installed. On this Mac's own screen, allow Remote Codex Screen under Privacy & Security:"
echo "  1. Screen & System Audio Recording"
echo "  2. Accessibility"
