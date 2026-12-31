# Remote for Android

The Android app reuses the desktop chat renderer and connects to a shared Codex server over SSH. It targets Android 10 and newer with an updated System WebView. It shares pins, notes, finished conversations, shortcuts and schedules with the desktop through the companion. Drafts and ordinary follow-ups stay on the phone. Choose a Codex, Claude Code or ZCode model in a new chat. Each agent runs on the server.

## Using the phone app

- Tap the server card in the sidebar and choose **Saved servers**. Add a server, tap one to switch, or choose **Edit** to update or remove it. The app connects to the last selected server on startup and retries dropped connections while open. A changed SSH fingerprint still requires confirmation. Switching during a workflow asks for confirmation.
- Your existing server and drafts carry over. Each new account gets its own drafts and queue. Changing a profile’s SSH address, port or username starts a separate set, so use **Add server** to keep the old account accessible.
- In Settings, **Add OpenRouter key** stores the key encrypted with Android Keystore. The phone calls OpenRouter directly. Naming unnamed chats sends up to 4,000 characters of the first prompt. Workflow checks send the configured rules, condition and agent reply. Charges may apply.
- Choose **Review & fix workflow** in Settings to preview and save a five-iteration template. You can change its steps and limits, or use **+ → Workflow** for a custom workflow. Running and queued workflows keep their SSH session open when you switch apps or lock the screen. They still need a network connection and stop if you force-close Remote or Android terminates it.
- Long-press a conversation to **Clone** or **Archive** it. Open the archive icon next to Refresh in the sidebar to search and **Restore** conversations. Archive changes also apply on the shared Codex server.
- In Settings, choose a theme and a logo (R or Clover), preview the completion sound or change its volume. These preferences stay on the phone. Open **Android notifications** to allow workflow status and completion notifications.
- **Import or export shortcuts** in Settings uses the Android file picker. Select individual shortcuts or all of them. Review imported instructions before saving.
- Tap **Add note** or **Mark finished** in the conversation header. **Edit & resend** replaces the selected prompt and removes later replies. Changes to files remain.
- Tap **+** beside the model to attach a photo. Android resizes photos to JPEG, up to 300 KiB each and 600 KiB per message.
- Tap the usage meter to see available Codex or ZCode reset credits. **Use reset** asks for confirmation and checks availability again before spending the credit.
- With server schedule delivery enabled, choose a delayed send time and a repeat interval. The server continues the schedule when the phone is offline.

Reconnect the updated desktop to upgrade an app-managed companion. The first upgrade restarts that service and retains the previous bundle. Manual installations need the updated companion files and a service restart.

## Build

Use JDK 17, Android SDK Platform 36, and the Android build tools. From the repository root:

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
android/gradlew -p android :app:assembleDebug
```

The debug APK is under `android/app/build/outputs/apk/debug/`. The **Android APK** workflow signs and attaches an APK and its SHA-256 checksum to an existing GitHub release. Configure the four `REMOTE_CODEX_ANDROID_*` signing secrets defined in the workflow before running it.

## Companion on the shared server

Connect the desktop app to the SSH account with **Shared Codex server** enabled. On Linux with systemd, Node.js 24, and a signed-in Codex CLI, Remote installs and starts the Android companion automatically. It uses the desktop's sync database when it is on the same SSH profile. If the sync folder changes or setup fails, check the Android companion message in desktop Settings. The Android app can then connect to the same account.

### Add ZCode or Claude Code to either phone app

On a Mac, use the [Mac companion installer](../ios/README.md#zcode-on-a-mac). On a new Linux installation the companion picks up agents enabled in the desktop SSH profile. Sign in to each CLI as the server user first.

For an existing installation, update the companion, then set `"zcode": true` or `"claude": true` in `~/.config/remote-codex-android/config.json`. Set `zcodePath` or `claudePath` to the absolute executable path if needed. Restart the Linux service with `systemctl --user restart remote-codex-android` when it is idle, then reconnect the phone. The existing config is preserved on upgrades.

Codex supports archive, restore and cloning. ZCode supports editing and steering. A running Claude Code or ZCode reply stays on the server if the phone disconnects. Reopen the chat to see the reply or answer a pending question.

### Manual setup

Use a disposable workspace and database for the first setup. Install Node.js 24 and the shared Codex daemon under the same Unix account used by the desktop client. Place the repo checkout at `~/.local/share/remote-codex-android/app`, run `npm ci --omit=dev` there, and install the supplied systemd unit to `~/.config/systemd/user/`. Adjust the Node and Codex binary paths in the unit to the installed paths.

Create `~/.config/remote-codex-android/config.json` with private permissions:

```json
{
  "desktopHost": "user@shared-server",
  "desktopPort": 22,
  "workspace": "/home/user/project",
  "database": "/home/user/.local/share/remote-codex/schedule-sync/schedules.sqlite",
  "dispatchSchedules": false
}
```

Use the exact SSH host value and port from the desktop's shared-server profile for the sync identity. On the phone, enter a DNS name or address the phone can actually reach. Set `database` to the desktop's existing sync database when the disposable test passes.

Start with `systemctl --user enable --now remote-codex-android`. Enable systemd linger for the server account if schedules must run during logout.

On the phone, enter the host, port, and SSH username. To use an existing key for that account, tap **Import SSH private key** to choose a file or **Paste SSH private key** to paste its text. Enter its passphrase if it is encrypted. The app saves the encrypted credentials after SSH authentication succeeds. It runs `remote-codex-android` if that launcher is on the server's PATH. Otherwise it uses `node` from the PATH and the default companion paths above.

To use a phone-generated key, tap **Copy phone’s public key** and add it to the account's `authorized_keys` using a separate entry. Set the command and paths for that account:

```text
restrict,command="/usr/local/bin/node /home/user/.local/share/remote-codex-android/app/android/companion/relay.cjs /run/user/1000/remote-codex-android/control.sock" ssh-rsa PHONE_PUBLIC_KEY
```

On the first connection, the app displays the server's SSH fingerprint. Confirm it to connect. The app remembers it and prompts again if the server's SSH identity changes. The companion listens on a private Unix socket. A phone-generated key can be revoked by removing its `authorized_keys` entry.

## Server schedule delivery

Update all desktops using the shared profile to a build with server schedule ownership support before enabling `dispatchSchedules`. Back up the existing sync database, then set the flag to `true` and restart the service. The registration grants delivery to the server worker for that exact profile while the Android and desktop schedules still use the same database. The worker uses the existing delivery leases and confirmation records. Keep the companion's `runner.json` with the service configuration so restarts recover the same worker identity.

To test, schedule a disposable prompt from Android, close both clients, and reopen the conversation after the due time. Verify one turn and one sent receipt. Also confirm the desktop sees pins and shortcut edits made from the phone. Run `node --test test/android-companion.test.cjs` for isolated protocol and delivery checks.

To return delivery to the desktop, let the worker finish its active delivery receipts, set `dispatchSchedules` to `false`, and restart the companion once. It releases its registration for that profile.

If `runner.json` is missing, stop the companion service and restore its ownership from the existing sync database. Use the same config and socket paths as the service.

```sh
systemctl --user stop remote-codex-android
node android/companion/server.cjs --recover-runner "$HOME/.config/remote-codex-android/config.json" "$XDG_RUNTIME_DIR/remote-codex-android/control.sock"
systemctl --user start remote-codex-android
```

Recovery leaves delivery records in SQLite. Review any unconfirmed or interrupted deliveries with **Check delivery** before retrying.
