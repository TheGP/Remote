# Remote user guide

[Back to the README](../README.md) · [Android setup](../android/README.md) · [Agent adapters](providers.md)

- [Coding agents](#coding-agents)
- [Connections](#connections)
- [Access and permissions](#access-and-permissions)
- [Appearance and notifications](#appearance-and-notifications)
- [Usage and resets](#usage-and-resets)
- [Projects and pins](#projects-and-pins)
- [Drafts and task recovery](#drafts-and-task-recovery)
- [Organizing conversations](#organizing-conversations)
- [Conversation titles](#conversation-titles)
- [Editing a conversation](#editing-a-conversation)
- [Queues and steering](#queues-and-steering)
- [Scheduled messages](#scheduled-messages)
- [Shared schedules](#shared-schedules)
- [Conversation sync](#conversation-sync)
- [Commands and skills](#commands-and-skills)
- [Attachments and file links](#attachments-and-file-links)
- [Inline diffs](#inline-diffs)
- [Prompt shortcuts](#prompt-shortcuts)
- [Workflows](#workflows)
- [Conversation MCP](#conversation-mcp)
- [Diagnostics](#diagnostics)
- [Development](#development)
- [Build](#build)

## Coding agents

The desktop model menu groups models by agent. To hand off an idle chat, choose a model under a different agent and send your next message. Selecting a model alone sends nothing. Finish or clear queued work and schedules first. The agents must have access to the same workspace on the same machine.

**What gets shared?** The new agent receives the title, recent user and assistant text from up to eight turns (20,000 characters total), and up to 30 changed file paths. Earlier attachments, command output, and private reasoning are excluded. The receiving agent uses this context to continue. A handoff can use more input tokens than a regular prompt.

Remote links the native sessions into one timeline on this desktop. Switch back to resume the previous session with updated context. Earlier sessions remain readable in the timeline. Other computers and native CLIs can still show separate sessions. See [providers.md](providers.md) for the adapter contract.

**Settings → Coding agents** enables Codex, ZCode and Claude Code independently. ZCode and Claude Code start disabled; enable each after installing and configuring its CLI. Executable paths are optional under local settings; use an absolute CLI executable or `.cjs` entry path when automatic discovery is unsuitable. Changing an agent's settings waits for its running tasks to finish while other agents' chats keep running. You can disable every agent and keep the app offline. ZCode and Claude Code offer **Ask before changes** and **Full access** using their native permission modes. Claude Code also supports Plan mode and custom Anthropic-compatible gateways. See [Claude Code setup](providers.md#claude-code-adapter).

**SSH** runs the enabled agents on the server. Install and sign in to each CLI under the SSH account. Claude Code requires Node.js 22.13 or newer with built-in SQLite and ZCode requires Node.js 24 or newer with the native SDK. Make Node and the CLIs available to non-interactive SSH sessions. The app also checks `~/.local/bin/claude` and `~/.local/share/zcode-cli/dist/zcode.cjs`. Local executable paths and login credentials stay on this computer. Only the shared Codex daemon keeps tasks running across disconnects.

Invalid saved connection settings open **Settings** with an error and keep the app disconnected. The original file stays untouched until you repair the settings and successfully **Save & connect**.

## Connections

Fresh installations start locally. To work on another machine at the same time, click the machine card at bottom left, choose **Add machine**, and enter the SSH host, workspace and agent settings. Leave **Connect automatically on startup** checked to join on launch and retry after a disconnection. Otherwise choose **Connect** when you need that machine.

With two or more machines, the sidebar groups projects by machine. Search covers all connected machines. Click a conversation to switch without stopping background tasks, workflows, queues or schedules. The machine name selects its last view, and the arrow collapses its projects. Use the machine picker in **Settings** to switch settings, then **Edit** to rename a machine, change automatic connection or remove an added machine. Removing it keeps its saved data for when you add the same SSH account, host and port again.

**Connect** appears only while disconnected. Finish running tasks on that machine before changing its connection. Reconnecting with the same settings reuses the running Codex process. Reading chat history never restarts that process.

Local mode uses the installed Codex, its existing login/configuration, and its conversation history. It prefers the current managed Codex runtime used by the desktop app, then checks PATH, common install paths, and nvm installations, including when launched from Finder. Set **Codex executable** to an absolute path to override discovery. An npm-installed Codex also needs its Node.js runtime. No separate API key is needed when Codex is already signed in.

SSH mode uses the server's Codex login and configuration. SSH credentials are handled by the system SSH client; the app saves only host, port, key *path*, and default workspace. The server must already be trusted in `~/.ssh/known_hosts` (`ssh dev@studio` once if setting up another computer). Encrypted keys work through your SSH agent or macOS Keychain. The app never copies private keys.

Enable **Settings → Remote machine · SSH → Shared Codex server** on each computer and connect to the same SSH account (for example `dev@studio`). This attaches each app to Codex’s managed background daemon over the existing SSH connection. Projects, names, archived chats, history, and running turns live on that server. Opening a conversation subscribes to its live events, and focusing the app refreshes the project/conversation list. Closing or reconnecting a client closes only its SSH proxy; it never stops or restarts the daemon. The server’s Codex must support `app-server daemon start` and `app-server proxy`. No network port is exposed, no periodic history copying is needed, and local conversations are not uploaded.

## Access and permissions

Default access is **Workspace access** with approval prompts. **Read only** prevents edits. **Full local access** or **Full server access** gives Codex the connected account's filesystem access and runs commands without approval prompts. The access selection is saved separately for each machine. Commands and conversation history stay on the selected machine. In ordinary SSH and local mode, closing the app disconnects its app-server process, so keep the app connected while a task runs. Shared Codex server mode keeps the remote daemon running independently of the client. Reconnect after an interruption, then reopen the conversation. Requests that time out may already have reached Codex; check history before resending.

## Appearance and notifications

Choose a theme in **Settings → Theme**: System, Light, Dark, Purple, Claude Code, Nord, or Midnight. Themes change colors immediately, keep the same fonts, and persist after restarting. Click **Done** to close settings. **Save & connect** appears only when connection settings change or Codex is disconnected.

Choose the app’s icon in **Settings → Logo**: R (the default) or Clover. Each device keeps its own choice. On a computer it changes the icon of the running app, while the icon of the closed app in the Finder or on the desktop stays the R.

**Settings → Sound on completion** is enabled by default. A quiet half-second chime plays when a chat finishes, including background chats. Intermediate queued turns, failures, interruptions, and duplicate events stay silent; nearby completions share one chime. Use the **Volume** slider (0–100%, default 50%) and **Preview** to choose a comfortable level, or turn sound off. The volume updates live and survives restarting without reconnecting chats; Preview shows playback failures, and playback diagnostics use the existing bounded log.

Questions and approval requests also play the chime and replace the working spinner with an amber dot. The open chat shows **Waiting for your answer** or **Waiting for your approval** until you respond. Queued messages keep waiting for the current turn to finish; answering resumes the working indicator.

## Usage and resets

The compact usage bars beside the access selector show remaining context and account quota. ZCode chats show each reported quota window. Codex chats show the tightest reported limit. Click the graphs to see reset dates and available early resets. On desktop, choose **Use reset** beside a Codex credit or a ZCode individual Coding Plan window (5-hour or weekly). Check the account location and confirm to spend one reset. Cancel is selected by default. For Claude subscriptions, **Manage resets on Claude.ai** opens the provider’s Usage page. Percentages stay in the graphs. Times use your local timezone. Opening the popup refreshes the data. Click outside or press Escape to close. Quotas also refresh automatically once a minute while the app is visible. Context appears when Codex reports token usage for the conversation; unavailable data shows **—**. Each connected machine uses its own Codex account and usage data.

On desktop, enable **Settings → Auto-reset ZCode at 1% remaining** and confirm once for the current connection. While connected, the app checks about once a minute and uses an available 5-hour reset at 1% remaining or below. Weekly resets stay manual. [ZCode chooses the oldest issued card](https://zcode.z.ai/en/docs/usage-stats) and does not let the app select a specific expiry.

## Projects and pins

Right-click a project → **Expand conversations** to show 30 conversations at a time in the sidebar. **Show fewer conversations** returns to the five-chat preview. In **Project settings…**, enable **Expand this project when the app starts** to expand it automatically and use its folder for new conversations. Other projects and your current conversation remain available. Themes and startup choices are saved in the app's local `preferences.json`.

Drag a conversation above or below another conversation in the same project to reorder it. The insertion line shows where it will land. Custom order and its cutoff for new conversations are saved by this app per project and machine and survive restarts. Existing orders acquire a cutoff once when loaded. New conversations stay above the saved order when older chats receive updates; pagination, pin changes, and refreshes keep that cutoff unchanged. Pinned chats stay above unpinned chats; each group can be reordered separately.

Click **New conversation → Browse** or **Choose project** to select a folder on the connected machine. For agents with project support, selecting a folder automatically creates or reuses its sidebar project. Selecting a different folder from an existing conversation starts a new conversation there; existing conversations keep their original folder. If an ungrouped conversation already uses the selected folder, it moves into that project with its history and draft intact. Selecting a conversation reads its history without taking a writer lock. Sending a message acquires the writer only when needed. If another Codex process owns that conversation, a compact notice keeps the draft intact and offers **Retry**; closing a tab in another app may leave its server running and retaining the lock. Stop or close that owning session/server before retrying. Use the model, reasoning, and access controls under the message box. **Stop** interrupts the current turn.

Saved projects appear as collapsible sidebar groups, with five recent conversations and **Load more conversations** below each group. Use **+** beside a project to start a chat in its saved folder. Right-click a project or use its **⋯** menu to rename it or move it up/down. Drag a project heading above or below another project to reorder them; names and order are saved in Codex. **New conversation** continues using the selected project. Drag a conversation onto a project group or back onto **Other conversations** to move it, including into collapsed projects. You can also right-click and choose **Move to project…**, or **No project** to return it to other conversations. Project definitions and conversation membership use Codex's native project API and persist on the connected machine; local and SSH projects stay separate.

Hover a conversation and click its pin icon to move it to the top of its project, or above other conversations when it has no project. Click the pin again to unpin. Pins persist after restarting the app, stay visible beyond the first page of history, and are separate for local Codex and each SSH host/port. Optional sync shares pins between Remote installations.

Hover over a message and click its pin icon to keep a short preview in the slim row above the conversation. Click the preview to show the original message; Codex fetches it directly and caches it until you close the conversation. **Load surrounding history** loads earlier pages only when requested; older agents without direct reads use paginated history. Automatic scrolling pauses while you read. **Jump to latest** resumes following new output. Click the pin again or **×** beside its preview to unpin. Up to 50 message pins per conversation survive restarts, separately for each machine; pins also work while Codex is running.

Hover over a message to reveal its recorded local date and time immediately beside the pin/edit controls. Dates also appear on keyboard focus, stay hidden otherwise, and do not use a tooltip. Messages without a recorded timestamp show **Time unavailable** on hover.

## Drafts and task recovery

The composer saves your draft after a three-second pause in typing. Switching chats, changing settings, sending, blurring the prompt, and closing flush immediately. Unsent composer drafts save separately for each conversation, new-chat project/folder, and machine. An idle conversation with unsent text or attachments shows a yellow dot; hover it to see **Unsent prompt**. Running chats keep their progress spinner. The dot survives chat switches and restarting, and clears when the draft is sent or removed. Text, attachments, model, reasoning, access, Plan mode, and send-time choice restore after restarting; the last unfinished chat or editor reopens without sending anything. Queue-editor and earlier-message editor text also survive restarting; Cancel explicitly discards that editor draft. Drafts clear after a successful send, queue save, or scheduled save; an unconfirmed send keeps its draft. Draft data is stored privately under the app data directory’s `drafts/` folder, with image files saved separately from text so typing does not rewrite them.

In message editors, **Enter** submits and **Shift+Enter** adds a new line. **Edit & resend** opens inside the message bubble. Switching chats keeps the edit draft. If a disk write fails, the editor shows the error and keeps the text in memory for the current app session.

Conversations show a spinner while Codex is working, a green dot when an unseen reply finishes, and a red dot if an unseen turn fails. When you quit, close the desktop window or restart macOS during a local chat task, the app requests a stop. On reopening, it sends one continuation in that chat if the same interrupted turn is still the latest, the original prompt was saved, and the workspace and permissions still match. The agent checks prior progress before continuing. Manual stops, crashes, reviews, workflows and scheduled jobs do not trigger this continuation. Interrupted tasks that need attention show a red **Interrupted** marker. Shared-server tasks keep running. Completion dots and manual unread markers are saved in `preferences.json` separately for each machine and survive app restarts and updates. Existing manual unread markers migrate from browser storage automatically. Replies stay read while the app is focused and the latest messages are visible. Opening the conversation, returning to the app, or scrolling to the latest reply clears its marker. These indicators work for pinned and recent conversations.

## Organizing conversations

Use the **Back** and **Forward** arrows beside **Conversations** to revisit chats across machines. On Mac, press **⌘[** or **⌘]**. **Alt+Left** and **Alt+Right** also work outside text fields.

Hold **Ctrl** and tap **Tab** to cycle through your 10 most recent chats in this session. Add **Shift** to cycle backward. Release **Ctrl** to switch or press **Esc** to cancel.

Click a conversation in the sidebar, then press **U** to mark it unread, including while its history is loading. Finishing that load or scrolling automatically keeps the manual unread mark; reading it or reopening it clears the mark. Plain **U** works while that sidebar row is focused and does not intercept typing in the composer, search, or editors. You can also right-click → **Mark as unread**, or press **⌘⇧U** on Mac / **Ctrl+Shift+U** on Windows for the selected chat. Unread chats have bold titles and a blue dot; working chats keep their spinner. Unread markers are saved by this app separately for each machine and clear when you reopen the conversation.

Click **Add note** under the project path to add a conversation note. Click the note to edit or delete it; **Enter** saves and **Shift+Enter** adds a line. Notes sync across computers and show an explicit choice if both copies change.

Use **Mark finished** in the conversation header to mute its title in the sidebar. Click **Finished** again to undo it. This manual mark survives restarts and syncs across computers; chats stay in their current list position.

**Search conversations** matches titles and, on Codex servers that support history search, message text. With a sidebar conversation focused, press **↑ / ↓** to open the previous or next visible conversation. Navigation follows the displayed order across projects and pins, skips collapsed groups, and scrolls the selected row into view. Clicking the already selected conversation keeps its history, reading position and draft; a failed history load can be retried by clicking it again. Arrow keys in the prompt, search, and editors keep their normal behavior.

Right-click an idle chat and choose **Archive conversation** to hide it and clear its pin and unread marker. Finish or remove queued work first. See the [desktop preview](../README.md#desktop-preview) for archive recovery and in-chat search.

## Conversation titles

New chats show the beginning of the first prompt until a title is ready. Right-click a chat and choose **Rename conversation** to set a permanent title. ZCode’s automatic titles are temporary. Remote requests its own title after the first accepted prompt or when you open an older ZCode chat with the first prompt available.

### OpenRouter setup

Set `OPENROUTER_API_KEY` in the environment that launches Remote, then start the app. The desktop app also accepts an encrypted `title-key.enc` in its settings folder. The main process reads the key for generated titles and [workflow decisions](#workflows). You can use ordinary chats without an OpenRouter key.

Title generation sends up to 4,000 characters of the first prompt to OpenRouter and excludes images. The app tries `openai/gpt-4.1-nano` and falls back to `qwen/qwen3-30b-a3b-instruct-2507`. If a title fails the language check, the next attempt tries the other model first. Failed requests leave the preview visible and retry twice at one-minute intervals. Reconnecting or refreshing the sidebar can trigger a later retry. Archiving cancels pending retries. Logs record title outcomes without the prompt or title text.

## Editing a conversation

Right-click a conversation and choose **Clone conversation** to copy its history into a separate chat. Hover an earlier user prompt and choose **Edit & resend** to replace that message and later replies in the current conversation, keeping its attachments, title, project, and pin. File changes are not undone. You can edit during a reply. **Stop & resend** waits for the reply to stop before replacing it. Cancel leaves the reply running. Existing queued messages stay paused after history changes. A failed resend keeps the edited draft in this chat’s paused queue. New chats use paginated history; older legacy or ephemeral chats cannot be edited in place and never silently create a copy. Messages added with Steer belong to their original turn; edit that turn’s initial prompt to rewind from its beginning.

![Editing an earlier prompt inline](screenshots/edit-and-resend.png)

## Queues and steering

While Codex is running, **Enter** or **Send** with **Now** selected saves a follow-up to send when the turn finishes. Queued messages appear above the composer; remove one with **×** or use **Steer** to send it into the current turn. Click the queued text or **Edit** to change it; **Steer** appears only on queued messages and sends that message into the running turn. An open queue editor pauses automatic sending until saved or closed. Queues, edits, images, and skill attachments are saved on this computer and survive app restarts. They stay separate for each conversation and machine. Restored queues, failed or interrupted turns, reconnects, and lost connections leave messages paused as **Waiting**; opening a chat does not send them. Use **Retry** to send the selected message when the conversation is idle. Other paused messages stay queued. Use **Steer** to send a queued message into an active turn. Healthy queues still send automatically after a successful turn. Failed sends stay queued for review and retry. Conversations open at the end without a scrolling animation.

Queued follow-ups wait for the previous task’s sync lock to release before starting, so normal completion does not leave them paused as “already running.” After a restart, Send checks for interrupted native work and clears stale busy locks only when Codex is idle.

Pinned conversation titles use a muted yellow color. Queued messages have a six-dot drag handle on the left: drag above or below another queued message to change the sending order. The order is saved across restarts; automatic sending waits while dragging and saving.

## Scheduled messages

**Recurring checks** — On desktop, choose the first delay beside **Send**, then change **No repeat** to an interval of 1–23 hours or 1–7 days. For example, start in one hour and repeat every day. **Send now** runs an early check and keeps the next scheduled time. **Edit** lets you change the interval or return to a one-time message. Cancel removes future runs. Repeats use elapsed hours, so daylight saving changes can shift the local time.

After sleep or downtime, the app sends one overdue check and skips missed intervals. Unconfirmed deliveries pause for review. Shared schedules need an updated, awake client connected to the conversation.

Choose **Now**, **1–23 hours**, or **1–7 days** immediately left of **Send** to send a message later. While Codex is working, the main button shows **Stop** for an empty prompt and **Send** when text or an attachment is present; **Now** keeps the normal follow-up queue behavior. Scheduled messages keep their text, images, skills, model, mode, and access settings on disk, separately for each local or SSH machine. The time resets to **Now** after scheduling; switching chats restores the saved draft’s send time, or **Now** when there is no draft. A clock beside the conversation shows saved scheduled work; the conversation shows its send time, **Edit**, and a cancel button. **Edit** changes the message and its local send date/time while keeping attachments and model settings. Delivery pauses while the editor is open; Enter saves and Shift+Enter adds a line. Unfinished scheduled edits survive app restarts. Cancel pending schedules before archiving.

The app checks due messages every 15 seconds while connected and after wake, waits for the conversation and its existing queue to become idle, and picks up overdue work after restart. It does not wake the computer. If delivery is unconfirmed, it does not automatically resend: check chat history before scheduling again. The scheduler MCP implementation is retained but disabled: it is not started or registered with Codex, and agents cannot see its tools.

## Shared schedules

**Settings → Sync** shares scheduled prompts through an SSH storage server such as `dev@studio`, independently of where coding agents run. The Sync section is at the top of Settings and shows the SSH server, editable server folder, resolved absolute path and folder size. Size refreshes on opening Settings or clicking Sync now; capped scans are labelled “At least”. Enable it with the same host/account/port and folder on each computer. The app installs small Node helpers and uses a private SQLite file at `~/.local/share/remote-codex/schedule-sync/schedules.sqlite`; the server needs Node.js 24+, with no NPM install or listening port. A custom server folder stores its own schedules.sqlite; changing destinations does not copy the previous data and is blocked while shared tasks are pending. Each client holds an SSH connection while open. Existing pending messages migrate with durable delivery IDs; disabling sharing never makes migrated copies locally runnable again.

History and image uploads/downloads use a separate SSH connection so large transfers cannot block folder-size checks, editing locks or sending messages. Transfers time out after 20 seconds without progress; slow transfers can continue as long as data moves. A failed transfer leaves the control connection available and retries from the durable outbox.

One awake app with the same provider/conversation ID and workspace claims a due message. The claim stays exclusive through its native turn; no eligible app means it waits. Shared edits use an expiring lock. Disconnects before sending allow another client to claim later; uncertain sends stay flagged and block later shared schedules in that conversation rather than automatically sending twice. **Check delivery** lets you explicitly dismiss one after checking history and running tasks on the sending computer. Local Codex schedules also require conversation ownership and imported history. Project files are not copied. Both apps being closed or asleep means no execution. Sharing retries after connectivity returns; **Sync now** requests an immediate check. Diagnostics use the existing 10 MB log limit and omit prompt content. Finished payloads expire after seven days; small deduplication records remain to prevent delayed laptops replaying old tasks. `node test/shared-schedules-live.cjs` tests real SSH storage with two fake native agents and an isolated temporary database; it never runs a real prompt.

## Conversation sync

Enable **Settings → Sync** on each computer with the same server and folder to share projects, full local Codex conversations, conversation pins, pinned messages inside chats, unread/completion markers, typed drafts (including images), message shortcuts and their send/fill behavior, and scheduled messages. Custom sidebar order and ordinary queued messages stay local. Queues require their client to remain open and connected; sharing the daemon alone does not move them to the server. A server reboot or daemon failure can still interrupt a running turn; reopening its saved history does not automatically restart interrupted work. Run `node test/shared-server-live.cjs` to verify two clients and disconnect/reconnect during a running test turn.

Under **Settings → Sync → Conversation history uploads**, choose **Every 10 minutes** (default) or **Immediate**. Local Codex history uploads in the background when a conversation is idle, including its native context, replies, tool output, diffs, message identities and image attachments. Linked history files become a self-contained compressed snapshot; content-addressed chunks avoid uploading unchanged data. ImageView tool events capture their images immediately under stable message identities, so reusing a screenshot filename cannot rewrite an older captured image; legacy images are frozen on their first export. Opening a synced conversation imports a private writable copy into the receiving Codex profile. Original histories remain untouched. Viewing never starts a turn; imported views use read-only access with automatic goal continuation disabled. File changes recorded in chat do not copy or apply project files. ZCode and Claude Code currently share app metadata only.

If Codex rejects an encrypted reasoning item containing a credential-redaction marker, the next explicit **Send** or **Edit & resend** repairs the owning computer’s idle or failed conversation in a private copy. Failure details survive restarts and message edits. The same conversation keeps its messages, tool output and visible reasoning; original and repaired snapshots are retained. Unrecognized encryption failures require investigation rather than discarding context. Scheduled tasks never initiate this repair.

Each local Codex conversation has one owning computer. Other computers can read it and type drafts; click **Use on this computer** to request ownership after its owner has uploaded history. **Cancel request** withdraws a pending transfer, including while the local coding agent is disconnected. Chats without a shared project ask you to choose their folder on this computer first. The owner blocks new sends, finishes its current run or question, confirms the final history upload, then transfers ownership. The receiving app reloads that final history before enabling Send. An offline owner keeps ownership until it reconnects; ownership never expires into a second running copy. Local history opens immediately without waiting for sync uploads. **Load latest messages** explicitly fetches another computer’s latest history; ordinary reads keep the local view. Owners can keep sending while their own history uploads, with ownership still checked before each send. Stop remains available for this app’s admitted local run when sync storage is offline. Hover over the small dot beside **Mark finished** for immediate status text; click it for sync details, conflicts and **Retry sync**. Sync notices stay out of the composer; click outside the panel or press Escape to close it. Local write authority is tied to this device, ownership epoch, native conversation and Codex profile; pending uploads and upload conflicts do not revoke it. Old upload parent revisions repair in the background only after verifying complete cached checksums and matching older records; legacy ImageView attachment-only differences preserve both snapshots before repair. Divergent histories keep an explicit conflict choice. **Retry sync** retries the affected conversation. **Use other version** requires an idle chat, keeps its old native history and opens the chosen shared version in a private copy. Scheduled messages follow ownership; ordinary queues remain on their original computer. Use an updated app on each PC; terminal Codex and older clients do not participate in these ownership checks.

Shared projects have a common identity and a separate folder binding on each computer. A project received from another PC shows **Choose folder on this computer…**; use that action (or **Project settings → Choose folder**) to select its checkout before starting work. Each computer publishes its current and previous project folders to sync storage, separately by device. These paths never change another computer’s project configuration: choose its folder explicitly. File links and changed-file paths resolve to that chosen folder, including links from older folder locations; original message text, patches and past commands stay unchanged. Drafts use the selected local root, and scheduled tasks remap workspace permissions and resolve skills locally before delivery. History sync does not copy repositories, credentials, MCP configuration or installed tools. Missing or corrupt local history pauses sync only for that conversation; other chats keep syncing, the previous shared snapshot stays intact, and retries never upload a partial history. History snapshots support up to 2 GiB before compression and 512 MiB of compressed history data, images to 20 MB each, and server storage to 8 GiB. Missing predecessor segments retry when the source or recovery data changes, after a 15-minute cooldown during history sync, or when you choose Retry sync.

Conversation changes save locally (typed prompts use the short save delay above), upload after a short debounce, and poll for remote updates every 15 seconds. A durable outbox retains stable operation identities and parent revisions across connection failures and restarts. Acknowledgment loss cannot replay accepted edits; malformed chains or unavailable attachments pause only the affected edits. Metadata transfers run before and between bounded history batches. Temporary server write failures retry after a short cooldown; **Retry sync** also retries paused metadata changes. Removing or replacing an unavailable draft attachment recovers the latest draft after checking server receipts and competing edits, without requiring the removed image. Disabling sync pauses transfers while local changes remain journaled for the next time it is enabled. Changing the server or folder initializes that destination without reconnecting coding agents. Concurrent draft or shortcut edits keep both versions and offer an explicit **Keep this version / Use other version** choice in the header dot’s sync panel. Deletions and operation receipts remain on the server so an old offline client cannot silently restore deleted drafts or replay accepted changes. Unused image uploads and local cache images are reclaimed after a one-hour grace period; current drafts, pending edits, conflicts and other saved sync destinations retain their images. Clients check server image availability before publishing, so images removed during a long pause upload again when needed. This sync uses the existing SSH connection and SQLite helper, with no additional listening service or npm installation. Test coverage is in `test/conversation-sync.test.cjs`, `test/conversation-state.test.cjs`, and the Electron renderer suite.

## Commands and skills

Command and tool rows show one line by default. Click to expand the full command and output. Scrollbars use a thin, muted style.

Type `/` in the composer to search commands and installed skills on the connected machine. Use ↑/↓ to select, Enter or Tab to choose, and Esc to dismiss. Commands include `/new`, `/model`, `/reasoning`, `/permissions`, `/plan`, `/review`, `/compact`, `/skills`, `/init`, `/project`, `/rename`, `/status`, and `/mcp`. Selecting a skill inserts its `$name` and attaches its skill path when sent. `/plan` toggles Plan mode for future messages; `/plan off` returns to normal mode. `/review` applies the selected access settings before reviewing uncommitted changes; if applying settings fails, the review does not start. `/compact` compacts conversation context.

## Attachments and file links

Drag images onto the chat, paste an image, or click **＋** to attach images. Review or remove previews before sending. Supports PNG, JPEG, WebP, and GIF (up to 10 images, 20 MB total); image-only messages work too. Images are sent over the active local/SSH connection and saved in Codex conversation history. Reopening the selected chat keeps its image draft. The composer briefly prevents editing while a send is being accepted, then restores typing without losing focus.

Screenshots in assistant Markdown, image-view tools, and image tool results appear inside the conversation. Click an image to enlarge it. File paths resolve on the connected machine, including workspace-relative paths; file previews support PNG, JPEG, WebP, and GIF up to 20 MB. Missing files show an explanation. External image URLs and SVG are not loaded.

Click web links in replies to open them in your default browser, including local development URLs such as `http://localhost:5173`. Middle-click and Cmd/Ctrl-click also open the browser. Right-click a web, file, or folder link and choose **Copy link** to copy its URL or full path, including any line and column. Relative paths use the original conversation’s folder. Chat stays in the app; unsupported link types and browser launch failures show an explanation.

File links open in the app selected under **Settings → Open file links with**: **VS Code** (default), **GitFerry**, **Antigravity IDE**, or **Show in Finder/file manager**. Absolute paths, workspace-relative paths, and `file://` links support `:line:column` and `#Lline` references, including bare filename targets such as `submitAppeal.ts:77`. Relative targets use the conversation’s folder. Changes save immediately without reconnecting chats. Local files must exist; SSH paths always stay remote. VS Code needs Remote SSH for remote links. The editor uses system SSH configuration; its resolved host port must match the chat’s port. Custom ports work through an SSH host alias configured with that port. Antigravity requires the separate Antigravity IDE, and file-manager opening is local only.

GitFerry opens the working file in its normal editable side editor at the requested line and column using its registered `gitferry://open` URL handler. No MCP server, configuration, token, or extra package is needed. The OS launches or activates GitFerry, which handles repeated clicks, startup, and unsaved editor buffers. Local and explicit SSH file locations stay separate, and GitFerry discovers the nearest repository/worktree. File opening requests are sent in click order. Opening a link never edits or saves files, stages changes, or switches branches.

## Inline diffs

Each reply with applied file edits shows a changed-files summary outside the activity log. Click the **files changed** header to expand file diffs; click it again to collapse them together. **Settings → Skip test files when expanding changes** is enabled by default; test/spec files and files in test folders stay collapsed, including newly reported tests. File names stay visible, and each file can still be opened manually. Turn the setting off to expand every file together. Expanded files stay open when more edits arrive. Reading a diff pauses automatic scrolling and keeps it anchored while output continues; **Jump to latest** resumes following the conversation. Counts describe added and removed lines across the recorded edits; failed or declined patches are excluded. Summaries also appear when reopening conversation history. Changes made only through shell commands are shown when Codex reports them as file-change items.

The small open-in-editor icon beside each file path jumps to its first changed line without toggling the diff; positions from older diffs are bounded by the current file length. Deleted files cannot be opened.

Inline diffs use GitFerry-style green/red row backgrounds, stronger changed-word highlights, old/new line numbers, and compact hunk separators. Copied patch text excludes the visual line numbers. Pinned messages and their top previews have a subtle yellow highlight in every theme.

## Prompt shortcuts

The small shortcut row above the prompt sends a saved message immediately, or queues it behind the current turn. **Review** sends “Review the diff for bugs and missing tests” with the actual `cr` skill attached from the conversation’s workspace. Use **+** to add a shortcut and right-click one to edit or delete it. New shortcuts open on the **Simple** tab. Choose **Send / queue immediately** or **Fill prompt only** there, or switch to **Workflow** for a multi-step shortcut. Switching tabs keeps both drafts until you save the selected tab or cancel. Fill mode adds its text to your existing draft, focuses the prompt, and waits for you to send; skill references resolve when sent. Existing shortcuts keep autosending by default. Shortcuts and their click behavior survive restarts. Autosend shortcuts preserve your typed message and image drafts and send now regardless of the composer’s scheduling selector. Missing skills show an error instead of sending plain text.

On desktop, choose **Settings → Share shortcuts**. Pick individual shortcuts or **Select all**, then **Export selected** to save a JSON file. To load a file, choose **Share shortcuts → Import file…**, expand the previews, and confirm **Import selected**. Imports append to your list and skip exact duplicates. They never run automatically. Files include saved prompts and workflow settings, so check for private text before sharing. Referenced skills must be installed separately.

## Workflows

On desktop, choose **+ → Workflow** in an existing conversation. Enter a check prompt, a stop condition, and one or more ordered steps. For example, use “Review the diff for bugs and missing tests” to check, stop when no problems or suggestions remain, and use “Fix the review findings and run relevant tests” as the step. The chat agent runs the prompts with the selected permissions. OpenRouter receives the stop condition and the check’s final text reply, which may contain code or other private information. Workflow checks use the same key as conversation titles. OpenRouter tries the latest DeepSeek Flash (`~deepseek/deepseek-flash-latest`), then the latest Claude Haiku (`~anthropic/claude-haiku-latest`). Qwen3.6 Flash (`qwen/qwen3.6-flash`) stays third even when retries swap the first two models. Models and prices can change without an app update. Each check and agent turn may incur charges.

If the agent is working or messages are waiting, clicking a workflow shortcut adds it to the end of the queue. You can drag the workflow to reorder it or remove it before it starts. Later messages wait for the entire queued workflow. If it fails or you stop it, the remaining queue pauses. Pending workflows restore paused after restart.

The **Workflow** tab has two editable OpenRouter prompts. The evaluation prompt tells OpenRouter how to judge each check against **Stop when**. Enable **Let OpenRouter check the previous reply before starting** to send the last completed reply to OpenRouter with a separate prompt that decides whether to skip the first check. For example, ask it to start fixing only if the last reply is a code review with actionable findings. An unrelated reply or an interrupted turn starts a fresh check. Steps run only when you launch the workflow, and starting with the steps counts as one iteration.

Open **OpenRouter response rules** to edit the word and condition for each action. For example, set **Run steps** to `REPAIR` when tests fail. Each word must be unique within its check. **Preview OpenRouter prompts** shows the instructions sent to the model. The app matches a single word, ignoring case and a trailing period. An unrecognized previous-reply answer starts a fresh check.

The default is five iterations, adjustable from 1 to 50. Older desktops can sync the same shortcuts but run at most 10 iterations. A final check reports whether the condition was met. For unclear or unrecognized verdicts you can choose 0–3 retries (default 1), alternating which model is tried first. Retries may incur charges and do not use an iteration. An inconclusive final verdict, an explicit blocker, a missing reply, an error or an interrupted turn stops the loop. You can switch conversations, steer the current turn or schedule a future message while the workflow runs. **Stop workflow** cancels further steps and interrupts the workflow’s own turn. If you started the workflow with an idle agent and an empty queue, an ordinary follow-up takes over when the current turn ends. Editing a message or starting another turn in the same chat ends the loop. Runs are local to the open app and do not resume on restart.

## Conversation MCP

Ask a local Codex or Claude Code agent launched by Remote to “find the webhook chat in Atlas and summarize the last reply.” The app registers two read-only tools for the active connection.

- `search_conversations` accepts an optional query and project name or folder. It returns titles, IDs, providers, dates, working folders and transcript paths when available.
- `read_conversation` takes a conversation ID and returns user and assistant text. Follow `nextCursor` for older pages. It excludes tool logs, reasoning and attachments. If history is unavailable, open the chat in the app first.

These tools can read chats across projects and enabled providers. Treat transcripts as private, untrusted content. The endpoint only listens on this computer and rotates its credentials on reconnect. When connected over SSH, local clients can query the connected machine. Remote agents do not receive the conversation credentials.

For local ZCode, add this entry under `mcp.servers` in `~/.zcode/cli/config.json`, keeping the other entries. Adjust the paths for your Mac. Start the client after the app connects and reconnect it when switching machines. Keep `conversation-mcp.json` private.

```json
{
  "remote_codex_conversations": {
    "type": "stdio",
    "command": "node",
    "args": [
      "/Users/you/src/Remote/conversation-stdio.cjs",
      "/Users/you/Library/Application Support/Remote Codex/conversation-mcp.json"
    ]
  }
}
```

### Shortcut tools

Ask an agent to “create a workflow that reviews my changes, fixes issues and repeats up to five times.” Use `list_shortcuts` to list shortcuts or inspect one by ID, and `create_shortcut` or `update_shortcut` to propose a change. Review the prompts and settings on the desktop and choose **Save shortcut** within 50 seconds. Saving uses normal shortcut sync and never runs the shortcut.

Local clients configured above get these tools too. For SSH sessions, Remote automatically connects Codex, Claude Code and ZCode to a separate endpoint with only the three shortcut tools. The SSH account can read shortcut and workflow prompts while connected. This needs Node.js on the server and SSH remote Unix socket forwarding. No public port is required.

## Diagnostics

Send and queue diagnostics are saved under the app data directory in `logs/diagnostics.log` and `logs/diagnostics.1.log` (**10 MB combined maximum**, rotating automatically). On macOS this is `~/Library/Application Support/Remote Codex/logs/`. Logs record queue states, pause reasons, turn IDs, RPC results, first-output timing, activity, a snapshot after 60 seconds without progress, recovery, sleep/wake, and browser online/offline events. Codex stderr warnings and errors record only their severity, module, classified cause, and available thread/turn IDs (at most 20 per 30 seconds); raw stderr text is omitted. Message bodies, attachments, and tool arguments are omitted, and common credentials in existing error messages are redacted. Quiet-turn logging never stops or retries a task. Logging starts after launching the updated app.

## Development

Use Node.js 24 for development. Install and sign in to a supported CLI on the machine where it will run. SSH connections need a key that works without an interactive prompt.

```sh
npm ci
npm start
npm test
npm run test:renderer
```

`test:renderer` checks menus, compact layout, queue editing/steering, image drafts, project grouping/creation/moves, and history behavior in an isolated Electron window without external services.

`CODEX_TEST_HOST=dev@studio npm run test:live` creates a temporary conversation on the specified SSH host, runs a text-only inference, reconnects and checks persisted history, then archives its own test conversation. Replace `dev@studio` with your own SSH account.

Desktop end-to-end tests (real inference and a read-only `pwd`):

```sh
npx electron . --smoke-test
npx electron . --smoke-test --local
```

These check reply sanitization, history streaming, approval drafts, mode settings, pins, and the folder picker in an isolated renderer, then test the selected connection. They use isolated app settings, save screenshots and results to `artifacts/ssh/` or `artifacts/local/`, and unpin/archive their test conversation after success.

### Sync performance

Sync performance check: eight polls against unchanged data, using local SQLite storage and fake native agents with the same inputs before and after optimization:

| Work | Before | After |
| --- | ---: | ---: |
| Schedule-list requests | 16 | 8 |
| Cache writes / UI notifications | 16 / 16 | 0 / 0 |
| Full-history reads during an active scheduled run | 8 | 0 |

Real schedule changes and delivery receipts still save immediately. Completion events finish normal runs; lightweight status checks recover missed events, with a full-history fallback after five minutes or immediately after reconnect/wake. Regression checks are in `test/shared-schedules.test.cjs` and `test/renderer.cjs`.

## Build

```sh
npm run package:mac
npm run package:win
```

For local macOS updates, run `npm run package:mac` then `npm run install:mac`. Reuse the fixed `dist/Remote Codex-darwin-x64` output instead of per-feature build folders. The installer verifies the staged app, swaps it without restarting running chats, and keeps just one compressed rollback at `~/Applications/.Remote-Codex-rollback.zip`. Old `.Remote-Codex-before-*` folders are removed unless a running app still uses them; after restarting, `npm run cleanup:mac` removes those remaining copies. Cleanup verifies the rollback archive before deleting backups. Builds exclude tests, installer scripts, and icon design previews.

The app bundles its runtime; SSH mode does not need a local Node.js installation. The local macOS script targets Intel Macs and macOS 12+. GitHub releases include separate Intel and Apple silicon builds. Electron 43 is pinned because Electron 44+ requires macOS 13. For an Apple Silicon build, use the same packager command with `--arch=arm64`. Builds are unsigned local builds. Windows output is a portable folder containing `Remote.exe`; copy the whole folder.

The app uses the official [Codex app-server protocol](https://learn.chatgpt.com/docs/app-server) over local or SSH stdio. The desktop client uses a sandboxed renderer, isolated preload, sanitized Markdown and strict SSH host verification. The conversation MCP endpoint listens on loopback.

Remote prevents automatic idle sleep while any chat is working; the screen can still sleep. The hold releases when all chats finish, stop, fail, or disconnect, and when the app exits.
