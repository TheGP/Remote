# Remote

**Run Codex, Claude Code, and ZCode side by side on your computer or over SSH.** Queue the next task while an agent works, inspect the diff in chat, and turn a review you repeat every day into one button.

[**Download for macOS, Windows, or Android**](https://github.com/TheGP/Remote/releases/latest) · [Quick start](#quick-start) · [Try a review workflow](#turn-a-code-review-into-one-button) · [User guide](docs/guide.md)

![Remote connected over SSH, showing a pinned explanation, changes to two files, and another chat working in the background](docs/screenshots/workspace.png)

## Quick start

1. **Pick a build** from [Releases](https://github.com/TheGP/Remote/releases/latest). On Mac, choose `macos-arm64` for Apple silicon or `macos-x64` for Intel. On Windows, extract the whole `windows-x64` ZIP and open `Remote.exe`.
2. **Choose where the code runs.** Start locally with an installed, signed-in CLI. For a server, click the machine card at the bottom left, choose **Remote machine · SSH**, and connect to an account with the CLI installed and signed in.
3. **Open a project.** Codex is enabled by default. Enable Claude Code or ZCode under **Settings → Coding agents**, then choose **New conversation**, a folder, and a model. To [hand off an idle chat](docs/guide.md#coding-agents), pick a model under another agent and send your next message.

On mobile, [install the Android APK](android/README.md) or [build the iPhone app](ios/README.md). Both connect over SSH to a companion running Codex, Claude Code or ZCode. Choose a model in a new chat to switch agents.

## Give the agent its next task while it works

Suppose one order triggered two confirmation emails. While the agent fixes the race, queue “Check what happens if the email service times out,” then add **Review & fix** behind it. Switch projects while the queue runs.

![A scheduled log check, a queued follow-up with Edit and Steer controls, and a review workflow next in line](docs/screenshots/queue.png)

- **Change priorities.** Drag a follow-up to reorder it, edit it inline, or choose **Steer** to give it to the running agent.
- **Check back later.** Schedule a one-time prompt or [repeat a check](docs/guide.md#scheduled-messages) hourly, daily, or weekly. An awake, connected client sends it when the chat is idle. [How shared schedules work](docs/guide.md#shared-schedules)
- **Keep your place.** Pin a specific answer, add a reminder under the chat title, or mark the conversation finished. Each chat keeps its own draft.

## Turn a code review into one button

[**Get the Review & fix shortcut**](docs/review-and-fix.json) · [Workflow settings](docs/guide.md#workflows)

Download the JSON file using **Download raw file** on GitHub. In **Settings → Share shortcuts → Import file…**, preview the prompts and choose **Import selected**. Importing saves the shortcut without running it.

Click **Review & fix** in a conversation to have the agent review the working tree, fix actionable findings, run relevant tests, and check again. The example stops after a clean review or five iterations. You can change the prompts, steps, stop condition, and limit under **+ → Workflow**.

| Build your own workflow | Share just the shortcuts you choose |
| --- | --- |
| ![Workflow editor with the review prompt, stop condition, fix step, and iteration limit](docs/screenshots/workflow.png) | ![Export dialog with three shortcuts selected for sharing](docs/screenshots/share.png) |

Workflow decisions require an [OpenRouter key](docs/guide.md#openrouter-setup). OpenRouter receives the evaluation instructions, stop condition, and review reply, which may include private code. Agent steps run with the chat’s permissions. Both services may charge for usage.

## See exactly what changed

Expand a file to see changed words, line numbers, and separate totals excluding tests. Click the icon beside its path to open the first change in your editor.

![An inline webhook diff with the old and new lines highlighted and test changes counted separately](docs/screenshots/inline-diff.png)

Took the wrong approach? **Clone conversation** to explore another solution, or [edit and resend an earlier prompt](docs/guide.md#editing-a-conversation) to replace later replies. Editing chat history leaves file changes in place.

## Work across machines

| What you want | How to do it |
| --- | --- |
| Work locally and on several SSH servers at once | Use [Settings → Add machine](docs/guide.md#connections). Search across machines and switch chats while other tasks keep running. |
| Keep a task running when you close the laptop | Enable [Shared Codex server](docs/guide.md#connections). Codex keeps running on the SSH host. Reconnect from another desktop, Android or iPhone. |
| Move a local conversation to another computer | Turn on [Sync](docs/guide.md#conversation-sync) and choose the local project folder on each machine. Full history sync covers Codex. Claude Code and ZCode share app metadata. Project files stay separate. |
| Find a decision from an older chat | Ask a local Codex or Claude Code agent to “find the webhook chat in Atlas and summarize why we changed delivery.” The [conversation MCP tools](docs/guide.md#conversation-mcp) can search titles and read replies across projects. |
| Track usage before a long run | Check context and quota beside the prompt. Open the [usage panel](docs/guide.md#usage-and-resets) for reset times and available credits. |

## Find and recover conversations

Upgrading from Remote Codex? Your existing settings and conversations carry over. Screenshots use sample conversations.

**Find a message.** Press **Cmd+F** on Mac or **Ctrl+F** on Windows. Use **Enter** and **Shift+Enter** to jump between matches, then **Escape** to close. Older matches appear as history loads. Choose **Load surrounding history** to read nearby messages. Offline search covers loaded messages only.

<details>
<summary>See search results inside a conversation</summary>

![Two matches for receipt in a conversation, with the active match highlighted](docs/screenshots/find.png)

</details>

**Restore a chat.** Undo an archive within 10 seconds, or open the archive beside Refresh and search by title, folder, or ID. Choose **Restore** to bring the conversation back. The archive lists connected agents. Codex and Claude Code keep their own archives. Remote hides ZCode chats without moving their history.

<img src="docs/screenshots/archive.png" alt="Archive search for webhook showing Codex, Claude Code, and ZCode conversations with Restore buttons" width="540">

**Recover a queue.** After an agent error, continue the conversation manually. When that turn succeeds, earlier waiting messages resume in order. Unconfirmed sends stay paused for review.

## Documentation

[Desktop guide](docs/guide.md) · [Android companion](android/README.md) · [Agent setup and adapters](docs/providers.md) · [Run from source](docs/guide.md#development) · [Build the app](docs/guide.md#build)
