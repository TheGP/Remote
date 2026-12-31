# Remote for iPhone

Remote runs on iOS 18 or newer. Connect over SSH to a Mac or Linux server and choose a Codex, Claude Code or ZCode model in a new chat.

- Tap the server card for theme, completion volume, notifications, shortcut import/export and workflow setup.
- Add an optional OpenRouter key in Settings. It stays in Keychain. Titles send up to 4,000 characters of the first prompt, and workflow checks send your rules and the agent’s reply. Charges may apply.
- Add notes, mark chats finished, attach photos with **+**, and edit and resend messages in Codex or ZCode. Photos are resized to JPEG with a 300 KiB limit per photo and 600 KiB per message.
- Long-press a Codex chat to clone or archive it. Open the archive in the sidebar to restore it.
- Tap the usage meter to check and confirm a Codex or ZCode reset. Enable [server schedule delivery](../android/README.md#server-schedule-delivery) for recurring messages.

On iPhone Duo the layout follows the screen:

- **Closed:** the chat fills the screen and the conversations slide in from the left.
- **Open:** the conversations stay beside the chat.
- **Half open like a book:** the conversations and the chat each take one side of the fold.
- **Half open like a laptop:** messages are above the fold and the composer is below it.

## Build

Use Xcode 27 or newer. The fold-aware layout requires the iOS 27.1 SDK or newer. Builds with the iOS 27.0 SDK use the standard layout.

From the repository root:

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
open ios/RemoteCodex.xcodeproj
```

Create `ios/Local.xcconfig` with your team and an app identifier of your own, as shown in `ios/Signing.xcconfig`. Git ignores that file. Then select the iPhone and run. The phone needs **Developer Mode** (Settings > Privacy & Security). The build copies the shared page into the app with `ios/scripts/stage-web.sh`.

Run the unit tests with `xcodebuild test -project ios/RemoteCodex.xcodeproj -scheme RemoteCodex -destination 'platform=iOS Simulator,name=iPhone 17'`. Use the name of an installed simulator.

## Set up a Mac to chat with

On each Mac where the code runs:

1. Install Node.js 24 or newer and sign in to the Codex CLI. For other agents, see [Claude Code](#claude-code-on-a-mac) and [ZCode](#zcode-on-a-mac).
2. Turn on **System Settings > General > Sharing > Remote Login**.
3. In a checkout of this repository, run `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci`, then `npm run companion:mac -- --workspace ~/Projects`.

The installer copies the companion to `~/.local/share/remote-codex-android`, starts it with a launch agent whenever you are logged in, and checks that it reaches Codex. Run it again after updating the repository. It keeps `~/.config/remote-codex-android/config.json`. Logs are in `~/.local/share/remote-codex-android/companion.log`. Remove it with `npm run companion:mac -- --uninstall`.

If a desktop app already connects to that Mac over SSH, pass the same address with `--host user@name --port 22` so pins and shortcuts are shared.

### Claude Code on a Mac

The phone can also chat with the Claude Code command-line tool, with or without Codex on that Mac. The Claude desktop app is not needed. From a checkout on any Mac that can already log in with `ssh me@other-mac`, run:

```bash
npm run companion:mac -- --on me@other-mac --claude
```

Install Node.js 24 or newer and sign in to Claude Code on the target Mac first. The companion uses the same login or existing `~/.config/remote-codex/claude-code.json` settings as Remote on that Mac. Omit `--on` for a local install. The `--workspace` folder is on the target Mac.

A reply keeps running when the phone locks or loses its connection, and an open question is shown again when you return. Archiving and Codex projects are not available for Claude Code chats on the phone: choose a folder with **Browse** instead.

### ZCode on a Mac

Install the ZCode CLI and sign in on the Mac. Run `npm run companion:mac -- --zcode` there, or use `npm run companion:mac -- --on me@other-mac --zcode`. Add `--claude` to enable both. Codex is optional. Existing companion settings are kept.

A sleeping Mac cannot be reached. Away from its network, the phone needs a route to it, such as a VPN. Do not expose SSH to the internet for this.

Linux servers use the [Android companion setup](../android/README.md#companion-on-the-shared-server).

## Connect the iPhone

1. In the app, tap **Add Mac or Server**, then **Copy Public Key** or **Share Public Key**.
2. On the Mac, add that line to `~/.ssh/authorized_keys`.
3. Enter the host and username, tap **Connect**, and compare the fingerprint with the output of `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the Mac.

Add as many servers as you like and switch by tapping the server card under the conversations. To limit the phone’s key to the companion, prefix its line in `authorized_keys` with `restrict,command="/Users/me/.local/share/remote-codex-android/relay"`.

The phone creates its own Ed25519 key. Choose **Existing Key** to paste or import an Ed25519 or ECDSA key without a passphrase. Keys stay in the Keychain of that iPhone. RSA keys and RSA-only servers are not supported.

Replies already running in Codex, Claude Code or ZCode continue on the server when the phone disconnects. Remote requests extra time for active workflows when you switch apps. iOS can suspend the app before the next step, so keep it open for long workflows. Server schedules work while the phone is offline.
