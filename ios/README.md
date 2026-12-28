# Remote Codex for iPhone

The iPhone app uses the same chat page as the desktop and Android apps and connects over SSH to the Mac or Linux server where Codex or Claude Code runs. It needs iOS 18 or newer. The scope matches the [Android app](../android/README.md): shared pins, shortcuts and schedules work, while file editing, image attachments, ZCode and Claude Code are outside this build.

On iPhone Duo the layout follows the screen:

- **Closed:** the chat fills the screen and the conversations slide in from the left.
- **Open:** the conversations stay beside the chat.
- **Half open like a book:** the conversations and the chat each take one side of the fold.
- **Half open like a laptop:** messages are above the fold and the composer is below it.

## Build

Use Xcode 27 or newer. From the repository root:

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
open ios/RemoteCodex.xcodeproj
```

Create `ios/Local.xcconfig` with your team and an app identifier of your own, as shown in `ios/Signing.xcconfig`. Git ignores that file. Then select the iPhone and run. The phone needs **Developer Mode** (Settings > Privacy & Security). The build copies the shared page into the app with `ios/scripts/stage-web.sh`.

Run the unit tests with `xcodebuild test -project ios/RemoteCodex.xcodeproj -scheme RemoteCodex -destination 'platform=iOS Simulator,name=iPhone Duo'`.

## Set up a Mac to chat with

On each Mac where the code runs:

1. Install Node.js 24 or newer and sign in to the Codex CLI. For Claude Code, see [below](#claude-code-on-a-mac).
2. Turn on **System Settings > General > Sharing > Remote Login**.
3. In a checkout of this repository, run `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci`, then `npm run companion:mac -- --workspace ~/Projects`.

The installer copies the companion to `~/.local/share/remote-codex-android`, starts it with a launch agent whenever you are logged in, and checks that it reaches Codex. Run it again after updating the repository. It keeps `~/.config/remote-codex-android/config.json`. Logs are in `~/.local/share/remote-codex-android/companion.log`. Remove it with `npm run companion:mac -- --uninstall`.

If a desktop app already connects to that Mac over SSH, pass the same address with `--host user@name --port 22` so pins and shortcuts are shared.

### Claude Code on a Mac

The phone can also chat with the Claude Code command-line tool, with or without Codex on that Mac. The Claude desktop app is not needed. From a checkout on any Mac that can already log in with `ssh me@other-mac`, run:

```bash
npm run companion:mac -- --on me@other-mac --claude
```

This needs Node.js 24 or newer on the other Mac. It installs Claude Code there if it is missing, using the official installer, then starts the companion and asks for one short test reply. Leave out `--on` to set up the Mac you are on. Folders given with `--workspace` are folders on the other Mac.

Without further options, Claude Code uses the login of that account. To use another Anthropic-compatible service, add its address and model:

```bash
npm run companion:mac -- --on me@other-mac --claude-url https://gateway.example/api --claude-model some-model
```

The command asks for the token without showing it and stores it only on the other Mac, in `~/.config/remote-codex/claude-code.json`, readable by that account alone. Settings that get no reply are not kept. Use `--claude-token` to enter a new token. The settings apply to chats from the phone and the desktop app; `claude` in a terminal keeps its own.

A reply keeps running when the phone locks or loses its connection, and an open question is shown again when you return. Archiving and Codex projects are not available for Claude Code chats on the phone: choose a folder with **Browse** instead.

A sleeping Mac cannot be reached. Away from its network, the phone needs a route to it, such as a VPN. Do not expose SSH to the internet for this.

If the Codex app is installed on that computer, the phone shows its projects, their order and pins, and the projects it keeps on other servers. The companion only reads the app’s files. It reaches those servers with the computer’s own SSH keys and uses the Codex server already running there; it never installs or starts one. Renaming, pinning and reordering projects stay in the Codex app. To show only this computer’s conversations instead, add `"codexApp": false` to `~/.config/remote-codex-android/config.json` and run the installer again.

Linux servers use the [Android companion setup](../android/README.md#companion-on-the-shared-server).

## Connect the iPhone

1. In the app, tap **Add Mac or Server**, then **Copy Public Key** or **Share Public Key**.
2. On the Mac, add that line to `~/.ssh/authorized_keys`.
3. Enter the host and username, tap **Connect**, and compare the fingerprint with the output of `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the Mac.

Add as many servers as you like and switch by tapping the server card under the conversations. To limit the phone’s key to the companion, prefix its line in `authorized_keys` with `restrict,command="/Users/me/.local/share/remote-codex-android/relay"`.

The phone creates its own Ed25519 key. You can paste an Ed25519 or ECDSA key without a passphrase instead. Keys stay in the Keychain of that iPhone. RSA keys and RSA-only servers are not supported.

The app disconnects in the background and reconnects when you return. Work already running in Codex continues on the server.
