#!/bin/sh
# Gives Claude Code on this Mac eyes and hands: installs the computer service of NVIDIA NOCA for the signed-in user.
# Needs no administrator rights. The service only listens on this Mac itself and only answers with a key from this account.
# Usage: install.sh <Remote Codex Computer.app>    or    install.sh --uninstall
set -eu
version=v0.0.2
archive=noca-controllers-macos-arm64-$version.tar.gz
checksum=63b3c825de632cabe83d98576e8634061e8f4c7c2b8ea2bdacc12f3aa6f70ce9
label=com.thegp.remotecodex.computer
old=com.thegp.remotecodex.noca
home=$HOME/.local/share/noca-computer
agents=$HOME/Library/LaunchAgents
domain=gui/$(id -u)

stop() {
  for name in "$label" "$old"; do
    launchctl bootout "$domain/$name" 2>/dev/null || continue
    tries=0
    while launchctl print "$domain/$name" >/dev/null 2>&1; do
      tries=$((tries + 1))
      [ "$tries" -lt 100 ] || { echo "The old computer service did not stop." >&2; exit 1; }
      sleep 0.1
    done
  done
}

if [ "${1:-}" = --uninstall ]; then
  stop
  rm -f "$agents/$label.plist" "$agents/$old.plist"
  rm -rf "$home/Remote Codex Computer.app" "$home/app" "$home/keys" "$home/logs" "$home/download" "$home/run"
  rmdir "$home" 2>/dev/null || true
  echo "Removed. You can also remove Remote Codex Computer under Privacy & Security in System Settings."
  exit 0
fi

app=${1:?Usage: install.sh <Remote Codex Computer.app>}
codesign --verify --strict "$app"
umask 077
mkdir -p "$home/keys" "$home/logs" "$home/download" "$agents"
chmod 700 "$home"
cd "$home"

if [ "$(cat app/version 2>/dev/null)" != "$version" ]; then
  matches() { [ "$(shasum -a 256 "download/$archive" 2>/dev/null | cut -d ' ' -f 1)" = "$checksum" ]; }
  matches || curl -fL --proto '=https' -o "download/$archive" "https://github.com/NVIDIA/NOCA/releases/download/$version/$archive"
  matches || { echo "The download is not the expected file." >&2; exit 1; }
  rm -rf download/unpacked
  mkdir download/unpacked
  tar -xzf "download/$archive" -C download/unpacked
  found=$(find download/unpacked -type f -name computer_controller | head -1)
  [ -n "$found" ] || { echo "The download has no computer service." >&2; exit 1; }
  rm -rf app.new
  mkdir app.new
  cp "$found" app.new/computer_controller
  chmod 700 app.new/computer_controller
  for notice in LICENSE NOTICE THIRD_PARTY_NOTICES.md THIRD-PARTY.txt third_party; do
    place=$(find download/unpacked -name "$notice" | head -1)
    [ -z "$place" ] || cp -R "$place" app.new/
  done
  echo "$version" > app.new/version
  rm -rf download/unpacked
fi

if [ ! -s keys/cert.pem ] || [ ! -s keys/key.pem ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3650 -keyout keys/key.pem -out keys/cert.pem -subj /CN=localhost \
    -addext subjectAltName=DNS:localhost,IP:127.0.0.1 -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth 2>/dev/null
fi
[ -s keys/token ] || openssl rand -base64 32 | tr -d '\n' > keys/token

rm -rf new.app
cp -R "$app" new.app
stop
rm -f "$agents/$old.plist"
if [ -d app.new ]; then rm -rf app; mv app.new app; fi
rm -rf "Remote Codex Computer.app" "download"
mv new.app "Remote Codex Computer.app"
cat > "$agents/$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$label</string>
	<key>ProgramArguments</key>
	<array>
		<string>$home/Remote Codex Computer.app/Contents/MacOS/RemoteCodexComputer</string>
		<string>--run</string>
		<string>$home/app/computer_controller</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>COMPUTER_INTERACTION_HOST</key>
		<string>127.0.0.1</string>
		<key>COMPUTER_INTERACTION_PORT</key>
		<string>47810</string>
		<key>NOCA_SERVICE_AUTH_PUBLIC_DOCS</key>
		<string>false</string>
		<key>NOCA_SERVICE_AUTH_TOKEN_FILE</key>
		<string>$home/keys/token</string>
		<key>NOCA_SERVICE_TLS_CERT_FILE</key>
		<string>$home/keys/cert.pem</string>
		<key>NOCA_SERVICE_TLS_KEY_FILE</key>
		<string>$home/keys/key.pem</string>
	</dict>
	<key>WorkingDirectory</key>
	<string>$home</string>
	<key>StandardOutPath</key>
	<string>$home/logs/service.log</string>
	<key>StandardErrorPath</key>
	<string>$home/logs/service.log</string>
	<key>LimitLoadToSessionType</key>
	<string>Aqua</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>Umask</key>
	<integer>63</integer>
	<key>AssociatedBundleIdentifiers</key>
	<string>$label</string>
</dict>
</plist>
PLIST
launchctl bootstrap "$domain" "$agents/$label.plist"
echo "Installed. On this Mac's own screen, switch on Remote Codex Computer under Privacy & Security:"
echo "  1. Screen & System Audio Recording"
echo "  2. Accessibility"
echo "The service starts by itself a few seconds later."
