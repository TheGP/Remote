# Remote for iPhone

Remote runs on iOS 18 or newer. Connect over SSH to a Mac or Linux server and choose a Codex, Claude Code or ZCode model in a new chat.

- Tap the server card for theme, logo, completion volume, notifications, shortcut import/export and workflow setup.
- Add an optional OpenRouter key in Settings. It stays in Keychain. Titles send up to 4,000 characters of the first prompt, and workflow checks send your rules and the agent’s reply. Charges may apply.
- Add notes, mark chats finished, attach photos with **+**, and edit and resend messages in Codex or ZCode. Photos are resized to JPEG with a 300 KiB limit per photo and 600 KiB per message.
- Long-press a Codex chat to clone or archive it. Open the archive in the sidebar to restore it.
- Tap the usage meter to check and confirm a Codex or ZCode reset. Enable [server schedule delivery](../android/README.md#server-schedule-delivery) for recurring messages.

On iPhone Duo the layout follows the screen:

- **Closed:** the chat fills the screen. Its buttons are in the system's strip beside the chat, below the clock, and the conversations slide in from the left.
- **Open:** the conversations stay beside the chat.
- **Half open like a book:** the conversations and the chat each take one side of the fold.
- **Half open like a laptop:** messages are above the fold and the composer is below it.

Scrolling the chat shrinks the composer to one line. Tapping it brings back the full composer with its options.

The microphone button dictates into the composer. The text appears while you talk, and nothing is sent until you send it. The first use downloads a voice model (335 MB, Cohere Transcribe 2 Nano, Apache 2.0), which runs on the phone with [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (MIT). Recordings are never stored and never leave the phone.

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

### See and control the Mac's screen

The screen button in the app shows the Mac's screen live, with a Mac keyboard and two thumb pads. The left pad works like a trackpad. The right pad magnifies around the pointer while you hold it, and **2×** and **3×** keep it magnified. On the picture itself, tap to click, slide to scroll, pinch to zoom, and hold to drag or right-click. Hold the microphone key to dictate into the Mac.

The layout follows the phone here as well: like a laptop with the screen above the fold, like a book with the keys on the right page, and sideways with a keyboard you can move and resize. Full screen works in every position.

It needs a small helper on the Mac (Apple silicon, macOS 15 or newer). Build it with Xcode installed, using a signing identity from `security find-identity -v -p codesigning`:

```sh
mac-screen/build.sh ~/Desktop "Apple Development: Your Name (TEAM)"
mac-screen/install.sh ~/Desktop/"Remote Codex Screen.app"
```

For another Mac, copy the app and `install.sh` there and run the second command on it. Then, on that Mac's own screen, allow **Remote Codex Screen** under **Privacy & Security** in both **Screen & System Audio Recording** and **Accessibility**. The Mac has to stay signed in and unlocked.

The helper opens no network port. Only the phone's SSH login reaches it, and only for the same account. A key that is limited to the companion with `command=` cannot open the screen. Remove the helper with `mac-screen/install.sh --uninstall`.

`mac-screen/check` is a small test program: it acts as the phone and saves the last picture. Run the helper with `--demo` to try everything with a drawn desktop and without permissions.

### Speak orders and let the AI use the Mac

The button with the sound wave takes a spoken order. Hold it while you speak, or tap it to start and again to end. A small conversation over the picture shows your words while you speak, and below them what the Mac or the AI makes of it. If nothing was understood, it says so.

Easy steps begin while you still speak. After “go to google.com and then” the page already opens, and you go on: “search for flights to Koh Samui and tell me the cheapest one”. The Mac searches by itself, and the AI only does the last part. Before you are done, only steps that change nothing begin: opening pages and apps, searching and scrolling. Clicks, keys and typed words wait until you have finished.

- Short orders run at once and need no AI: “scroll down”, “press Return”, “copy that”, “type Hello Dana”, “click Send”, “open Safari”, “go to YouTube”, “search for jazz”. The Mac looks for the name itself. If it finds nothing, or more than one thing, the AI gets the order.
- On iPhones with Apple Intelligence (iOS 26 or newer), Apple’s model on the phone also understands freer words such as “could you open up that Google page”. It may only start with the harmless steps above, and only with words that you said.
- Everything else goes to the open chat as a normal message: “answer the last mail from Dana and say Friday works”. The conversation shows each step and the answer. You can stop the AI there at any time. If your order makes no sense to it, it asks back.
- As soon as you use the Mac yourself, the AI stops. **Continue** lets it go on. While it waits for your answer, you can look around first.
- When macOS asks for the password of the Mac, the AI stops and your iPhone shows what it is for, with a field for it. What you type goes over SSH straight into that window and nowhere else: not to the AI, not into the chat, and it is not saved. When the window closes, the AI goes on by itself. Until then, spoken orders are not passed on, because they could be the password. Only “cancel” works: it closes the window on the Mac, and then the AI does not go on. **Cancel** on the iPhone does the same.

The AI gets the window in front together with your order, so it can start at once. It sends several steps together, and between them the Mac only waits until the window is calm. For these orders Claude Code runs without its thinking phase. If a gateway is set up in `claude-code.json`, only the newest picture of the screen goes to it. Older ones no longer show how the screen looks, and they make every answer slower. A small relay in the companion leaves them out; it only listens on that computer, and the chat itself keeps all pictures. The same chat thinks as usual when you write to it outside the screen.

Claude Code needs the small app **Remote Codex Computer** for this (Apple silicon, macOS 15 or newer). Build it with the same signing identity as above, and install it on the Mac that Claude Code runs on. The installer also sets up the computer service of [NVIDIA NOCA](https://github.com/NVIDIA/NOCA), a download of about 80 MB. The AI does not use that service at the moment, because our own app is much faster:

```sh
mac-computer/build.sh ~/Desktop "Apple Development: Your Name (TEAM)"
mac-computer/install.sh ~/Desktop/"Remote Codex Computer.app"
```

Then switch on **Remote Codex Computer** under **Privacy & Security** in both **Screen & System Audio Recording** and **Accessibility**, and start a new turn in the chat. Codex brings its own computer control and does not use this.

The app opens no network port. Only programs of the same account reach it. An order from the open Mac screen is the permission: the AI does what it says at once, including sending, deleting and buying, and is told to leave alone what you did not mention. If you write to it in the chat instead, it asks before such steps. Commands and file changes follow the access setting of the chat. During an order from the screen nobody is asked, so what that setting does not allow is left out. The AI never types into password fields, does nothing while macOS asks for a password, and sees pictures of the windows it works in, which go to your model provider. To keep it away from a program, name a part of the program's path in `~/.config/remote-codex/mac-tools.json`: `{"avoid": ["/1Password.app/"]}`. Remove everything with `mac-computer/install.sh --uninstall`.

Linux servers use the [Android companion setup](../android/README.md#companion-on-the-shared-server).

## Connect the iPhone

1. In the app, tap **Add Mac or Server**, then **Copy Public Key** or **Share Public Key**.
2. On the Mac, add that line to `~/.ssh/authorized_keys`.
3. Enter the host and username, tap **Connect**, and compare the fingerprint with the output of `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the Mac.

Add as many servers as you like and switch by tapping the server card under the conversations. To limit the phone’s key to the companion, prefix its line in `authorized_keys` with `restrict,command="/Users/me/.local/share/remote-codex-android/relay"`.

The phone creates its own Ed25519 key. Choose **Existing Key** to paste or import an Ed25519, ECDSA or RSA private key without a passphrase. RSA imports accept OpenSSH and PEM (PKCS#1 or PKCS#8) keys of at least 2048 bits. The [pinned SSH library](https://github.com/lograker/swift-nio-ssh/tree/594f6996be422940b5556de0ce935da87fbbfc68) uses RSA-SHA2-512 for login. The server still needs an Ed25519 or ECDSA host key. Keys stay in the Keychain of that iPhone.

## Leave the app and get notified

When you leave the app or lock the phone while the AI is working, the app keeps listening and notifies you when the answer is ready, when the AI needs your OK or an answer, or when it stopped with a problem. Tapping the notification opens that chat. iOS asks for permission with your first message. Notifications show the title of the chat and the beginning of the answer. To hide them on the lock screen, use **Settings > Notifications > Show Previews**.

Nothing goes through a push service: the phone listens over its own SSH connection. That works with a free Apple account, but iOS decides how long an app may listen:

- On iOS 26 and newer, the app may go on for as long as the answer takes. The system shows this as an activity that you can stop.
- On older versions it is about half a minute. The same applies when iOS ends the activity early. The app then tells you that the AI is still working, and looks again whenever iOS lets it, which can take a while.
- If you swipe the app away in the app switcher, it cannot notify you.

Workflows send their next step from the phone. The app asks iOS for extra time while one is running, but iOS can end it, so keep the app open for long workflows. Server schedules work while the phone is offline.

If you return within about 20 seconds, or while the AI is still working, the chat is simply still there. After that the app connects again. Meanwhile it shows the chat as you left it, and then adds what is new. Work on the server continues in any case.

## Several iPhones

Turn on “Share with My iPhones” on the Servers screen of the iPhone that already reaches your Mac. Your other iPhones with this app then get the servers, the settings and the key that opens the servers. They need the same Apple Account and iCloud Keychain, which carries everything encrypted end to end. Nothing is shared until you turn this on.

- Every iPhone can then open your servers. If you lose one, remove the key from `~/.ssh/authorized_keys` on each server.
- An iPhone keeps its own key as a second try, for servers that only know that one.
- Keys that you pasted for a single server stay on that iPhone. Chats are on the server anyway, and the voice model is downloaded on each iPhone.
- If you stop sharing, each iPhone keeps what it has.

## Background agents

When Claude Code starts agents or commands in the background, a line above the message box says how many are working. Tap it to see what each one is doing, its steps and its time. Tap an agent for its task and its report. The answer ends when the agents are done, and you can write in the meantime. A command that never ends, such as a web server, is stopped ten minutes after the answer.

If Claude Code crashes, the connection to the AI fails or the AI sends an empty answer, the companion lets Claude Code go on by itself, up to three times in a row.

## Opening and connecting

The app connects by itself whenever you open it. If that fails, for example because of a weak signal, it tries again after 3, 6, 12 and then every 20 seconds while it is open. It does not try again when the server rejects the key.

When you come back, the chat shows its newest messages, also if you had scrolled up before. If you were away for less than 20 seconds, it stays where you left it. A chat that stopped because of a problem says so at its end.

Your last chat shows at once from a copy on the phone. After connecting, the app also saves the last messages of your eight newest chats in the background, but only of chats with something new. The phone keeps up to 60 chats this way, with their text but without tool output. You can read them without a connection.
