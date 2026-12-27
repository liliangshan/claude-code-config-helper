# Changelog

All notable changes to this extension are documented in this file.

## [3.2.169] - 2026-12-28

### Fixed

- Parallel chats now save large replies in chunks so long conversations can keep saving. Reopening the chat or paging through history preserves the original text without duplicating tool output.
- Restarting the CLI in a parallel chat now works even if the latest save fails. The previous checkpoint stays intact, and new messages wait until saving works again.

### Added

- Remote Office diagnostics now distinguish image upload failures from transcript delivery and acknowledgement failures without logging image URLs or message content.

## [3.2.168] - 2026-12-25

### Added

- Remote Office: **Manage binding → Bind current directory** can now take a folder back from ZoneCode on the same computer. It names the app and computer that manage the folder and asks before switching. Both chat areas move together; local chats, processes, task queues and credentials stay where they are.
- If ZoneCode may still have unfinished tasks in the folder, they are listed by computer, area and state, and nothing is switched. Finish or stop them there and check again. **Force takeover** asks for your account password, pauses the folder for up to 10 minutes and needs a second confirmation of the listed risk. It never runs those tasks again. Closing the dialog lets ZoneCode continue at once.
- When both apps have access to the same folders, confirming the same computer lists the folders to release first.

### Changed

- Refusals about who manages a folder now say what to do next, in all seven interface languages.
- A lost reply is settled by looking up the original decision, never by sending it again.
- Requires a service that supports directory ownership. With an older service, binding works as before.

## [3.2.167] - 2026-12-24

### Added

- Remote Office: this extension now registers itself as its own app on your computer, so the service can tell it apart from ZoneCode on the same machine. It happens once, after your saved folders reconnect. No binding, task or sign-in changes.
- **Sign in → Link a record of this computer** connects the record another app created here. Both apps keep their own credentials. The list no longer offers another app's record for recovery, because that would sign the other app out.
- If another computer has registered the same folder path, binding asks whether it is this computer. Choosing **Not now** changes nothing.

### Changed

- A folder managed by another app is set aside on its own. Other folders in the same window stay connected.
- Requires a service that supports app registration. With an older service, Remote Office works as before.

## [3.2.166] - 2026-12-24

### Fixed

- Parallel chats using an Anthropic-protocol provider now forward the CLI's `anthropic-beta` header, matching the main chat. Requests no longer fail with `thinking.adaptive.display: Input should be 'summarized', 'omitted'` because the header was dropped.

## [3.2.165] - 2026-12-24

### Fixed

- Parallel chats using an Anthropic-protocol provider no longer fail with `metadata.session_id: Extra inputs are not permitted`. The extension now keeps its internal session ID local instead of sending it upstream.

## [3.2.164] - 2026-12-22

### Fixed

- Main and parallel chats now advance the queue when the CLI finishes the foreground turn, even if a command timed out and kept running in the background. A later background notification cannot finish the next task.
- If the relay becomes busy just after a task is claimed, an untouched task keeps its place in the queue instead of failing. The extension never automatically resends an input that may have reached the CLI.

### Added

- Stalled tasks can now offer **Force continue** and **Force stop** together in the extension and supported Remote Office clients. Continue sends only “继续” to the original session, without repeating the prompt or attachments. Stop requires confirmation and respects a manually paused queue.

## [3.2.163] - 2026-12-22

### Fixed

- Successful bindings can reconnect even if another chat has an outdated target. An explicit rebind now checks the controller’s current version before retrying a stale target.
- Switching between the two official connection routes no longer makes an existing workspace look unbound or restarts its binding at version 1. Main and parallel chats keep their own targets, queued tasks and pending results.

### Added

- Use Remote Office → Manage binding → Switch route to change the connection for this workspace without unbinding it. The extension checks the destination before reconnecting. Tasks that need review stay paused until you act.

## [3.2.162] - 2026-12-22

### Changed

- Successful tasks in main and parallel chats no longer trigger VS Code popups. Results still appear in the task queue and sync to remote clients. VS Code still notifies you when a task fails, stops or needs review.

## [3.2.161] - 2026-12-22

### Changed

- When File Assistant is enabled, AI can select and upload one workspace file based on the conversation. You can reply with just a filename or a list number without repeating the upload request or typing the full path.
- The extension checks the current session and the file selected by the tool instead of matching your message against fixed phrases. Workspace boundaries, sensitive-file checks and duplicate upload protection still apply.

## [3.2.160] - 2026-12-22

### Fixed

- The extension no longer blocks connection tests or uploads of images and files when a configured HTTPS storage hostname resolves to a supported private address. This includes Tencent COS's same-region VPC gateway, Alibaba Cloud OSS, and private S3-compatible proxies.
- Pasted screenshots can now upload through the COS VPC gateway. The extension still verifies the certificate against the configured hostname. Network restrictions for downloading images from pasted HTML, accessing cloud metadata, and running automatic cleanup are unchanged.

## [3.2.159] - 2026-12-21

### Fixed

- File Assistant now recognizes local `vscode-userdata` storage in trusted desktop VS Code workspaces. Selecting a storage connection no longer fails with `SCOPE_CHANGED` just because VS Code uses this URI scheme.

### Changed

- Open File Assistant directly from the Remote Office panel next to Manage Binding. The original settings entry remains available.
- When a compatible remote client requests a manual queue refresh, the extension reports the latest run status for the selected workspace and chat before returning the queue, even if the queue version has not changed. Refreshing does not restart or resubmit a task.

## [3.2.158] - 2026-12-20

### Added

- File Assistant is off by default. Once enabled for a tested storage target, an explicit request to upload one workspace file runs without another confirmation. If the file is ambiguous, the assistant asks which one to upload.
- Main and parallel chats now receive a separate result with the complete copyable link, even if the model never sends a final reply. Private links show their expiry and are not saved in chat history. Remote uploads require a controller that supports file results.

## [3.2.157] - 2026-12-20

### Fixed

- The parallel chat now shows a loading state after a window reload and retries for up to ten seconds while the previous extension host releases the conversation. If the conversation is still in use, a Retry button replaces the blank pane without taking the lock from another window.

### Changed

- Remote workspaces now receive the first visible text time of each intermediate and final reply in main and parallel chats. Streaming updates keep that time. Older histories fall back to the original message time.

## [3.2.156] - 2026-12-20

### Added

- Supported mobile workspaces can now show the latest 20 conversation entries separately from the latest 20 tool calls. Public replies from main and parallel chats update while a task is still running, so a burst of tool calls no longer pushes the conversation out of view.

### Changed

- The extension negotiates split records for each workspace binding. Older controllers, older clients and desktop views keep the original mixed history without unfinished replies.
- Rapid updates are combined, and the extension retries unconfirmed snapshots after a connection or storage failure without resubmitting the task.

## [3.2.155] - 2026-12-19

### Fixed

- Starting a new task flow after completing the previous one now keeps the creation tool available across file reads and other tool calls in both main and parallel chats. A failed replacement leaves the completed workflow intact. Stopping a pending creation does not cancel another conversation's workflow.

### Added

- Supported remote workspaces can send Markdown files alongside images, including in queued tasks. The extension checks the file type, size and contents before handing attachments to the selected conversation. Each message accepts up to five attachments, with a 1 MiB limit per UTF-8 `.md` file.

## [3.2.154] - 2026-12-19

### Changed

- Dedicated compaction logs in main and parallel chats now distinguish local configuration and validation errors from connection failures, upstream HTTP errors and incomplete summaries. They show whether the relay attempted an upstream request and whether it detected summary text and completion before and after conversion.
- When the extension blocks an automatic retry, the warning now includes `firstFailure` with the original request ID, timestamp, protocol, available upstream status and redacted reason. The local HTTP 400 stays separate from the upstream response. Retry behavior is unchanged.

## [3.2.153] - 2026-12-18

### Fixed

- Main and parallel chats no longer mistake compaction instructions quoted in a previous summary for a new compaction request. Ordinary messages and workflow follow-ups use the chat model again. Real compaction failures still block automatic retries.

### Added

- The desktop queue can continue an unresolved task in its original conversation instead of skipping it. On supported controllers, Android, mobile web and WeChat can also force a continuation while a workflow or retry is idle, without desktop confirmation. The extension sends only `继续` once, without replaying the original text or attachments.
- Continuations recheck the original session and attempt, leave live generations and approval requests alone, and preserve manual pauses and earlier failure receipts.

## [3.2.152] - 2026-12-18

### Fixed

- Regular Responses chats now place nonblank top-level instructions in the first `developer` message before converting history. A tool update such as `tool_addition` or a history that starts with a non-user message no longer prevents prompt prefix reuse.

### Changed

- Removed routine paste, CLI reuse, message delivery, and task-flow logs. The editor relay still rejects invalid requests with HTTP 403 without logging each `EDITOR_RELAY_REJECTED` warning.

## [3.2.151] - 2026-12-18

### Fixed

- To improve prompt cache reuse across turns, the Responses relay now sends historical `system` messages as `developer` messages in their original positions. Only top-level instructions go before the first user message. A trailing `developer` message is sent as-is, without adding a placeholder user message or making an extra request.
- This layout now applies to regular Responses chats across all models, with or without Explicit Prompt Cache. Compaction, internal requests, and native web search keep their previous layouts.

## [3.2.150] - 2026-12-18

### Fixed

- Responses requests for `gpt-6.3-astra` and `gpt-astra-last` now reuse the same instruction layout with or without Explicit Prompt Cache. Recognized CLI startup blocks, including embedded MCP status, and restored environment blocks after compaction move ahead of the first user message. Separate notifications stay in place.
- On supported VS Code runtimes, chat queues now release write access automatically when the extension host exits. Recovery handles interrupted legacy locks without replaying tasks, and queue warnings distinguish active writers from storage errors.

## [3.2.143] - 2026-12-17

### Changed

- With Explicit Prompt Cache enabled, Responses requests for `gpt-6.3-astra` and `gpt-astra-last` now put reusable instructions and the recognized CLI startup environment before the first user message. This helps reuse the prompt prefix across tool calls while preserving later reminders, tool results, and the gateway's 30-minute cache settings.

## [3.2.142] - 2026-12-17

### Added

- Markdown files opened successfully with `Read` now appear in Recent Files and the Task Flow picker on mobile web and WeChat. Reading a file again moves it to the top without creating a duplicate. The index stores the path, not the text returned by `Read`.

## [3.2.141] - 2026-12-17

### Fixed

- Stopping a parallel chat now releases pending tool requests so the next queued message can start after the CLI stops. Late replies from the previous run no longer block or finish the next turn.
- Chat queues and parallel sessions now recover locks from a verified previous boot of the same host. Eligible legacy queue locks require confirmation in VS Code. Recovery preserves task history and does not replay interrupted work.

## [3.2.140] - 2026-12-17

### Added

- With a compatible controller and mobile client, you can stop a stalled task or end a pending manual retry from the mobile web or WeChat workbench. The extension checks the exact task and attempt before acting. A manually paused queue stays paused.

### Fixed

- Retrying after a failed compaction now clears the failure for that session only. If the previous turn is still busy, the chat explains why the retry did not start.
- Continuing the queue after a failure now releases the matching retry without resending the failed task. Parallel chats keep the Stop action available until the CLI turn ends.

## [3.2.139] - 2026-12-16

### Fixed

- The first reply in a new chat now appears in the main chat as soon as it arrives. Previously, the queue could show a completed task while the chat kept showing a spinner. You no longer need to reopen history to see the reply.

## [3.2.138] - 2026-12-16

### Added

- Linked mobile clients can browse task results for the current conversation. With a compatible controller and client, the list includes up to 20 recent tasks across batches, newest first.
- The extension checks workspace access and verifies the selected result before sharing its details. Viewing results does not resume the queue or rerun a task.

## [3.2.137] - 2026-12-16

### Changed

- View result now opens the selected task in the Task history dialog instead of expanding the queue row. Choose All tasks to browse the full history.
- Running tasks show the local time of the last model output (HH:mm:ss). Tool heartbeats and usage updates do not advance the clock.
- Removed routine request recovery and CLI busy/idle logs. Recovery behavior and failure warnings are unchanged.

## [3.2.136] - 2026-12-16

### Changed

- Normal relay requests no longer log context limits, forwarding URLs, authentication details, request headers or usage summaries. Usage tracking and redacted diagnostics for failures and timeouts remain available.

## [3.2.135] - 2026-12-16

### Fixed

- Main chat keeps the original messages and edit draft when a resend fails. If delivery is uncertain, the extension waits for review instead of sending again.
- Switching conversations restores the original task queue. Checking a missing submission receipt no longer clears a newer draft or its attachments.
- Paging through long chats preserves the reading position and selection. Replies outside the visible window now update the unread indicator and native task list.
- Managed attachments no longer expose private file references in restored messages, copies or resend drafts. Resending requires the original verified files.
- Failed tasks no longer show progress as a final answer. If a saved result cannot be verified, the queue shows only its summary.

### Remote office

- After the controller update, new extension sign-ins are valid for 100 calendar years unless revoked. Existing sign-ins keep their original expiry. Web, Android WebView and mini-program sessions remain at 365 days.

### Upgrade note

- Use matching extension and chat page versions. If a submission is awaiting confirmation, check the original queue before submitting again.

## [3.2.134] - 2026-12-14

### Added

- Task history now shows intermediate model replies in order, including Task Flow continuations. Each reply can be copied separately. Thinking and tool activity are excluded, and the final answer appears only once.

## [3.2.133] - 2026-12-14

### Added

- Open Task history next to Task Flow to review finished tasks, their final answers and completion times. History is shared by conversations in the same trusted workspace, newest first, under `.LLSOAI/task-history/`. Keep this folder private.

## [3.2.132] - 2026-12-14

### Fixed

- Visible thinking now stays with its own model request instead of accumulating above the first tool in a long reply. Each request keeps its own expand/collapse state in the main, left and editor chats.

## [3.2.131] - 2026-12-14

### Changed

- Main and left chat snapshots now share `.LLSOAI/chat/YYYY-MM-DD/<sessionID>/` by local request date. Each day keeps its own latest request. Compaction can back up the same session’s last request from an earlier day. Existing archives are left in place.

## [3.2.130] - 2026-12-14

### Changed

- Main and left parallel request archives use the native CLI session UUID as the folder name. Latest snapshots and compaction backups retain embedded images, including images returned by tools. Credential filtering still applies to text and structured secrets. Treat these local files as private.

## [3.2.129] - 2026-12-14

### Changed

- Main and left parallel chats now automatically save a local, redacted upstream request snapshot per conversation in `.LLSOAI/chat/` in trusted workspaces. Compaction preserves the previous snapshot and its own input separately. These files can contain private messages, tool output and code. Exclude them from source control, web serving and uploads.

## [3.2.128] - 2026-12-14

### Changed

- The built-in prompt now asks models to use loaded tools directly, avoid duplicate ToolSearch queries, and try at most one different query before switching to an alternative or reporting a blocker.

## [3.2.127] - 2026-12-14

### Fixed

- Task Flow now includes the exact task ID in continuation prompts. Invalid IDs and unchanged statuses no longer trigger unlimited retries in the main, left or editor chats.
- After three automatic retries without progress, the workflow pauses without advancing its steps or starting the next queued request.

## [3.2.126] - 2026-12-14

### Changed

- The main, left and editor chats now show Task Flow progress and the task queue in one compact, theme-aware panel. Both lists start collapsed and open independently. Queue controls remain available when folded.
- The queue badge counts all unfinished tasks, including the current turn exactly once. Completed, cancelled and retained failed items are not included.

## [3.2.125] - 2026-12-13

### Added

- With a compatible controller, the Web and WeChat workbenches can show read-only Task Flow progress for the selected main or parallel conversation. Expand the panel above the task queue to see step titles, descriptions and status. Progress updates do not dispatch a task or change queue order. Large lists show a partial-view notice.

## [3.2.124] - 2026-12-13

### Fixed

- Large parallel conversations no longer need a full in-memory transcript for each checkpoint. Existing large histories are streamed on first open and moved to a paged format on save. Keep `history-bodies/` together with `meta.json` when backing up a session. Older versions cannot open converted sessions.
- Native history restoration reads recent records from the end of the file. Tool calls without a confirmed result now show Interrupted after host recovery instead of continuing to spin or appearing successful. Unconfirmed queue items still require review and are never automatically replayed.

## [3.2.123] - 2026-12-13

### Changed

- The mobile web, App and WeChat workbenches now show the current chat model beside a localized Switch button. The extension sends only the display name for the selected workspace or parallel chat. The full list is loaded when the picker opens.
- The model row is hidden during submission, execution, queue waits and review, including paused queues with pending work. If a task starts while the picker is open, the picker closes without applying a draft choice. The row returns when the chat is idle.

## [3.2.122] - 2026-12-13

- Shared desktop, mobile web, App and WeChat tasks use the same host-checked controls. The computer can resume a reconnected queue without reopening the submitting device. Live positions start at 1; a manual pause or an uncertain result still needs a decision.
- The host saves images with each submission or edit before confirming it. Individual results are queued durably for delivery to the original binding, with separate success, failure, cancellation and review notices.
- With a compatible controller, mobile users can choose a normal chat model for the current workspace or parallel conversation without changing the global default.

## [3.2.121] - 2026-12-13

### Changed

- Stop current response now cancels just the selected live turn. Once the stop is confirmed, waiting tasks continue in order, or the next new message runs immediately. Pause still holds the queue. This applies to the main, parallel and editor chats and to live stops from the mobile workbench.

### Added

- With a compatible controller, App, mobile web and WeChat can show redacted summaries of desktop tasks submitted in the linked directory and edit or remove waiting items. Local attachments stay on the computer.
- The mobile workbench can review an uncertain receipt for its own task. Stop keeps the remaining queue paused; skip and resume continues without replaying the original task.

## [3.2.120] - 2026-12-12

### Added

- With a compatible Remote Workspace server, Android and WeChat users can stop a task they submitted that still shows as running after the CLI is idle. This pauses the queue without stopping another session. If the result is unclear, review it on the desktop before resuming.

### Fixed

- If a parallel or editor chat cannot save its history at the end of a turn, the extension now records the verified result and pauses later tasks when queue storage is still writable. A failed history write no longer leaves its temporary file behind.
- Code blocks in final replies now stay in order with the surrounding Markdown when synced to the mobile workbench.

## [3.2.119] - 2026-12-12

### Added

- Main, parallel, and editor chats can now queue files and images, with or without a text prompt. Preview images or add and remove attachments while editing a waiting task without losing its place in the queue.
- With a compatible Remote Workspace server, Android and WeChat clients can add tasks to the desktop queue, edit their waiting tasks, and pause or resume the queue. Older clients can still send directly when the chat is idle.

### Fixed

- Draft files now sit directly above the chat input, below the task queue, so they are separate from attachments already saved with a task.
- A queued task following a direct send starts automatically only after the original turn reports success. An interrupted or unconfirmed turn pauses the queue instead of replaying work.

## [3.2.118] - 2026-12-11

### Added

- Main, parallel, and editor chats now have local task queues. While a task is running, send another text prompt to queue it, or edit and remove waiting items before they run.
- Queues keep waiting tasks across restarts. If the previous task's outcome is unknown, the queue pauses for review rather than replaying it.

### Changed

- The composer keeps its Send button and running animation while a task is active. Stop is in the queue header, separate from Pause, which pauses only future tasks.

### Fixed

- Prompts starting with absolute file paths are no longer mistaken for slash commands. Attachments and slash commands that cannot be queued leave the draft intact and show a warning.
- If a parallel chat's saved model is disabled or missing, the chat explains how to choose another model. Failed text tasks can be copied or removed, existing history stays intact, and changing models does not automatically resend the failed task.
- Delay-based wake-ups now accept an omitted, null, or blank absolute time.

## [3.2.117] - 2026-12-10

### Added

- A new command, "Recover Damaged Image Settings", rebuilds a damaged image configuration after confirmation. It backs up the damaged file first, keeps stored keys, and does not overwrite a configuration that another window has already repaired.

### Fixed

- An invalid data frame from an OpenAI-compatible provider no longer ends a chat turn as a successful empty reply. The turn now reports a single error and settles usage once.
- A Responses turn that ends with `[DONE]` while a local tool is still pending is no longer treated as complete. The tool is not run and no follow-up is scheduled.
- Compaction requests no longer carry ordinary chat rules, workflow tools or the idle watchdog. A dedicated compaction that returns a truncated or filtered summary is reported as failed instead of succeeding.
- Token accounting no longer adds the previous turn's input to a turn that reports zero input, and budget counters written by several windows are merged instead of overwriting each other.
- Requests with an invalid message structure, or that become empty after conversion, are rejected locally with a 400 instead of being sent to the provider.
- Renaming a session appends a title record instead of rewriting the history file, so messages the CLI appended are kept. Long files and escaped titles are read correctly.
- History lists share a bounded number of file handles, and one unreadable session file no longer fails the whole list.
- The first response of a main chat turn stays with the right session even when it arrives before the session ID. A late or duplicate completion no longer clears the busy state of another request.
- A hidden send, such as one waiting on compaction, no longer switches the route you selected.
- An independent chat that failed to close keeps its session slot until the original process is confirmed stopped.
- Task snapshots and scheduled wake-ups are claimed under a file lock. Two windows no longer overwrite each other or deliver the same wake-up twice, and delivery receipts distinguish not delivered, delivered and unknown.
- Setup commands, the wizard and the chat picker no longer run competing operations at the same time. An empty window can save a machine-level CLI path but no longer writes project settings.
- Update checks ignore pre-release versions, and reinstalling the same CLI release reuses the verified file instead of downloading it again.
- Install, image and artifact locks are recovered only when the original process is confirmed gone. CLI archive extraction no longer blocks the editor.
- In a multi-root workspace, a missing folder no longer blocks valid remote bindings, and one damaged image task file no longer hides the others. Image delivery retries no longer re-read and re-encode images while the chat is busy.
- QR sign-in retries only the original ticket. The same SSH or WSL host can reuse its verified device binding, and account forms keep the entered password when the two entries differ.
- Error details without an error code are shown as written instead of being replaced by a translated message.
- Credentials in published remote workspace text are removed in raw, JSON-escaped and URL-encoded form before any length limit is applied. A late unbind receipt from a previous account no longer removes the current account's binding for the same directory.
- Provider deletion lists the affected models and keys, focuses Cancel by default, and rejects a confirmation whose model list has changed.
- Provider, model and image settings dialogs keep drafts on failure, support Escape and Enter without double submission, and return focus to their entry. The setup wizard no longer loses an open draft when a background refresh arrives.
- Switching tabs in shared settings no longer rebuilds the prompt fields or loses drafts.
- Long todo and attachment lists scroll inside the composer instead of pushing the send button out of view. Copying two different selections in a row now copies both.
- Moving the cursor within a line no longer resends the active editor attachment, and rapid selection changes send only the final selection.
- The running indicator on the composer no longer repaints the whole border on every frame.
- Markdown links with nested brackets or escaped parentheses, and thinking blocks replaced mid-reply, render correctly. A compaction failure from a previous session is no longer reported to the session you switched to.
- After a redirect, the browser session snapshot is saved under the final page's origin. The new site can be restored later without writing the previous site's data into it.
- Rate-limit and server error responses from a provider are no longer returned with the provider's raw text. The status, error type and a redacted validation message for HTTP 400 are kept, and an idle stream timeout is recorded as a timeout rather than a cancellation.
- Missing translations for Traditional Chinese, Japanese, Korean, French and German are now complete in the extension manifest, shared settings, notices, tool permission prompts and the French and German model editor.
- Webview content security nonces are generated with a cryptographically secure random source.
- The session title dialog now has a label for its input and fits narrow windows. Question labels and the composer border are easier to see in dark and high-contrast themes.

### Changed

- `chat.cliEnv` is now a machine-level setting. Existing workspace-level values are not migrated and no longer take effect.
- The relay forwards only `Accept`, `Accept-Language`, `Content-Type`, `User-Agent`, `X-Request-ID` and `anthropic-beta` from the CLI. Other inbound headers are no longer sent to the provider; configure private gateway fields as provider custom headers.
- Seven commands that only opened settings (new provider, refresh providers, set or clear current model, import and export configuration, external chat input test) are hidden from the Command Palette. They remain available from the configuration and shared settings panels.
- Configuration export suggests a file in the current workspace, or your home folder, instead of the system root.

## [3.2.116] - 2026-12-04

### Added

- Main and parallel chats can receive up to five photos in one task from a mobile workspace. The extension verifies every photo before sending the task to the CLI, preserving selection order. Single-photo tasks remain compatible with older controllers.

## [3.2.115] - 2026-12-03

### Fixed

- Remote workspaces now follow the current VS Code conversation when switching history or opening an empty chat in an authorized area. Delayed receipts stay with the original task; switching never resubmits it.

## [3.2.114] - 2026-12-03

### Fixed

- Main chat now keeps its original session when the CLI changes directories. The next message continues the same conversation without creating a session pointer in the subdirectory. Remote workspace checks still use the CLI’s reported location.
- When a previous version saved a subdirectory as the main chat’s location, the extension can restore the original binding after verifying the workspace and native session history, without clearing messages or resending a task.

## [3.2.113] - 2026-12-03

### Changed

- Chat and setup now share a seven-language access picker. Each of its two choices, Restricted access and Full access, has a title and a description of the permissions it grants. Opening the picker does not change existing settings.

## [3.2.112] - 2026-12-03

### Added

- The last setup step lets you keep your current CLI permission mode or choose `acceptEdits` or `bypassPermissions` for this workspace before opening chat. The wizard explains how bypass mode affects local commands, file changes and tasks from a linked remote workspace; it does not enable remote access or grant administrator privileges. New installations still default to `acceptEdits`.

## [3.2.111] - 2026-12-02

### Added

- Main, left and editor chats now show the same header ad as the website, loaded from its public `/ad.json` feed. A missing link leaves the image non-clickable; an unavailable image or feed leaves no empty space and does not delay chat startup.

## [3.2.110] - 2026-12-02

### Fixed

- In a local independent chat, starting a shell service explicitly in the background no longer leaves the composer on Stop after the CLI returns its final result and the relay drains. The service keeps running. Other active tasks, remote commands and task workflows retain their completion checks.
- A terminal CLI task notification now releases its matching background task. Late message updates no longer switch the send button back to Stop after the host confirms it is idle.

## [3.2.109] - 2026-12-02

### Fixed

- Main chat keeps the displayed conversation when its saved CLI history is missing or unreadable. If the saved and active sessions disagree, sending stops with a prompt to select the intended conversation rather than continuing in the wrong one.
- Sending a second message no longer restarts an otherwise unchanged CLI just because the first turn assigned a session ID.
- The main chat composer now keeps text and attachments until the CLI confirms the write. A send rejected during a CLI update leaves the draft available for manual retry; a late receipt cannot clear newer edits.

## [3.2.105] - 2026-11-26

### Fixed

- Remote Workspace now retries status registration after a network switch leaves an old connection temporarily holding the workspace. It resumes snapshots only after the controller reports this connection as the owner. No window reload or task resubmission is required.

## [3.2.104] - 2026-11-24

### Changed

- A microphone icon next to Remote office previews upcoming voice-to-text input in the app and mini program. The icon is informational; it does not record audio or request microphone access in VS Code.

## [3.2.103] - 2026-11-24

### Documentation

- Added Marketplace and VSIX installation steps, workspace trust troubleshooting, and a first-chat walkthrough in all seven README languages. Each section links to its matching illustrated installation guide.

## [3.2.102] - 2026-11-24

### Changed

- The extension listing uses the new full-color icon. The Activity Bar and secondary chat sidebar use a matching monochrome icon that follows the VS Code theme.
- The README now includes setup and usage instructions in seven languages.

### Fixed

- Task Flow waits for the CLI's final result before sending a continuation. A long-running tool no longer causes an extra send that can leave the chat stuck on the stop button after completion.
- Legacy settings cleanup no longer copies workspace environment variables into global settings. A failed final save no longer leaves a stopped parallel chat holding its history lock.
- Remote Office reconnects after temporary startup or handshake failures. Transient image upload failures retry the existing image without rerunning generation.
- Chat file links now handle parentheses and encoded spaces consistently and preserve the owning remote workspace when opening a file.

## [3.2.101] - 2026-11-23

### Fixed

- Local Markdown links in chat now open in the VS Code editor like file tags, including workspace-relative paths and `file://` URLs with Chinese characters or spaces. HTTPS links retain their usual behavior.
- Local MP4 links and file tags now open in VS Code’s default media editor instead of the text editor.

## [3.2.100] - 2026-11-23

### Changed

- Added English and Chinese Marketplace keywords for AI chat, model switching, and remote workspaces.

## [3.2.99] - 2026-11-20

### Added

- Remote Office accepts an image with or without a text prompt in the bound main or parallel conversation. The extension reports image support per ready conversation, not per account.
- Compatible remote clients can request a restart of the selected idle CLI and receive per-request model usage when the provider reports it.

### Changed

- The extension downloads the JPEG over the computer's saved mainland or international route. It verifies the image digest before passing a local file reference to the CLI. A failed download does not start a text-only task.
- Image downloads can take up to 180 seconds, within the service's delivery deadline. A matching workspace service records `INPUT_IMAGE_TIMEOUT` separately from an unavailable target.

## [3.2.98] - 2026-11-19

### Fixed

- Remote Office now uses the selected conversation's live send/stop state for new messages. Once a connected, ready main or parallel composer stops generating, an earlier command with an unknown result no longer blocks a new submission or requires manual review first.
- A new submission gets its own command ID. Older results are kept separately, and a late acknowledgement cannot clear the new turn. A missing receipt does not cause an automatic resend or turn an unknown result into a success.

### Upgrade

- Use the matching workspace service and client for the updated send behavior. Existing directory bindings are retained. Reload VS Code after active tasks finish to load the new extension code.

## [3.2.97] - 2026-11-19

### Changed

- The empty-chat Remote Office guide uses the active connection route for the domain and the current extension language for the `/{language}/remote.html` path. For example, switching from Simplified Chinese to Japanese changes `/zh-cn/remote.html` to `/ja/remote.html` without changing the signed-in route.
- Guide links update when the language changes, when you switch routes, and when you sign out. Before sign-in, Simplified Chinese defaults to the mainland China route; the other supported languages default to the international route.

### Upgrade

- This release includes the Remote Office and image format fixes from the 3.2.96 builds below. Wait for active tasks to finish before reloading VS Code. Existing bindings and settings are retained.

### Validation

- TypeScript compilation and the full local regression suite passed: 1,017 tests passed, 22 opt-in checks skipped, and no failures.

## [3.2.96] - 2026-11-19

### Added

- **Remote Office** lets you sign in and link the current folder from the chat toolbar. Web, Android and mainland China WeChat mini program clients can view and send tasks to the linked main and parallel conversations independently. The linked computer performs the work; keep VS Code open and online.
- Compatible remote clients mirror the extension's current send/stop state and can stop an active response in the selected conversation. A stop is tied to that specific run so a delayed request cannot stop a newer response.

### Fixed

- Image generation and editing now discard `frame_count` and `frame_duration_ms` unless `output_format` is explicitly `gif`. An unspecified format stays omitted so the upstream provider can use its default (typically PNG). Explicit GIF requests still validate dimensions and frame settings before submission.
- Remote Office now identifies the main conversation by its owning VS Code workspace root rather than requiring the current CLI directory to equal the bound root. Moving into a real subdirectory no longer makes an existing main conversation appear unavailable on the website, Android app or WeChat mini-program. A separately opened nested workspace, another root or a symlink leading outside the bound folder does not inherit the grant. Parallel conversations retain their independent bindings.
- Selecting a live main conversation no longer starts its CLI again. Remote task delivery rechecks the originating workspace and target after asynchronous preparation, before sending the message.

### Changed

- The empty chat now introduces Remote Office instead of Task Flow. Its guide link follows the signed-in route and the current interface language. Before sign-in, Simplified Chinese uses the mainland China route and the other languages use the international route. Task Flow remains available from the chat toolbar.
- Both the login dialog and the bound-status dialog offer mobile access buttons. The mainland route offers Website, WeChat mini-program and Android app; the international route offers Website and Android app. Each opens its own QR code, and the website address can be copied without changing the binding.
- Provider settings list models by their actual model IDs. Disabled models remain visible for management but are excluded from the chat model picker.

### Upgrade

- Existing directory bindings can be reused without setting `chat.cliCwd`. Remote stop requires a compatible workspace service and client. Reload the VS Code window after active tasks finish to load the extension update.

### Validation

- TypeScript compilation and the local regression suite passed: 1,017 tests passed, 22 opt-in checks skipped, and no failures. The shared chat page was checked in Chrome for all seven guide translations, all 14 route/locale link combinations, live route changes, and dismissal. These local checks do not replace on-device acceptance.

## [3.2.95] - 2026-11-11

### Changed

- Sort the shared normal/task-flow/compaction model dropdowns by provider name, stable provider ID for same-name providers, and actual model ID. Use natural numeric ordering rather than display aliases, retain optional empty choices at the top, and sort only a presentation copy. Existing model identities, current selections, saved provider/model order and save/restart messages are unchanged across main, left and editor chat views.
- Increase the CLI output adapter's per-tool streamed JSON accumulation guard from 200,000 to 1,000,000 JavaScript string units. Larger valid arguments remain available for display parsing, including the approximately 558,000-character regression case and the exact limit boundary. Once exceeded, that block stops accepting subsequent display deltas and warns only once instead of flooding the output log.

### Compatibility and Upgrade

- The tool-input guard measures string length, not tokens or a fixed megabyte allocation. It limits the extension's CLI-output/tool-card parser, not upstream forwarding or CLI tool execution. It does not reconstruct missing JSON after a cancellation, prove that a tool succeeded, or automatically replay an interrupted request. Provider output limits and CLI validation remain unchanged.
- Install 3.2.95 and reload VS Code, or restart the F5 development host, to activate the new code and shared UI assets. Reloading may interrupt active CLI/image tasks. Existing settings, credentials, histories and model selections are retained. Full Anthropic beta forwarding and the previous cache-prefix/left-chat completion fixes remain included. This release supersedes the 3.2.94 model-sort test package.

### Validation

- 3.2.95 release checks passed: VS Code diagnostics, manifest/lockfile/README version consistency, TypeScript type checking/compilation and 328 JavaScript syntax checks. Full regression with test concurrency capped at two completed with 854 tests: 832 passed, 22 opt-in checks skipped and zero failures.
- The initial default-concurrency release run was not clean: independent-runtime and image-MCP tests timed out, the truncated-compaction fixture asserted `0 !== 1`, and the missing-relay wakeup fixture missed its tool list. The subsequent capped-concurrency full run passed without code changes; this does not establish that the default-concurrency timing failures are resolved.
- Pre-release model-picker regressions passed 8/8; production dialog/rendering functions were verified with native selects in installed Chrome across all seven supported locales. Checks cover provider grouping, model-ID ordering, stable ties, unchanged source snapshots, preserved selections and optional fallback rows. Local large-tool-input regressions also passed; no paid provider requests were used.

## [3.2.94] - 2026-11-10

### Fixed

- Restore the complete nonempty CLI `anthropic-beta` header on Anthropic upstream requests instead of discarding it or allowing only the thinking-display flag. All supplied names, dates and case are preserved without a whitelist, including future flags. No beta is synthesized when the CLI omits the header or supplies only whitespace.
- Preserve the CLI string when no nonempty custom beta is configured; join array values as an HTTP list. Merge explicitly configured provider betas with all incoming CLI tokens, trimming list whitespace and removing exact duplicates without dropping unknown flags. Requests do not inherit a previous request's beta values.

### Compatibility and Upgrade

- Only the Anthropic outbound header path changes. Common filtering still excludes CLI credentials and diagnostic headers, and OpenAI Chat/Responses paths continue to omit Anthropic betas. Thinking display parameters, native thinking/signatures, cache controls and context management retain existing behavior; the 3.2.93 cache-prefix and left-chat relay-lifetime fixes remain included.
- A forwarded beta is not proof of service support. If a gateway still rejects `thinking.adaptive.display` or another beta feature, its actual status/body are returned without automatic display downgrade, history deletion or relay retry. No new login endpoint or provider probe is introduced.
- Install 3.2.94 and reload VS Code, or restart the F5 development host. Active CLI/image work may be interrupted by reload; a chat-CLI restart alone cannot load changed extension code. Existing settings, credentials and history are retained. This version supersedes both 3.2.93 beta test packages and uses full-beta forwarding rather than the earlier single-flag whitelist.

### Validation

- 3.2.94 release checks passed: VS Code diagnostics, manifest/lockfile/README version consistency, TypeScript type checking/compilation and 327 JavaScript syntax checks. Full regression completed with 848 tests: 826 passed, 22 opt-in checks skipped and zero failures.
- Pre-release beta/cache/header checks passed 14/14. JSON/SSE loopback fixtures cover arbitrary/future beta values, absent and array headers, custom-header merging, request isolation, unchanged thinking/history and forwarding of upstream errors without retries. No paid provider requests were made; actual provider beta compatibility remains a manual acceptance item.

## [3.2.93] - 2026-11-10

### Fixed

- Preserve native signed `thinking` and opaque `redacted_thinking` blocks throughout Anthropic history instead of retaining them only in the latest tool-use message. Consecutive tool requests no longer delete previously forwarded blocks and invalidate the cached content prefix. Empty visible thinking with a signature remains intact. Existing unsigned/short/UUID-style synthetic-thinking filtering stays in place; signature-shape checks do not claim cryptographic or cross-provider validity.
- Keep each left/independent chat relay available for its live CLI after a successful turn becomes idle. Late internal requests no longer receive the local empty-body 403 that could appear as `Failed to authenticate` after the final reply. Startup failure, explicit cancellation, restart, closure and matching CLI exit (including idle exit) still revoke access, without letting an old process's exit callback affect a replacement.
- Return structured local permission errors (`EDITOR_RELAY_REJECTED`, `EDITOR_RELAY_INACTIVE`, `EDITOR_RELAY_REVOKED`) with `x-should-retry: false`. Preserve capability-token, HTTP method/path and post-body generation checks. Logs contain safe rejection codes rather than private relay URLs, tokens or request bodies; real upstream permission errors are forwarded unchanged.

### Compatibility and Upgrade

- No new login endpoint, fabricated usage, cache-TTL change or silent request retry. Anthropic thinking content/signatures, redacted payloads, tool IDs, cache breakpoints and context-management parameters are not rewritten by the corrected thinking filter. OpenAI Chat/Responses conversion behavior is unchanged; genuine upstream signature errors still propagate.
- Install 3.2.93 and reload VS Code, or restart the F5 development host, to activate the extension changes. Reloading can interrupt active CLI/image tasks; restarting only a chat CLI is insufficient. Existing settings and native history are retained. Corrected history may require an initial cache rebuild, and service-side TTL, routing and model compatibility still determine actual hit rates.

### Validation

- 3.2.93 release checks passed: VS Code diagnostics, manifest/lockfile/README version consistency, TypeScript type checking/compilation and 326 JavaScript syntax checks. Full regression completed with 843 tests: 821 passed, 22 opt-in checks skipped and zero failures. The pre-release cache/protocol suite passed 28/28; related left-chat, usage and thinking-display checks passed 37 with one opt-in CLI test skipped.
- New cache regressions failed on the old implementation and passed after the fix. JSON/SSE loopback fixtures verify history-prefix stability, frozen input preservation, unchanged usage and propagation of actual upstream signature errors without retries. Offline replay retained all 53 signed-thinking blocks available in the affected local log; comparisons exclude unavailable request blobs and do not prove real-provider cache hit rates. No paid provider calls were made. Actual installed-window completion behavior and provider cache performance remain manual acceptance items.

## [3.2.92] - 2026-11-10

### Fixed

- Left/parallel chat now appends the user message and pending assistant bubble before waiting for CLI startup. Slow CLI initialization no longer delays the visible user message.
- If left CLI startup fails, the already displayed user message is retained and the failure is reported instead of silently losing the message.

### Validation

- Left runtime regression and parallel-chat tests passed. TypeScript compilation passed. Full regression is not rerun for this version bump; the known `requestUsageBinding` issue remains documented.

## [3.2.91] - 2026-11-08


### Added

- Add independent PNG/JPG/GIF/SVG capability switches to the shared image dialog, defaulting new settings to PNG only and retaining existing GIF opt-in. Current enabled formats drive tool enums/descriptions, both MCP bridge environments and resumed-history schema repair. Static requests explicitly select PNG by default and reject GIF frame parameters; GIF is reserved for explicit animation requests rather than two-frame substitutes for static images.
- Support bounded SVG Base64/Data URL/download output with conservative static UTF-8/XML validation, `.svg` storage, history restoration and default-text-editor opening. Reject active/external SVG content; preserve safe wrong-format provider files with a format-mismatch warning without replaying the request.
- Add a localized **Switch to parallel session** button at the start of the full settings toolbar. It reuses the existing left independent-chat action, keeping current conversation ownership/history and avoiding duplicate editor tabs or CLI restarts. Provider-only embedded onboarding keeps its existing navigation boundary.

### Changed

- Combine visible thinking blocks within each assistant reply into one disclosure, retaining original block order, request-specific usage anchors, tool positions and manual open/close preferences. Stream updates replace only the changed text block; separate replies and Webviews do not share groups. Existing historical thinking remains supported and selected text stays protected during streaming/completion.
- Remove the three-dot pending row above the composer, including its markup, styles and running-state updates, so generating no longer reserves an extra row. Keep context files, the send/stop action and the restored running border animation unchanged.
- Restore the composer's original running-state comet border and subtle glow; actual idle/stop removes the animation and reduced-motion users retain a static border. The calmer message and tool styling remains unchanged.
- Keep the assistant route/model label one size smaller (11px to 10px by default) and group it with usage on the left, without wide left/right separation. Legacy source-only labels also align left, and narrow views or long model names wrap without hiding content. Inset tool-card usage headers by 10px on the left without adding bottom spacing.
- Restyle the shared Chat model picker with an icon/title description, separate normal/task-flow/compaction/cache cards, calmer native selects and restart guidance. The body scrolls independently so header close and footer actions remain visible in narrow or short views. Associate each select with a localized accessible label and description, and complete French/German compaction labels. Native selections, model-save messages, CLI restart behavior and immediate cache-TTL changes are unchanged.
- Refine the model picker with side-by-side optional model cards on wide views and a single column on narrow views. Display the real selected provider/model identifier as wrapping plain text, with full native hover labels. Add seven-language timing labels and an explicit reminder that cache changes apply immediately and survive cancelling the dialog; unsaved model selections remain unapplied. Improve visible keyboard focus and native dropdown dark/light palettes without changing request or restart behavior.

- Increase image task defaults to 100 concurrent upstream submissions and a 1200-second (20-minute) per-task deadline. Existing accepted tasks keep their frozen settings; the local MCP acknowledgement transport remains short because it only confirms queue admission.

### Upgrade

- Install 3.2.91 and reload VS Code, or restart the F5 development host, when ready. Reloading can interrupt active CLI/image tasks; restarting a chat CLI alone does not load changed extension code. Existing models, credentials, history and saved GIF opt-in are retained. New/missing format switches default to PNG on and JPG/SVG off; keep at least one supported output enabled. Provider limits still apply to the 100-task local concurrency setting, and interrupted/billable work is never automatically replayed.
- SVG output uses conservative static validation and source-text opening, not a general SVG/webpage renderer. Format switches are capability declarations, not proof that a provider supports those formats; real local/remote appearance and provider compatibility require manual acceptance.

### Validation

- 3.2.91 release build: VS Code diagnostics, manifest/lockfile/README version consistency, TypeScript type checking/compilation and 326 JavaScript syntax checks passed. Full regression completed with 836 tests: 814 passed, 22 opt-in checks skipped and zero failures. Both real CLI 2.1.312 history/deferred-tool acceptance cases passed separately against local fixtures, without calling a paid provider. This build is packaged only; installation, window reload and repository publication are not part of this release task.
- Four-format acceptance passed: VS Code diagnostics, TypeScript type checking/compilation and 326 JavaScript syntax checks; full regression completed with 836 tests, 814 passed, 22 opt-in checks skipped and zero failures. All 15 nonempty switch combinations preserve exact enums through Chat/Responses conversion, default PNG never gains frame fields, disabled formats fail before billing, and safe format mismatches retain real files without retries. Local SVG tests cover unsafe XML/active content, persistence/restoration and source-editor opening. Both MCP entry points and real CLI 2.1.312 resumed/deferred tool refresh passed against loopback fixtures. Browser checks covered 168 viewport/language/source/palette combinations and verified four switches plus one correct save message for each connection mode. No real provider requests were made during these checks.
- Settings parallel-session switch checks passed: seven-language labels, native button activation and keyboard focus, the existing host command, runtime reuse and embedded-onboarding rejection. Browser checks covered 70 combinations of five widths, two palettes and seven languages with no switch-button overflow or duplicate/wrong click messages. Full regression: 827 tests, 805 passed, 22 opt-in checks skipped, zero failures; VS Code diagnostics, type checking, compilation and settings-script syntax passed.
- Grouped-thinking browser checks passed across 112 width/palette/language combinations. Actual production-script checks covered cross-request member IDs, late usage isolation, tool/node reuse, manual disclosure choices, locale redraw, selected-text deferral, real running/idle animation and the reduced-motion fallback. No paid provider requests were made.
- Model-picker browser checks used production assets with a loopback-only synthetic host: 672 combinations of six widths (280–1000px), two heights, four palettes, seven languages and normal/long model names had no dialog/body horizontal overflow or clipped header/footer actions. Wide optional-model cards use two columns and narrow cards use one. Selection-detail, optional fallback, immediate cache update, cancel/draft reset and exact model-save message checks passed; Tab focus has a visible 2px outline. Actual installed VS Code Webview appearance still requires manual acceptance.
- Intermediate 3.2.90 local-build checks before this version bump: 828 tests, 806 passed, 22 opt-in checks skipped, zero failures. Left-grouped model/usage and the 10px tool-card left inset also passed 84 browser width/language/long-name combinations; existing bottom spacing is unchanged.
- Earlier three-dot removal regression passed: 824 tests, 802 passed, 22 opt-in checks skipped, zero failures. Browser running/idle checks at 280px, 380px and 900px confirmed the three-dot row and its space are absent while border animation and send/stop behavior remain.
- Twelve focused chat/model-picker regressions passed, including all three host resource mappings. The first check caught an unnecessary hidden-detail CSS rule conflicting with the existing control-visibility safeguard; removing that redundant rule restored the native `hidden` behavior and passed the same test. HTML ID uniqueness and all accessible label/description references were checked.

## [3.2.90] - 2026-11-06

### Changed

- Chat messages, tool cards and the composer now grow with the panel width instead of staying in a centered 780px column. Model/source and all five usage fields share one row when space permits and wrap naturally in narrow panels without hiding fields or truncating token counts.

- Apply the approved chat-preview styling to main, left and editor conversations through one shared theme-aware polish layer: calmer message spacing, subtle user bubbles, monochrome tool icons, quieter cards, per-code-block language/copy toolbars and compact composer controls. Existing actions, permission states, five usage fields and model settings remain available; no sample status, model, duration or counts are shipped as live data.
- Visible thinking now has localized native disclosure controls. Streamed blocks expand automatically and settle on block/turn completion; manual open/close choices persist through deltas and same-view redraws. Selected content is not replaced while copying. Structured presentation metadata contains only returned visible thinking and completion, never signatures or hidden reasoning. Completed SDK/native-history thinking and legacy quote-formatted blocks are supported without changing model context.
- Exclude standalone `design/` HTML samples from future VSIX packages; the production assets are shared under `media/chat/` and use the existing nonce CSP and resource roots.

### Fixed

- Request usage no longer accepts missing session identities, resolving the longstanding `requestUsageBinding` failure. All three ordinary protocol paths use a unique downstream message ID per request in JSON and SSE, while preserving tool IDs, content, signatures and actual token values. Duplicate upstream response IDs cannot reassign prior messages; ambiguous tool-only matches remain unbound.
- Independent chat startup explicitly associates the provisional conversation identity with its first native CLI session. Relay ownership and registry generation are captured before asynchronous reads; late registrations/reports cannot enter a replacement history. This removes the initialization race behind intermittent `leftUsage` failures rather than masking it with retries.
- Usage is cached before asynchronous UI delivery, existing segment ownership is immutable, and first/late text—including text flushed by an early CLI result—retains its response identity. Main and left context meters keep the newest request even when completions arrive out of order or requests share a millisecond. Existing local summaries survive UI reload and exact-ID merges when rereading the same native history; missing legacy summaries are not fabricated.
- OpenAI Chat and Responses SSE converters now ignore exactly one optional BOM at the absolute start of each response, including when its UTF-8 bytes are split across network chunks or the decoder initially returns empty strings. First text/tool events, response identities, usage and Responses event-name fallback are preserved; BOM characters inside text and tool arguments remain unchanged. Unterminated tail parsing no longer trims field prefixes into valid SSE fields. The request-outcome collector applies the same prefix handling so first-event errors and protocol terminal markers are not silently lost. JSON responses, provider request parameters and retry policy are unchanged.
- Independent left/editor chats no longer send `pending: true` patches for empty CLI notifications after a completed turn. Late titles, heartbeats and ignored status records remain silent; nonempty late patches retain the assistant's actual pending state instead of turning the send arrow back into a stop square.
- Background task updates now preserve omitted state: description-only, null-end-time and unknown-status patches cannot create or resurrect active tasks. Explicit running/pending/queued states add activity; completed/failed/cancelled/canceled/killed states or finite end times remove it. Foreign-session background events do not modify the owning chat's task set.
- Completion still requires the CLI's final result, no active owned background tasks and a drained relay; a message stream ending or one task completing cannot prematurely release another active turn.

### Upgrade

- Reload the installed extension or restart the F5 development host when ready to activate the new assets and relay code; active CLI tasks can be interrupted. Restarting a chat CLI alone does not load new extension code. Existing models, credentials, settings and native history are retained. Manual local/remote Webview appearance acceptance remains necessary.

### Validation

- Same-version responsive rebuild: VS Code diagnostics, TypeScript type checking/compilation and the layout regression passed. Browser checks covered six widths (300–1800px) and seven locales: 42 cases had no page/header overflow or offscreen send button, all five fields remained present, and 1800px model/usage headers stayed on one line. Full regression with concurrency capped at two: 814 tests, 792 passed, 22 skipped, zero failures. Version 3.2.90 is retained for this unpublished local trial; replacing the package does not activate updated resources until window reload.

- Chat presentation checks: VS Code diagnostics, TypeScript type checking/compilation and 322 JavaScript syntax checks passed. Latest full regression with concurrency capped at two: 813 tests, 791 passed, 22 opt-in checks skipped, zero failures. Focused thinking/clipboard/history/usage and real CLI acceptance passed 63/63. No paid provider requests were made.
- Browser acceptance used actual production HTML/CSS/scripts and synthetic host messages: 112 combinations of four palettes (dark/light/high-contrast dark/high-contrast light), four viewport widths and seven locales had no page overflow or offscreen send button. Thinking-node reuse, default/manual disclosure behavior, language redraw, code copy, selection-protected streaming and reduced motion were exercised. All three host layouts were checked separately. Real VS Code Webview/remote presentation still needs manual acceptance after loading the new build.
- The VSIX file list contains the new local CSS/JS in all production paths and excludes `design/`. Packaging and local installation do not themselves validate remote Webview presentation; activation waits for the user's window reload.

- Five new regressions exercise the real CLI parser and composer button-state functions, including late empty/nonempty events, background metadata after completion, terminal statuses/end times, cross-session isolation and result/task/relay ordering. All five pass; related acceptance passed 53 tests with 1 opt-in CLI test skipped.
- BOM acceptance adds 16 converter/outcome cases and 4 production-proxy byte-fragmentation cases covering LF/CRLF, empty decoder chunks, separate BOM chunks, first text/tool/usage/identity, event-name fallback, terminal/error evidence and preservation of internal BOM characters. Protocol-related acceptance passed 147/147 using local fixtures and mocked transports, without paid API requests.
- Latest usage-isolation checks: VS Code diagnostics, TypeScript type checking/compilation and 320 JavaScript syntax checks passed. Three consecutive default full-suite runs each completed with 807 tests: 785 passed, 22 opt-in tests skipped, **0 failures**. The historical `requestUsageBinding` assertion now passes; both initialization orderings behind `leftUsage` are covered deterministically rather than retried until green.
- Usage/protocol/history acceptance passed 62/62 with real CLI 2.1.312 against loopback fixtures, including all three protocols' tool-result round trips and existing dedicated-compaction/no-retry behavior. A fixed 20-run stability check of the registry and left-usage suites passed 20/20 (9 tests per run); any failure would have stopped the check. No paid provider requests, installation, package replacement or debug-host restart were performed.

## [3.2.89] - 2026-11-05

### Added

- Opt-in global **Model supports GIF** capability for existing-provider and independent image connections, with seven-language guidance. GIF-enabled generation/edit tools publish `output_format` (only `gif`), `frame_count` (2–64, default 9) and `frame_duration_ms` (20–2000, default 200); models still choose `size` per request, with both GIF dimensions required to be multiples of 16. Static requests remain unchanged, and disabled capability or invalid animation parameters are rejected before provider submission.
- GIF87a/GIF89a output support across Base64/Data URL decoding, downloads, unchanged `.gif` storage, task restoration, completion metadata and automatic/manual editor opening. Requested animation parameters are frozen with accepted work; signature checks do not claim full decoding or verification of actual frame count/timing.

### Changed

- Successful global image-configuration saves automatically refresh already-running main, left and retained-editor CLIs at safe idle points, preserving native sessions and visible history. Busy turns, tools, permissions, compaction, recovery and CLI updates defer refresh; repeated notifications/revisions coalesce. Local checks, failed saves, initialization and stopped chats do not start/restart a CLI. Accepted image work remains host-owned and is neither cancelled nor replayed.
- Image MCP startup receives only non-sensitive GIF capability and configuration revision; static schemas remain the default and provider credentials stay in the extension host. The toggle declares provider capability rather than probing a paid API.

### Fixed

- Resumed CLI conversations can replay saved image-tool descriptions and schemas even after reconnecting to an updated MCP process. Main and independent relays now synchronize only already-advertised built-in image generation/edit schemas from the current host capability before Anthropic/Chat/Responses dispatch. This exposes GIF fields in old conversations and removes them when disabled, without rewriting native history, adding tools, changing external MCPs or disabling prompt snapshots.

### Upgrade

- Reload the installed extension or stop and restart the F5 development host to load the new relay. Restarting only a chat CLI cannot load changed extension code, and reloading can interrupt active CLI tasks. Enable **Model supports GIF** and save only when the selected provider/model supports these fields; the switch defaults to off for existing configurations.

### Validation

- VS Code diagnostics, TypeScript compilation/type checking and 313 JavaScript syntax checks passed. Image and independent-chat acceptance: 92 tests, 91 passed and 1 opt-in real-CLI authentication check skipped. Tests cover both MCP subprocess entry points, frame defaults/bounds, local GIF API payloads/downloads, task persistence/restoration, editor opening, seven-language labels, saved revision coalescing and busy/idle session-preserving CLI refresh.
- Real CLI 2.1.312 acceptance reproduces old schemas after resume in both ordinary and ToolSearch deferred modes, then verifies corrected model-visible fields and successful execution of one GIF tool call against a local mock bridge. The test-1 captured request was also converted locally with the repaired schema; no real history was modified and no image/model provider was called.
- Latest default full regression: 756 tests, 736 passed, 19 skipped, and the unchanged `requestUsageBinding` assertion failed (`true !== false`). Release acceptance initially also hit the previously observed intermittent `leftUsage` response-binding assertion; its isolated rerun and the subsequent complete acceptance rerun passed. This does not resolve the underlying usage-association limitation. Real provider GIF compatibility and actual VS Code animation display remain manual acceptance items.

## [3.2.88] - 2026-11-03

### Fixed

- Independent left-side and editor chats no longer insert a placeholder summary after native CLI compaction. Completion now matches the main/right chat: it releases the composer and token-meter busy state without triggering the legacy "new session / 0 tokens / 0% saved" card. Native status events do not supply a real summary or post-compaction measurements; the existing CLI session and visible history are preserved.
- Compaction completes only on an explicit `compact_result: "success"` without an error. Failed, cancelled, unknown and error-bearing results display failure instead of success; a status reset without a result does not manufacture a completion notification.

### Compatibility and Scope

- This fixes presentation and native-result interpretation only. Compaction model routing, thresholds, request usage, dedicated-model failure handling and retry policy are unchanged. No summary generation, session replacement or transcript rewriting is added.
- Reload the installed extension or restart the development host when ready; active CLI tasks may be interrupted. The fix applies to future completion events and does not actively remove an already-rendered legacy card. Existing `requestUsageBinding` and reused-response-ID association issues remain outside this change.

### Validation

- The regression reproduces the old placeholder summary, then exercises the actual shared Webview compaction handler with runtime events. It covers busy-state cleanup, no fabricated card, explicit success/failure handling, and preservation of session identity and visible history.
- VS Code diagnostics, TypeScript type checking/compilation, 307 JavaScript syntax checks and release-version consistency passed. Independent-chat, token-budget and CLI-event acceptance: 64 tests, 63 passed, 1 opt-in real-CLI authentication test skipped, no failures.
- Full regression: 743 tests, 725 passed, 17 skipped, and the existing `requestUsageBinding` assertion failed (`true !== false`). No paid provider requests were made; real-window compaction presentation still requires manual acceptance.

## [3.2.87] - 2026-11-02

### Added

- Newly completed image-generation and editing tasks automatically open saved images in the VS Code editor with `preview: false` and `preserveFocus: true`. Multiple saved outputs retain separate tabs; successful images from partially failed tasks are also opened. Opening is independent of chat readiness and does not require a model continuation or task polling.
- A completion event is emitted only after the task's terminal checkpoint is persisted. Editor actions validate task ownership, saved image metadata and file signatures, deduplicate per workspace/scope/task/image, and recheck trust and the existing `editor.autoOpenReadWriteFiles` master setting before opening. The code-preview switch does not suppress generated-image display.

### Fixed

- Manual and automatic image opening share remote-resource resolution. Remote workspace authority and URI-relative paths, including spaces and non-ASCII names, are retained instead of being treated as local file addresses.

### Compatibility and Scope

- Queries, history restoration, extension reinitialization and repeated completion events do not reopen old images. Failed tasks without saved output open nothing. Editor failures only produce safe warnings; they do not change successful task results or retry paid requests.
- Manual opening remains available when auto-open is disabled. No inline chat image conversion, dynamic Webview resource access, public file server, model configuration change or extension installation is introduced by this feature.
- Reload VS Code or restart the development host when ready. Real VS Code window focus and remote-host image presentation still require manual acceptance. Existing `requestUsageBinding` and reused-response-ID association issues remain outside this change.

### Validation

- VS Code diagnostics, TypeScript type checking/compilation, 307 JavaScript syntax checks and release-version consistency passed. Image-module acceptance passed 57/57, covering generated/edited output, multiple and partially failed outputs, deduplication, settings, remote URI construction, file validation, disabled trust and editor failures.
- Full regression: 742 tests, 724 passed, 17 skipped, and the existing `requestUsageBinding` assertion failed (`true !== false`). Validation uses temporary files and mocked image/editor APIs; no paid provider requests were made.

## [3.2.86] - 2026-11-02

### Added

- Passive extension-enablement guidance below all three setup steps in English, Simplified Chinese, Traditional Chinese, Japanese, Korean, French and German. It names **Claude Code Config Helper** and explains workspace enablement versus the gear menu's global enablement. It neither changes VS Code enablement nor adds a required onboarding action.

### Fixed

- Long localized setup step names can wrap in narrow sidebars instead of forcing horizontal overflow.
- Image task storage no longer acquires or checks a workspace-wide `runtime.lock`. Each writer owns only its newly created UUID tasks, serializes updates per task and allows independent writers in the same workspace. It cannot overwrite another writer's tasks, and startup no longer marks all unfinished records interrupted.
- Windows checkpoint replacement retries transient `EPERM`, `EACCES` and `EBUSY` rename failures up to five times with bounded backoff. The old JSON is never deleted or truncated as a fallback, and no image API request is retried.
- Persistent task checkpoint failures no longer stop the entire image queue or turn later submissions into misleading `IMAGE_INTERRUPTED` errors. The owning host overlays unsaved terminal failures in task queries/cards/completion messages and logs task ID, checkpoint stage and safe filesystem codes such as `IMAGE_STORAGE_RENAME_EPERM`.

### Changed

- Returned image downloads no longer filter destination IP ranges, pin DNS results or compare socket peer addresses. Local/private/IPv6/Fake-IP destinations use normal host resolution. HTTP/HTTPS-only URLs, rejection of embedded credentials, no provider headers/cookies, no redirects, timeouts, byte limits and raster validation remain. This does not modify the separate HTTP tool or add HTTP/SOCKS proxy support.

### Compatibility and Scope

- Removing image-download IP filtering allows configured providers to direct requests to host-reachable internal services; only trusted providers and networks should be used.
- Legacy `runtime.lock` files are ignored and retained. The global `config.lock` is still required for the shared configuration file. Host-local concurrency limits are unchanged and are not a cross-host quota.
- Normal shutdown updates only its own tasks. Following an abnormal exit, old queued/running records may remain for manual diagnosis; the extension does not automatically take over or replay work. Failure snapshots that could not be written to disk last only for that host lifetime.
- Windows filesystem and proxy behavior still need real-machine acceptance. Existing `requestUsageBinding` and reused-response-ID association issues remain outside this release.

### Validation

- VS Code diagnostics, TypeScript type checking/compilation, 306 JavaScript syntax checks and package/lockfile/README version consistency passed.
- Image and setup acceptance passed 82/82, including simulated Windows sharing errors, independent task writers, failure isolation, local image downloads, mocked private/Fake-IP routing and passive seven-language setup guidance. Browser verification covered 42 combinations of seven languages, three steps and two viewport widths with no horizontal overflow.
- Full regression: 736 tests, 718 passed, 17 skipped, and the existing `requestUsageBinding` assertion failed (`true !== false`). No paid provider requests were made; Windows and Linux behavior was not validated on physical remote machines.

## [3.2.85] - 2026-11-02

### Fixed

- JSON image-edit requests now send `images` as an array of `{ image_url: DataURL }` objects for both single and multiple source images. The legacy top-level `image` parameter is omitted, addressing the provider's `Unknown parameter: 'image'` response. Source order, MIME-prefixed Base64 data, model, prompt and per-request dimensions are preserved.
- Editing explicitly sends `n: 1` to match the user-supplied provider request example. Text-only generation remains unchanged, and no editable batch-count setting or extra paid request is introduced.

### Compatibility and Scope

- MCP input remains `openapi_edit_image.image` with local paths; the host performs the HTTP field conversion. This release does not add public image uploads, alter the separate external image MCP package, switch to multipart or automatically retry old failures.
- HTTP status and capped/redacted response diagnostics remain available. The supplied provider example uses an HTTPS image URL; provider acceptance of Data URLs and the requested image dimensions still requires manual verification. No paid provider call is part of release validation.
- Reload the installed extension or restart the development host to load the updated image client. Existing `requestUsageBinding` and reused-response-ID association issues remain outside this fix.

### Validation

- VS Code diagnostics, TypeScript type checking/compilation and image-client/UI JavaScript syntax checks passed. Image-module acceptance passed 43/43 against temporary local files and mock HTTP servers, including single/multiple `images[].image_url` entries, `n: 1`, no top-level HTTP `image`, unchanged text-only generation and no automatic replay.
- Full regression: 726 tests, 708 passed, 17 skipped, and the existing `requestUsageBinding` assertion failed (`true !== false`). This failure is not part of the image payload fix.

## [3.2.84] - 2026-11-02

### Added

- Built-in `llsccaiHttp` / `http_fetch`, using native fetch in the extension host with a complete URL and optional method, headers and string body supplied by the model. No login helper, stored API configuration, cookie jar, provider credentials or business environment variables are required.
- HTTP response status/headers/body are returned for both success and 4xx/5xx. Responses include explicit text/Base64 encoding and truncation metadata; requests have a 60-second deadline, 1 MiB body limit and 2 MiB returned-response limit. HTTP 301/302 redirects follow up to five validated hops within that deadline; cross-origin headers are stripped and request bodies/destructive methods are not forwarded across origins. Other redirects, HTTPS downgrades and blocked targets remain inspectable 3xx responses with a stop reason; errors and mutations are not automatically retried.
- Capability-protected main-chat transport and independent-chat private bridge wiring, trusted-workspace checks, bounded envelopes and owned cancellation. Only when the HTTP replacement is injected, startup merges `WebFetch` into the CLI deny list while preserving other rules and leaving `WebSearch` unchanged. User-supplied MCP startup overrides keep their existing behavior.
- Image task details and completion bubbles now include HTTP status and a redacted response prefix of at most 500 Unicode characters. HTTP failures and malformed HTTP-success bodies retain useful diagnostics through task/native-history restoration; error capture is capped at 64 KiB, and full response bodies, request credentials and source image bytes are not retained. Existing failed tasks without saved diagnostics cannot recover prior responses.

### Changed

- HTTP HTML/XHTML responses now return readable text rather than markup. A non-executing HTML parser removes tags, comments, scripts, styles, templates and explicitly hidden subtrees, decodes entities and retains paragraph/list/table boundaries and code text. Results expose `bodyFormat: "html-text"` plus an optional title; status, original headers, byte count and truncation flags remain intact. JSON/plain text/binary behavior is unchanged, and dynamic pages are not rendered. HTML parser runtime dependencies are included in the VSIX file allowlist.
- `openapi_edit_image.image` now accepts only an existing local file path or 1–16 local paths. URL, Base64 and Data URI inputs are removed. Absolute paths outside the workspace, relative/parent paths, symlinks, `~/` and local `file://` URIs are supported without an additional path-authorization dialog; the operating system's read permissions still apply.
- The extension host checks existence/readability and regular-file status, reads bounded source snapshots and wraps the bytes in complete `data:<MIME>;base64,...` URLs for the existing JSON editing API instead of sending bare Base64. PNG/JPEG/WebP MIME types come from signatures; other formats use filename MIME hints without an additional format restriction. Provider compatibility determines acceptance. Missing paths fail before provider submission. Per-file limits and a 100 MiB aggregate source cap remain; the 4 MiB MCP envelope contains paths, not image bytes.
- Tool guidance now asks the model to submit paths directly, explains remote-host path resolution, and discourages manual Base64 conversion, polling and duplicate paid submissions. Encoded originals are not returned to the model or persisted in task metadata; provider output Base64 decoding remains supported.

### Validation and Scope

- HTTP tool, HTML extraction, redirect handling and left-MCP acceptance passed 30/30, including real CLI 2.1.312 discovery and complete JSON/filtered-HTML/302-following requests through the actual MCP subprocess/host relay to loopback servers. No external API calls or extension installation were used. HTML parser runtime dependency coverage was verified with the VSIX file list.
- Image path-input, Data URL encoding and response-diagnostic acceptance passed 43/43 using temporary files and a local mock provider, including outside-workspace paths, symlinks, missing sources, source-free task records, capped/redacted failure excerpts, restored diagnostics and duplicate-request protection. Combined with HTTP acceptance, 73/73 targeted tests passed; no paid image API was called.
- Release checks: VS Code diagnostics, TypeScript compilation/type checking, 304 JavaScript syntax checks and package/lockfile/document version consistency passed.
- Latest full regression: 726 tests, 708 passed, 17 skipped, and the unchanged `requestUsageBinding` assertion (`true !== false`). Restart the relevant CLI after loading this release to refresh MCP schemas. Separately configured external image MCP packages are unchanged.
- Known literal link-local/cloud-metadata destinations and URL credentials are rejected; local development APIs remain allowed. This tool is not a DNS-based SSRF firewall, a proxy-policy override or a guarantee of remote cancellation. Explicit request/response secrets can appear in CLI history.

## [3.2.83] - 2026-11-01

### Fixed

- Responses-backed CLI `WebSearch` subrequests now map Anthropic's typed server search schema to native Responses `web_search`, not an unimplemented function. The adapter requests structured sources, maps an explicit search tool choice, preserves allowed domains and approximate location, and leaves normal function tools unchanged.
- Streamed and JSON search output now return paired CLI-compatible `server_tool_use` / `web_search_tool_result` blocks with real upstream URLs and available citation titles. Repeated terminal snapshots are deduplicated; multiple searches retain their own sources. Missing native results and interrupted search streams report errors rather than a successful-looking empty template. Search subrequests do not inject or continue task flows.
- Compatible Chat Completions gateways now receive the native `web_search` tool declaration and `tool_choice: "required"` instead of being rejected unconditionally. Supported allowlists and approximate location are preserved; unsupported domain exclusions still fail explicitly. Chat and Responses both omit `max_tool_calls` to prevent HTTP 400 rejections from compatible gateways; no equivalent provider-side cap for Anthropic `max_uses` is claimed. Search subrequests stay isolated from task-flow injection and continuation.
- Chat search replies prefer structured URL citations/source metadata. Text-only provider replies retain their original Markdown links and an explicit warning that search execution is not independently verified; they do not fabricate server-call evidence, source records or encrypted snippets. Empty/unfinished replies, inline failures and client-side function substitutions report errors.

### Validation

- Native-search unit/integration acceptance passed 32/32, including real CLI 2.1.312 round trips through loopback Responses, Chat structured-source and Chat text-only fixtures. Both protocol fixtures reject `max_tool_calls` with HTTP 400 and verify successful search without that parameter. Structured cases assert `searchCount=1`; text-only cases retain `searchCount=0` and the provenance warning while preserving answer links. This implementation check made no paid provider calls.
- Latest full regression: 687 tests, 672 passed, 14 skipped, and the existing `requestUsageBinding` failure (`true !== false`). An earlier run also hit the previously observed intermittent `leftUsage` association assertion; its isolated rerun and subsequent full reruns passed. VS Code diagnostics, TypeScript compilation/type checking, 288 JavaScript syntax checks and package/lockfile/document version consistency passed. Release validation uses local fixtures and does not establish support on every provider.
- Linux working-directory resolution, symlink authorization and CLI permission policies are unchanged. This release does not bypass the CLI's "Path is outside allowed working directories" checks.

## [3.2.82] - 2026-11-01

### Fixed

- Excluded repository-only promotional copy under `docs/宣传文案/` from the VSIX. This avoids duplicate archive keys when upload services decode distinct Chinese filenames as identical question-mark paths; the source documents remain in the repository.
- Dedicated compaction failures now return HTTP 400 with an Anthropic `invalid_request_error`, code `dedicated_compaction_failed` and `x-should-retry: false`. HTTP failures, network disconnects, first-byte/stream-idle timeouts, inline errors, empty summaries and streams without a complete summary terminate without switching to the normal model or automatically resending `/compact`.
- Buffered dedicated compaction responses prevent a successful SSE prefix from reaching the CLI before a later error or truncation. Valid JSON and streamed summaries continue to pass through all three protocol adapters: Anthropic Messages, OpenAI Chat Completions and OpenAI Responses.
- A session-scoped failure latch prevents internal CLI compaction fallback attempts from opening additional upstream requests after the first failure, even when the CLI ignores the no-retry header or changes its summary request. New explicit submissions or manual `/compact` clear the corresponding latch. Independent conversations own separate guards; ordinary chat retry behavior is unchanged.
- Main-chat and independent-editor failure outcomes stop automatic recovery and task-flow continuation, release compaction waits and preserve original upstream status/code evidence. Late outcomes cannot disable recovery in a newer turn. Invalid, missing or disabled dedicated models/providers and unsupported protocols use the same terminal-error cleanup rather than falling back or leaving recovery armed.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID usage-association limitation remain unresolved.
- Dedicated compaction, route, recovery, explicit-send and independent-runtime checks passed 59 tests; one opt-in real editor-authentication test was skipped. Real CLI 2.1.312 against isolated synthetic local upstreams passed all 10 acceptance cases without setting `CLAUDE_CODE_MAX_RETRIES=0`; each of six failure scenarios made exactly one upstream summary request. No paid provider API was called.
- The latest full regression ran 655 tests: 643 passed, 11 skipped, and the previously documented `requestUsageBinding` assertion failed (`true !== false`). VS Code diagnostics, TypeScript compilation and compiled JavaScript syntax checks passed. Provider-specific behavior and installed-window interactions still require manual acceptance.

## [3.2.81] - 2026-10-30

### Added

- Built-in image generation and provider-compatible JSON image editing through the `llsccaiImage` MCP server. Six tools cover generation, editing, task lookup, task listing, prompt search and non-sensitive configuration information; no separate image MCP package is required.
- A compact seven-language Image configuration chip immediately after Task flow. Main, parallel and retained editor conversations share one global connection, selected from an enabled OpenAI-compatible/Responses provider model or configured independently with Base URL, API key and model ID. Independent keys remain in SecretStorage; revision checks prevent stale forms from overwriting newer saves.
- Workspace-wide asynchronous task scheduling with bounded concurrency, queue capacity, request/response sizes and raster validation. Task JSON files and generated PNG/JPEG/WebP files are stored directly in `.LLSOAI/openapi-image-generation/tasks/` and `images/`; conversation ownership is checked from metadata instead of separate output directories. External image MCP records are not recovered or rewritten.
- Automatic completion delivery to the originating chat as a visible user message and a CLI user-input turn, allowing the model to continue the original work without routine task polling. Busy conversations defer delivery; persistent one-shot receipts prevent automatic replay after an attempted or uncertain send. Terminal failures and partial results are reported without retrying image generation.
- Completion events include the workspace path and each image's workspace-relative path, absolute path and complete `fileUri`. Model guidance asks for the supplied file URI verbatim in image and open-original Markdown links, preserving encoding and the `file:///` prefix.

### Changed

- Image dimensions are required tool-call parameters chosen by the model, not saved dialog settings. The dialog has no separate model-filter input, size field or advanced controls; generation and JSON editing use the same connection/model with internal safety defaults.
- Image generation and editing submit directly after configuration, workspace, capability and input checks. The extension adds no per-call or per-session billing confirmation dialog; provider charges and CLI-native permission policies still apply. Closing a conversation with pending work retains the background/stop choice.
- Removed experimental generated-image URL rewriting, thumbnail injection, resource mapping and dynamic Webview file grants. The extension returns file identities and retains its checked open-image action; it does not run a public file server or guarantee inline `file://` preview support. Saving image settings does not restart the CLI or modify normal/task-flow model choices.

### Fixed

- Linux native CLI package selection no longer relies solely on `process.report`. When the report is missing or disabled in a VS Code/Electron host, bounded local `getconf`, `ldd`, script and loader probes identify glibc or musl. Missing report fields are not treated as proof of musl; ambiguous detection reports a useful error and offers using an existing CLI instead of guessing a package.
- Main and independent CLI startup, restart and recovery paths include the image bridge without loading VS Code modules into its subprocess. Conversation-bound capabilities remain separate from provider credentials and are rotated on actual process replacement rather than ordinary configuration reads.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID usage-association limitation remain unresolved.
- Image APIs, supported dimensions and JSON editing compatibility depend on the selected provider. Editing is not multipart, and a timeout or local stop does not establish that the provider stopped or waived charges. Inline source images can be recorded in the CLI's own history; prompts and generated files remain in the workspace.
- Automatic result delivery starts a normal chat-model turn, which may incur model usage. File-URI output guidance is a prompt, not a rendering guarantee. The experimental preview conversion remains removed, and the reported real-window refresh behavior requires manual rechecking.
- Release checks: VS Code diagnostics, TypeScript compilation, front-end syntax checks and package-version consistency passed. The full suite ran 611 tests: 599 passed, 11 skipped, and the previously documented `requestUsageBinding` assertion failed (`true !== false`).
- Validation uses temporary files, synthetic local HTTP services, child-process MCP/CLI fixtures, Linux-libc probe fixtures and an isolated browser. These checks do not replace acceptance on real Linux/remote hosts or every provider; release verification does not send paid API requests.

## [3.2.80] - 2026-10-30

### Fixed

- Selecting the settings/parallel view after moving it no longer automatically reveals the main chat through visibility callbacks. Both conversations remain independently selectable when placed in the same sidebar or moved to opposite sides.
- Main-chat and parallel-chat opening now address their stable view IDs or existing WebviewView instances instead of activating their original containers. User-selected placement remains authoritative; opening a conversation does not move either view or replace its session identity.
- Explicit settings opening still attempts to reveal the main chat, then returns focus to the settings view at its current location. Ordinary visibility changes and parallel-chat opening do not activate the other conversation.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID usage-association limitation remain unresolved.
- Regression tests simulate both chats in one sidebar, swapped sidebar placement, manual visibility changes, unresolved view opening, preserved histories and repeated switching without remounting the independent runtime. Actual drag-and-drop behavior still requires manual acceptance in a real VS Code window.

## [3.2.79] - 2026-10-29

### Fixed

- Explicit history selection now replaces the visible transcript even when its message IDs match the Webview cache. Ordinary initialization retains incremental rendering and duplicate-init suppression.
- Selecting the currently active left/editor CLI history rereads its native transcript instead of returning early. Loaded messages are persisted and displayed before restarting that conversation's CLI, so a startup failure does not hide successfully loaded history.
- Native history parsing accepts both string content and content-block arrays, preserves numeric timestamps, and skips malformed non-message records. Explicit loads reject missing, unreadable or empty transcripts instead of silently replacing the current conversation with an empty list; automatic startup reads remain tolerant.
- Main-chat history switching validates the requested UUID and transcript before detaching and stopping the old CLI. The selected identity and transcript are then persisted and published with an explicit replacement flag, preventing a startup history check from reverting to the old session.
- A busy left/editor task must be stopped before selecting another native history, rather than being silently interrupted.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID usage-association limitation remain unresolved.
- Regression coverage includes mixed native message formats, reselecting the current history, unreadable-history preservation, failed-stop protection, display before CLI startup and explicit replacement of matching message IDs. An isolated browser check confirmed updated transcript rendering while ordinary duplicate initialization remains unchanged; real-workspace acceptance is still required.

## [3.2.78] - 2026-10-29

### Fixed

- Restored the Conversation list button and native CLI history drawer in both left and right chat views. Each view requests its own history and resumes only the selected session in that originating conversation; the independent editor-session picker is not restored.
- Loading and empty states, close-button labels, date groups and relative timestamps now follow all seven chat UI languages instead of showing hard-coded English text.
- Opening the drawer focuses its close control and updates the entry button's expanded state. Closing through the button, backdrop or Escape restores entry-button focus and makes the hidden drawer inert.

### Unchanged

- Parallel session and the native plus action still open the independent left conversation directly, without an intermediate list or new editor tab. Listing or dismissing history does not reset messages, switch models, restart a CLI or affect the opposite chat.
- Direct website Help actions, private MCP bridges and existing history persistence remain unchanged.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID usage-association limitation remain unresolved.
- Automated tests exercise the actual drawer functions, all seven locales, selected-history routing, close controls, HTML escaping and left-view isolation. Real-window history selection still requires manual acceptance.

## [3.2.77] - 2026-10-28

### Added

- Matching Help icons in both native chat title bars and Help text buttons in the shared chat header. All entries reuse `claudeRouter.help.open`, which is also available from the command palette.
- Seven-language Help button labels, tooltips, accessible names, native command titles and external-browser failure messages.
- Website, overview, getting-started, FAQ and MCP documentation links at the beginning of the README, plus an optional-tool catalog for SSH, MySQL, SQL Server, Redis and API Debug with their npm links and least-privilege guidance.

### Changed

- Help opens `https://www.zhineng.dev/` directly in the system browser, without an intermediate topic picker. The fixed URL contains no credentials, conversation content or workspace paths; simultaneous clicks share the pending browser launch.
- Help remains available without waiting for chat task/settings queues or a CLI update, and does not restart either conversation, change model settings or send a model request. Browser rejection and launch failures show a localized warning instead of reporting success.
- The README is now English-only while extension controls retain their existing localization.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID usage-association limitation remain unresolved.
- Automated coverage verifies direct URL opening, duplicate-click handling, localized failures, both native toolbar contributions, text-button routing and retained English documentation links. External-browser integration still requires manual acceptance in a real VS Code window.

## [3.2.76] - 2026-10-28

### Changed

- The main chat's Parallel session button and native plus action now directly open the independent left conversation, without a list or an editor tab. Repeated clicks reuse the running conversation; first entry restores its saved selection or earliest saved history, creating only when no history exists.
- The left native title bar matches the right chat's Edit title, Settings and Restart CLI icons, without a plus action. Rename and restart target only the left runtime; settings/onboarding hide chat-only actions.
- Removed conversation-list controls and the history drawer from chat. Existing editor-session implementation, checkpoints, serializer and hidden legacy commands remain available for future use.

### Fixed

- Left/editor replies now bind per-request usage to exact response/tool identities using private registries, persist statistics with their segments and restore the context meter after settings changes or reload. Main-chat binding resets cannot clear left-chat statistics; compact-model requests do not replace normal context usage.
- Independent CLI startup no longer forces strict MCP mode, allowing native workspace `.mcp.json` discovery under the user's configured policy. Folder-scoped settings and VS Code MCP files resolve against the conversation's own root; explicitly enabled strict mode and private built-in bridges are preserved.
- Missing or incomplete environment-local installation state automatically reveals and focuses the shared setup wizard from startup and either sidebar. Simultaneous entry requests share one focus operation, and setup remains required before chat CLI execution.
- Added Reset Installation State and Open Setup, which removes only setup records through VS Code's live state API. A workspace-targeted one-shot reset request can be consumed only by a development host before startup; production hosts ignore it. CLI files, providers, secrets, MCP configuration and conversation histories are retained.
- Startup logs include the actual extension path, mode, version and setup-completion flag to distinguish installed builds from development-host builds.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` regression (`true !== false`) and the separate reused-response-ID association limitation remain unresolved.
- Automated tests cover isolated child processes and local synthetic upstreams. Real-workspace onboarding, native MCP availability and provider behavior still require manual acceptance; opt-in live tests remain skipped unless configured.

## [3.2.75] - 2026-10-28

### Added

- A single left-side settings/onboarding view, routed by explicit environment-bound global setup state. Missing completion records always require the wizard, including existing users; existing paths, providers and models are prefilled rather than silently marked complete.
- Three setup steps: language/source/CLI validation, embedded provider/model management, then workspace Normal/Task flow/Compaction models and Auto/Low/Medium/High/XHigh reasoning effort. Completing setup switches the same view to settings and opens the right main chat without automatically sending a message.
- Managed native Claude CLI downloads from official npm by default, with an explicit opt-in npmmirror source. Platform/version metadata matching, HTTPS origin/redirect restrictions, SHA512 integrity, bounded script-free archive extraction, version validation, cancellation and exclusive installation prevent unvalidated payloads from replacing the active path.
- Version-named executables directly inside the persisted download directory: `claude-<version>` or `claude-<version>.exe`. Existing files and external CLI installations are not overwritten; previous executables remain available for recovery.
- Independent editor task conversations, each owning a CLI, private relay, UUID checkpoint, model/reasoning/permission settings, task-flow state and input draft. The main chat's plus action reopens valid saved UUIDs in stable creation order without a picker, creating only after every saved conversation is open.
- A maximum of three concurrent editor task areas per extension host, excluding the main chat. Opening, hidden, closing and restored tabs count toward the limit; older higher settings are clamped to three. The explicit task-session history command remains available.
- Optional host-generated masked provider-key hints (`*` plus the final four characters). Full keys remain in SecretStorage; legacy providers without a hint retain the saved-key label, and keys no longer than four characters do not expose their complete value.

### Changed

- Restored right-sidebar main chat and left-sidebar settings, retaining view/session identities. Existing workspaces receive a one-time move of this extension's views without resetting the full workbench layout; opening settings also reveals a hidden main chat while preserving settings focus.
- Simplified the settings CLI card to current version and Check for updates. Queries and download status update the card in place without replacing the Webview or resetting provider forms. A newer version prompts for approval before downloading or restarting anything.
- Validated CLI updates automatically switch the selected path and restart previously active extension-owned sidebar/editor CLIs using their original session identities and model settings. New sends are gated during switching; interrupted tasks are not automatically replayed, unopened histories stay stopped and partial restart errors are reported.
- Refined theme-aware settings cards, provider headings and compact controls. Removed the repeated settings heading/description, JSON-settings shortcut and provider help paragraph; shortened Global Prompt text without changing its action, and moved New Provider beside the provider heading.
- Compact chat headers place the title and actions on one line. Editor tasks expose Edit title, Restart CLI, Conversation list and New chat; main-chat actions remain right-aligned with native title-bar shortcuts. Conversation-list controls and status messages support all seven UI languages.
- Unified manual Restart CLI with the existing relay-and-CLI restart flow and visible phase messages, rather than a second process-only shortcut. Editor restarts affect only their own runtime and retain prior messages and context identity.

### Fixed

- Restored main-chat history from its exact persisted CLI session when the workspace message cache is empty or belongs to another session, respecting the configured CLI history directory. Manual history selection now immediately persists both messages and identity; initialization no longer overwrites restored content with an empty placeholder.
- Editor tab identity survives reload without disposing serializable panels. Dead-host locks can be reclaimed automatically; live, inaccessible and malformed lock owners remain blocked. Editor CLI startup includes the private-relay authentication/model environment needed to avoid unintended OAuth-login errors.
- Selected output copy now uses `vscode.env.clipboard.writeText` and a real acknowledgement, preserving right-click selection before the menu collapses it. Message redraws defer while they intersect an active selection.
- Process replacement requires confirmed child termination. Failed stops do not release the owned process or launch a competing replacement; late-generation output cannot mutate another editor conversation.
- Installation completion and rollback no longer wait for informational-notification dismissal before releasing busy state. Custom installation destinations persist and are used consistently by display, confirmation and download.

### Known Issues and Validation Scope

- The pre-existing `requestUsageBinding` test still fails with `true !== false`; the separately documented reused-response-ID usage-association issue is not fixed in this release.
- Automated coverage uses isolated fixtures, real child processes and synthetic local upstreams. Opt-in live-CLI cases are skipped unless explicitly configured; real provider behavior and Windows/Linux/Remote-host installation still require manual acceptance.
- An approved update/restart can interrupt in-flight tools. Detached or remote background processes may keep running; review side effects before resuming a task. This release adds independent task tabs, not the separate multi-agent orchestration implementation.

## [3.2.74] - 2026-10-22

### Fixed

- Chat and Responses now share usage normalization for JSON and SSE, preserving gateway-provided cache-write counts instead of folding them into ordinary input. Ordinary input plus cache reads and writes remains equal to the reported total input; invalid counts are ignored and excessive details are clamped.
- Cache-write aliases at the usage root take priority over detail fields, including explicit zero values. Late Chat usage after finish_reason is preserved. Missing cache-write details retain the existing read-cache compatibility behavior.
- Includes the 3.2.73 long-request and CLI-version compatibility fixes. The separate reused-response-ID usage-association issue remains unresolved; this release corrects cache accounting, not message identity binding.

## [3.2.73] - 2026-10-22

### Fixed

- Removed the local Relay's fixed 10 MiB request-body limit for chat and native compaction. Large bodies are read intact without destroying the CLI connection; interrupted reads are reported as input errors, not misleading size-limit errors. Requests still require available host memory and remain subject to upstream/model limits; image-upload and MCP-specific limits are unchanged.
- Native-compaction version checks accept stable `v2.1.303`, `Claude Code 2.1.303`, ANSI-colored output and startup notices while rejecting unrelated component versions and ambiguous/pre-release output. Versions above the 2.1.280 baseline remain supported.
- Windows version probes dispatch `.cmd`/`.bat` through explicit quoted `cmd.exe` arguments and `.ps1` through PowerShell `-File`, without a generic shell or execution-policy bypass. Probes use the configured cwd/environment, allow 15 seconds, do not cache failures, and support explicit cache clearing.
- Unsupported compaction produces a deduplicated notification distinguishing an old version, failed version detection and an out-of-range window. It shows the actual CLI path and offers rechecking or choosing another CLI; environment changes still wait for the existing safe restart flow.

## [3.2.72] - 2026-10-19

### Fixed

- Responses visible reasoning summaries now stream through the existing thinking-block typewriter when model reasoning passthrough is enabled. Requests ask for `reasoning.summary=auto` without changing effort selection; disabling passthrough preserves the previous request/response output.
- Summary text/part deltas and completion snapshots are correlated by output item and summary index. Final snapshots append only matching, unsent suffixes; repeated done/item/response events do not duplicate text or close blocks twice. Encrypted reasoning is never rendered, and summary snapshots first arriving after ordinary output are skipped to preserve order.
- Added converter, CLI-adapter and local HTTP integration coverage, including byte-split Chinese/emoji and unchanged tool arguments/diagnostics. A real CLI 2.1.280 probe against a local synthetic Responses upstream confirmed visible reasoning deltas before final text; no paid API requests were used.

### Known Issues

- Reused upstream response IDs can still prevent per-message usage display. This separately diagnosed issue is not fixed by the reasoning-summary changes.

## [3.2.71] - 2026-10-14

### Changed

- Delegate automatic compaction to the CLI's native tool-loop safe points instead of queuing `/compact` until a full-turn `result`. Window resolution is shared by CLI startup and token accounting: configured context length, known-model table, then 200,000 tokens.
- Native managed startup sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to the complete model window, with `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=90` for windows ≤200K or `80` for larger windows. Internal CLI output/summary reserves are reflected as estimates, not promised trigger points.
- **Switch migration:** Auto compact remains off by default, but off now disables native automatic compaction with subprocess-only `DISABLE_AUTO_COMPACT`; manual `/compact` remains available. The extension does not modify global shell/Claude settings or silently remove user disable flags.
- Configuration changes resume-restart an idle CLI; changes during generation, tools, permissions, compaction or recovery remain pending until a safe point. Seven-language UI hints distinguish pending, applied, disabled, conflicting and unsupported policies.

### Fixed

- Probe the selected executable rather than PATH for the verified CLI 2.1.280+ baseline, reject unsupported managed windows outside 100K–1M without enlarging user settings, and report native-setting/environment conflicts by key name only.
- Isolate managed environment keys when spawning, recompute each model/task-flow/recovery startup, migrate old persisted in-progress markers, deduplicate native status notifications and release waiters on compaction failure, cancellation or CLI exit.
- Summary-model requests no longer replace the main session's context capacity or usage. Smaller summary-model capacity is flagged without automatically changing providers. Native summaries, manual compaction, dated pre-compaction snapshots and the separate task-flow pre-continue path remain intact.

### Validation

- Real CLI 2.1.280 with isolated loopback synthetic upstreams verified 200K/500K/1M native compaction before full-turn result, dedicated summary-model routing, dated request snapshots and continuation on the main model. Synthetic 402/429/400, timeout, connection loss and stream interruption never reported compaction success. No paid API requests were used. Provider-specific real workload behavior still depends on upstream model limits.
- All 58 compaction acceptance tests passed. The unrelated pre-existing unknown-session binding test still fails (`true !== false`); its implementation and test were left unchanged.

## [3.2.70] - 2026-10-12

### Added

- Added a seven-language Code preview switch immediately after Auto compact in the composer footer. It defaults to off and persists only to the current workspace as `claudeCodeConfigHelper.editor.codePreview.enabled`, without inheriting global values or restarting the CLI.
- When off, Read, Write, Edit, MultiEdit and NotebookEdit no longer auto-open non-Markdown files. `.md` and `.markdown` (case-insensitive) retain the existing auto-open behavior. Browser tool tabs and manually opened file links are unaffected.
- Enabling the switch restores the previous file-tool display behavior. Existing workspace-path checks, visible-editor deduplication and the master `editor.autoOpenReadWriteFiles` setting remain in effect.
- Configuration edits refresh the switch, failed writes restore the real state, and asynchronous file-open/retry operations recheck the switch before displaying a document.

## [3.2.69] - 2026-10-12

### Fixed

- Composer paste keeps native text insertion while adding clipboard images separately; pasting into other inputs is no longer intercepted.
- Webpage selections with images only in `text/html` are now recognized. When no native image files are available, the host imports embedded raster data URLs or downloads up to five public HTTP(S) images, resolving relative URLs only when clipboard source/base information is available.
- Image downloads are limited to 20 MiB and 15 seconds each, validate redirects/DNS destinations and file signatures, and do not forward browser credentials. Unsupported/private/blob images and download failures produce localized warnings rather than silently disappearing.
- Pending image attachments block sending until ready; failed HTML imports remove placeholders, and late results do not restore attachments the user removed.

## [3.2.68] - 2026-10-11

### Fixed

- Browser tools now reveal the tracked integrated-browser editor before navigating, reading, capturing screenshots, reading console events or executing Playwright. Opening or reusing a page reveals the newly selected page ID as well.
- Revealing uses the existing `vscode-browser:/<pageId>` resource and the browser editor, without supplying a URL or navigation state. Chat keyboard focus is preserved, and a recognized existing editor group is reused.
- Editor reveal failures are logged without failing browser automation. Background login-state snapshots do not trigger extra editor switches.
- Added regression tests for reveal ordering, page switching, editor options, invalid arguments and failure isolation. Actual editor switching still requires a desktop UI smoke test after installation.

## [3.2.67] - 2026-10-11

### Fixed

- All three relay adapters now decode streaming UTF-8 with a per-response `StringDecoder`, preserving Chinese characters and emoji split across network chunks without disabling incremental text output.
- Responses tool argument snapshots must extend the exact prefix already sent to the CLI. Conflicting final snapshots or arguments arriving after a tool block has closed produce an explicit stream error instead of appending a guessed suffix such as `e}`. Conflict evidence remains available in the dated error snapshots.
- Added byte-by-byte adapter tests with and without task-flow interception, plus conflicting/repeated final-argument tests. Both reported real response snapshots were replayed through the repaired Responses adapter at 1-, 17- and 1024-byte chunk sizes, reproducing the original arguments exactly.

### Added

- Tool JSON diagnostics retain raw Responses data, emitted parameters, final arguments and request budget information under `.LLSOAI/error/YYYY-MM-DD/`, with bounded recent-response correlation for subsequent CLI parsing failures.

## [3.2.66] - 2026-10-11

### Fixed

- Chat requests across Anthropic, OpenAI Chat and Responses now append the extension name/version to the existing CLI or custom `User-Agent`. Missing User-Agent headers are filled automatically, and repeated processing does not append the same identifier again.
- Model-list requests and standalone compaction requests also include the extension identifier. The name and version are read from the packaged root `package.json`, replacing the hardcoded `claude-code-config-helper/0.1` used for model discovery.
- Added six regression tests covering version lookup, header normalization, custom UA handling and actual outbound requests to local test servers.

## [3.2.65] - 2026-10-10

### Added

- Added a reasoning-effort selector beside the task-flow model in the chat composer: Auto, Low, Medium, High and XHigh. Labels, tooltips, accessibility text and save-failure notifications support all seven interface languages.
- Selections are saved to workspace settings as `claudeCodeConfigHelper.chat.reasoningEffort`. Auto adds no override and preserves existing client/model reasoning handling. Explicit selections take effect on the next request without restarting the CLI; requests already in flight are unchanged.
- OpenAI Chat uses `reasoning_effort`, Responses uses `reasoning.effort`, and Anthropic uses `output_config.effort`, mapping XHigh to `max`. Explicit workspace selections take priority over model-level reasoning settings; upstream model support is required.
- Added regression coverage for workspace persistence, validation, live request selection and explicit reasoning overrides.

### Changed

- Compaction request snapshots and optional daily message logs now use `.LLSOAI/chat/YYYY-MM-DD/`; upstream error snapshots use `.LLSOAI/error/YYYY-MM-DD/`. Date directories use local time and are created automatically.
- Error snapshots remain capped at 20 files in total across date directories. Existing root-level files are not migrated or removed; session/configuration file locations are unchanged.

## [3.2.59] - 2026-09-09

### Fixed

- Threshold auto-compaction now queues its command until the CLI emits a full-turn `result`, rather than sending it after an individual upstream response. This prevents CLI 2.1.260 from consuming `/compact` as an `absorbed_mid_turn` prompt while leaving the extension waiting for a compaction that never started.
- Result-derived events carry an explicit turn-finished flag, distinct from tool-response completion and `message_stop`. Pending commands are consumed once per session, and an actual external compaction request cancels the pending automatic command.
- Added regression coverage for deferred dispatch, session isolation and duplicate completion notifications.

## [3.2.58] - 2026-09-09

### Fixed

- Task status updates that change nothing now return an explicit no-change message with continuation guidance, rather than repeating `Workflow status updated` with unchanged progress.
- The task-flow service remembers the latest valid task ID and status in memory. Consecutive identical no-op updates strengthen the next continuation prompt with the next actionable task's ID, title and status, discouraging repeated tool calls without actual work. Real status transitions remain allowed, unfinished tasks are not skipped, and workflow creation or clearing resets the record.
- Added regression coverage for repeated updates, next-task guidance, legitimate status transitions and workflow recreation.

## [3.2.57] - 2026-09-09

### Fixed

- Automatic compaction no longer announces a started state before sending `/compact`. Queued commands retain the in-flight guard, while the UI starts showing compaction only after a CLI start event or a relay-detected summary request.
- Compaction state resets now emit a failure event to both waiting senders and the UI, preventing the composer from remaining disabled after the backend marker is cleared.
- Existing 30-minute stale-marker and 60-minute send-wait limits are unchanged.

## [3.2.56] - 2026-09-09

### Changed

- **Sends wait for compaction as long as it is actually running.** The 3-minute fixed wait was too short: the CLI queues `/compact` behind the current turn, and slow compaction models can take several minutes to produce the summary, so a queued task-flow continuation was released while the summary request was still in flight. The send path now waits in 60-second rounds, re-checking the in-flight marker after each round, and only proceeds when compaction finishes, fails, the marker is reset, or a 60-minute safety cap is reached. The stale-marker window grows from 5 to 30 minutes, and a new compaction clears the previous outcome/error so old `in-flight marker stale` records no longer linger in `token-count.json`.

## [3.2.55] - 2026-09-08

### Fixed

- **New requests no longer fire while a compaction is in flight.** The in-flight state only disabled the composer in the webview; the extension-side send path never checked it, so task-flow auto-continuation, watchdog self-healing resends and upstream-timeout Continues were still sent during compaction and ran concurrently with the summary request. `sendUserMessageToCli` now waits for the session's in-flight compaction to finish (up to 3 minutes, then proceeds) before sending. The `/compact` command itself is exempt, visible messages re-arm the relay watchdog after the wait, and an in-flight marker older than 5 minutes is treated as stale and reset so the send path can never be blocked permanently.

## [3.2.54] - 2026-09-08

### Changed

- **Relay watchdog timeout raised from 20 s to 120 s.** After a user sends a message, the extension waits for the CLI to hit the relay before treating the request as stuck and restarting Relay/CLI with an automatic resend. Slow CLI start-up or long pre-flight work could exceed 20 s and cause spurious restarts; the window is now 120 s.

## [3.2.53] - 2026-09-08

### Added

- **Threshold auto-compaction is back, behind a switch.** A new setting `claudeCodeConfigHelper.chat.autoCompact.enabled` (default off) lets `TokenBudgetService` send `/compact` to the Chat CLI on its own once a session's context usage (input + cache-creation + cache-read tokens, from the upstream `usage`) reaches `contextLength - 50000`. Estimated usage never triggers, compaction-summary requests are excluded from the check, an in-flight compaction (including CLI-native or user-typed `/compact`) suppresses re-triggering, and a 60-second debounce prevents back-to-back sends after a failure. With the switch off, behaviour is unchanged: metering only, compaction by the CLI or the user.
- **Auto compact toggle in the composer bar.** A switch styled like the Subagents toggle sits right after it under the input box and is two-way bound to the new setting (workspace scope, falling back to global when no folder is open). Flipping it takes effect on the next request without restarting the CLI. Labels and tooltips are provided in all seven UI languages.

### Fixed

- **Chat area no longer flashes "clear and reload" on task-flow continuation or send.** The extension trims its in-memory message list to the most recent 160 entries, but never told the webview. After a trim, the message-id sequence on the two sides diverged, so every `session/init` (re-sent whenever the chat panel is opened, including by task-flow continuation and `appendUserMessageAndSend`) was treated as a new conversation and rebuilt the whole message container, which scrolled to the top and then back to the bottom. The extension now posts a `messages/dropHead` notice when it trims, the webview removes the same number of leading nodes and re-indexes the rest, and `session/init` appends incrementally when the DOM already holds a prefix of the incoming list instead of clearing it. Full rebuilds still happen when the sequence genuinely changes (switching sessions, resend truncation).

## [3.2.52] - 2026-09-07

### Fixed

- Compaction requests from Claude CLI 2.1.260 and later are routed to the configured **compaction model** again. The newer CLI enables the `mid-conversation-system` beta and appends a `role: "system"` reminder after every user turn, including the `/compact` summary request, so the last element of `messages` is no longer the user message. The relay only inspected `messages[-1]` and therefore treated every compaction request as a normal turn: the summary fell back to the main model, no compaction snapshot was written and the token-budget in-flight marker never armed. Compaction detection now locates the last `user` message by skipping trailing `system` messages, while an `assistant` message in that position still ends the scan so ordinary turns are not misclassified. Requests from CLI 2.1.141 and earlier are detected exactly as before.

## [3.2.51] - 2026-09-05

### Added

- Added a per-model Explicit Prompt Cache option to the Add/Edit Model dialog with seven-language labels and help. Local choices survive model refreshes and configuration import/export; new models default to off.
- Added Chat and Responses explicit cache request handling using a stable session ID and 30-minute options. Chat places a breakpoint on its static system message; Responses uses instructions without breakpoints. Unsupported Anthropic providers cannot enable the option.
- Added an underlined Solution link when the raw cache-hit ratio is below 80%, with a localized explanation dialog and a direct link to this extension's settings page.

### Changed

- Explicit caching takes priority over the existing cache mode without overwriting that saved mode. Missing session IDs or static prefixes skip explicit cache injection.
- Removed model-specific gateway warnings from the solution dialog.
- Added seven-language provider-management guidance about immediate changes in the current workspace and window reload/reopen requirements in other workspaces.

### Fixed

- Unified Responses JSON and SSE cache-read usage normalization, preventing negative input counts when upstream cache details exceed total input. Cache-write mapping remains unimplemented pending verified accounting semantics.

## [3.2.50] - 2026-09-05

### Added

- Added a keyboard-accessible Subagents switch after the footer token meter, with localized labels and tooltips in all seven interface languages.
- Added regression coverage for workspace isolation, persistence across reloads, invalid input rejection, Webview save-failure recovery and tool filtering across request types.

### Changed

- Subagent tool availability is now controlled by a workspace-local switch that defaults to off. The choice is stored in `workspaceState`; legacy `globalState` values are not inherited.
- When off, `Agent`, `SendMessage` and `ListAgents` are removed from all subsequent Relay request tool lists, including ordinary chat, task-flow creation/execution and title-generation side requests. When on, these tools remain available during task flows too. The existing `AskUserQuestion` filtering rule is unchanged.
- The switch does not terminate running subagents or disable other orchestration entry points such as `Workflow`.

## [3.2.49] - 2026-09-04

### Fixed

- **Sending a new message no longer changes the footer token meter before the new response arrives.** Once a session has authoritative API usage, the previous completed snapshot remains visible while the next request is pending; the new input, output, cache-write and cache-read values replace it together when the response usage is received.
- **Cache-read tokens are now included in context usage, and stale cache-write values no longer leak across responses.** For `input=276`, `output=69` and `cache-read=462592`, the meter now reports `462.9k/1m · 46.3%` instead of carrying an old cache-write value into a false `776.1k` total.
- **Long-running Bash and Agent heartbeat events no longer create empty waiting tool cards.** Nested Agent results without a matching main-conversation tool call are also ignored, preventing rows of orphaned `tool_result` success cards.

## [3.2.48] - 2026-09-04

### Fixed

- **Session switching no longer races with an immediately-following send.** VS Code dispatches Webview messages without waiting for the previous async listener. After selecting a historical session, `user/send` could therefore run while `session/resume` was still parsing JSONL, writing the target session id and restarting the CLI; the message then hit the old process or the temporary no-child window. State-changing Webview messages now pass through an ordered Promise queue, while cancel, logger and AskUserQuestion answer messages remain immediate.
- **Concurrent CLI starts/restarts no longer replace one another.** Session restore, model switching, auto-continue and self-healing can request startup at nearly the same time. `startChatCliPair()` now serializes the complete configuration/session-id read, process start and adapter rebuild sequence, and recovers its queue after individual failures.

## [3.2.47] - 2026-09-04

### Fixed

- **No more false "Chat CLI 进程未运行，无法写入 stdin" when the CLI is actually running.** After a CLI restart (model switch, auto-continue model swap, manual restart), the old child's late `exit` event would unconditionally flip the shared `childExited` flag to `true` even though `child` already pointed at the freshly spawned process — so the next send was rejected with "process not running" while the new process was alive. Exit events now only touch shared state when they come from the current child; expected-exit events for an already-replaced child are logged and dropped.
- **`send()` no longer rejects instantly when stdin is momentarily not writable.** The CLI can be alive while its stdin pipe briefly reports non-writable right after startup. `send()` now waits up to 1s for `writable` before failing, and the rejection message distinguishes the three cases (no process handle / process exited / stdin never became writable) instead of one blanket string.

## [3.2.46] - 2026-09-04

### Fixed

- **Stopped the `[claude-code:unrecognized_model]` line from being rendered as a red error on every request.** The Claude CLI prints internal debug/telemetry lines like `[claude-code:unrecognized_model] {"model":"...","query_source":"sdk"}` to stderr whenever a custom-gateway model is not in its official model table. The adapter treated every stderr line as a user-visible error segment, so the notice showed up before every single request. Lines starting with `[claude-code:` are now dropped (including ones still buffered at shutdown), while genuine stderr errors still render as before.

## [3.2.45] - 2026-09-04

### Fixed

- **A hanging Chat CLI is now actually killed.** Process liveness used to be judged by `child.killed`, which only means "a signal was sent" — so after `cancel()` on a wedged process, `send()` still wrote to the stdin of a dead-but-not-exited child and every later input silently disappeared. A new `childExited` flag maintained by the `exit` handler drives `send()` / `cancel()`, and the shutdown sequence now escalates `SIGTERM → SIGKILL` after 1.5s (verified by a new lifecycle test that spawns a child ignoring SIGTERM).
- **stdin write errors no longer crash the extension.** The Chat CLI child's stdin had no `error` handler, so writing to a just-exited process threw an unhandled `EPIPE`. `CliProcess.send()` now returns a Promise (rejecting when the child is gone), and `send` / `respondToToolPermission` swallow the rejection with a warning.
- **`code --install-extension` / reload no longer leaves the relay port in use.** `RelayServer.stop()` called `server.close()` and waited for it, but `close()` only stops accepting new connections — a long-lived SSE stream kept the stop Promise pending for up to 240s and `dispose()` never closed the sockets at all. `closeAllConnections()` is now called right after `close()`.
- **Stopping a request in Chat now aborts the upstream call.** When the browser closed the connection mid-stream, the upstream HTTP request kept running to completion and billed tokens for a response nobody would read. A shared `bindClientAbortToUpstream()` helper destroys the upstream request on `res.close` (wired into the Anthropic, OpenAI-Chat and OpenAI-Responses proxies). The old `req.on('aborted')` listener was deprecated since Node 17 and never fired under keep-alive, so it is gone.
- **Stopping the extension no longer leaks timers and pending user questions.** `deactivate()` now awaits a real `shutdownExtension()` which flushes the persisted chat session to disk, cancels the auto-continue scheduler and clears its pending question waiters.
- **Task-flow CLI exit notice is localized (7 languages) and no longer modal mid-flow.** Unexpected CLI exits during an active task flow show a toast and restart silently instead of blocking the whole flow with a modal dialog.
- **Relay debug recording no longer rewrites the whole day on every request.** `.LLSOAI/yyyy-MM-dd.jsonl` is now append-only (previous O(n²) read-parse-write per request) and the daily message-id set is held in memory.
- **Token-count session map is bounded.** Sessions idle for more than 30 days are dropped and the map is capped at 200 entries on load, merge and flush, so a long-lived relay can no longer grow it without limit.

### Added

- **`claudeCodeConfigHelper.relay.debugRecord` setting (off by default).** The relay request recorder used to write every prompt — including base64 images — to disk unconditionally. Recording now requires the switch, images are stripped to an `{omitted, bytes}` placeholder, and the dedup set lives in memory.
- **`error-*.json` upstream-error snapshots are capped at 20 files** (oldest pruned) and the embedded request body is slimmed to model / message counts instead of the full payload.

### Changed

- **`npm test` uses a glob** (`out/**/*.test.js`) instead of an explicit file list, so three test files that had been silently skipped for a while now run — and their stale assertions were repaired, taking the suite from 283 to 308 tests.
- Activation path no longer performs synchronous fs checks: `ConfigManager` caches `claudeSettingsExists` (initialized with `fs.promises.access`, kept fresh by a `FileSystemWatcher`) instead of calling `fs.existsSync` on every snapshot.

## [3.2.44] - 2026-09-03

### Fixed

- **The startup "resume task flow?" dialog no longer pops up in the middle of a running task flow.** The restore flag set at activation lingered until the Chat webview's *first* `webview/ready` — but the webview is lazy-loaded, so when the first thing to open it was a mid-flow auto-continue, the startup dialog appeared as a modal right on top of the running flow. `maybePostTaskFlowRestorePrompt` now checks `AutoContinueScheduler.hasPendingWork()` (continuation timer armed, idle watchdog running, or watchdog observation window open) and skips the dialog while the flow is being auto-driven. Manually continuing from the task flow menu or the continue command also clears the pending flag, so a later `webview/ready` cannot re-trigger it.
- **Switching to the task flow model no longer inherits the missing-tool strike count.** Misses accumulated while the main model was answering were carried into the task flow model phase, so the circuit breaker (3 strikes) could trip right after a successful switch and silently stall auto-continue. A `switched` result from `applyTaskFlowModelForContinue()` now resets the counter.

### Added

- **10-second countdown on the restore dialog.** If the dialog does show and nobody clicks, the Continue button counts down (`Continue (10s)` … `1s`) and then auto-selects *continue* — so even a mis-timed dialog can no longer park a task flow indefinitely. Any manual click stops the countdown.
- `AutoContinueScheduler.hasPendingWork()` static query plus 6 new unit tests covering scheduling states and breaker counter reset (280 tests).

## [3.2.43] - 2026-09-02

### Changed

- **Task flow model switching moved from creation time to continuation time.** `sendTaskFlowPrompt` / `trySendTaskFlowPromptToBuiltInChat` used to call `selectChatModel()` when a task flow was started, which changed the global current model permanently and never restored it — the exact opposite of the intended behavior. Workflow creation now always runs on the main model.
- **The model is checked before every auto-continue.** A new `beforeSubmit` hook on `AutoContinueScheduler` (the slot existed but was never injected) calls `applyTaskFlowModelForContinue()`, which returns `skipped` (no task flow model configured), `unchanged` (already on it — no restart, no delay) or `switched`. Only `switched` saves the previous main model to `workspaceState`, calls `selectChatModel(..., { silent: true })` and waits 1.5s for the restarted CLI to settle before the continue prompt is written to stdin. The restart resumes the same session via `--resume`, so context and session id survive the switch.
- **The main model is restored when the workflow ends.** `llsTaskService.onDidChange` restores it as soon as the workflow is cleared or all tasks are completed, and activation compensates for a window that was closed mid-flow (restore only when no active workflow remains).
- `selectChatModel()` gained a `silent` option so automatic switches do not spam the chat with toasts; the model dropdown is still refreshed.
- 6 new unit tests cover the three switch results, the failure degradation path and the restore/key-clearing behavior (274 tests).

## [3.2.42] - 2026-09-02

### Fixed

- **Task flow no longer loops forever when a task is blocked or failed.** Auto-continue only stopped when *every* task was `completed`, but the continue prompt was still produced when no `pending` / `in_progress` task was left — so a workflow holding a blocked task was re-pushed every few seconds with no next step to name. `buildContinuePrompt` now returns an empty string when there is no actionable task, which makes the scheduler stand down.

### Changed

- **`blocked` is no longer a writable task status.** Both task tool schemas and the service validator accept only `pending`, `in_progress` and `completed`; a legacy `blocked` value in `.LLSOAI/task-flow.json` is still readable and is normalized to `pending` on load. The continue instruction (all 7 UI languages) now tells the model that when a task cannot be finished it must append a short explanation to `.LLSOAI/task_error.md`, mark the task completed and move on, instead of parking the workflow in a dead state.
- Task flow unit tests are now part of `npm run test` (268 tests).

## [3.2.41] - 2026-09-02

### Changed

- **Assistant body text is now rendered once per content block instead of line by line.** The streaming chunker emitted every buffered line as its own markdown segment, so a multi-line structure — a table, a nested list, a multi-line quote — was split across separate render roots and each row was parsed in isolation (a table showed up as a stack of one-cell boxes). Text deltas are now accumulated only, and the whole block is parsed in one pass at `content_block_stop`, with fallbacks at `message_stop`, the final `result` frame, and stream teardown so nothing is lost if an upstream skips an event.

## [3.2.40] - 2026-09-02

### Added

- **Task flow guide card on an empty chat.** A new conversation now shows a recommendation card explaining the plan-first task flow (let the main model write a plan document → add it to context with the ＋ button → click `CC task flow` → send). It follows the configured UI language, links to the full [Task Flow usage guide](https://github.com/liliangshan/claude-code-config-helper/blob/main/docs/taskflow-usage-guide.md), and can be dismissed for the session.
- `docs/taskflow-usage-guide.md`: a standalone English guide covering why task flow exists, the recommended workflow, start/continue/resume behavior, and how to configure the task flow model.

### Fixed

- **Streaming long text no longer stacks duplicate 「Long text output」 blocks.** Thinking blocks stream as full accumulated text under one stable segment id, but the collapsible long-text branch dropped its DOM node instead of returning it, so `data-segment-id` was never written and every delta appended yet another collapsed block (13321 chars, 13324 chars, 13350 chars…). The node is now returned and patched in place, and a block you expanded stays open across updates.

## [3.2.39] - 2026-09-02

### Changed

- **Task flow model replaces the expert/plan/review modes.** The model picker, header bar and composer chips are now 「Normal / Task flow / Compaction」 three-way; task flow prompts optionally switch the main model to the configured task flow model before sending, and relay routing collapses to the `normal` / `taskFlow` paths.
- Heads-up: the old `chat.expertMode` / `chat.planMode` / `chat.reviewMode` / `chat.expert*` settings keys are no longer registered, so they show up as unknown settings in `settings.json`. They do not affect functionality; delete them at your convenience.

## [3.2.31] - 2026-08-31

### Internal

- Added `docs/high-priority-fix-plan-2026-08-30.md`, a per-method fix plan for the three high-priority issues raised in the project review: wake-ups being lost when delivery fails after the job was already removed from disk, the same wake-up firing twice when two windows share one `wakeups.json`, and the settings webview rendering user-editable fields into `innerHTML` without HTML escaping. No behaviour changes in this release.

## [3.2.30] - 2026-08-30

### Changed

- **The three built-in MCP bridges (browser / VS Code diagnostics / wake-ups) now share one implementation.** Each bridge previously carried its own copy of the same stdio JSON-RPC server, HTTP relay handler, tool-name guard, injection code and startup logging — four places where the same constants had to be kept in sync by hand. All of it now lives in `src/mcpKit/`, and each bridge is reduced to a single descriptor declaring its server name, HTTP path, relay port env var and tool schemas. No server name, tool name, HTTP path, environment variable or subprocess entrypoint changed, so existing configurations keep working untouched.
- **MCP servers now report the real extension version.** `initialize` used to answer `1.0.0` for all four servers (browser, VS Code, wake-ups, ask-expert); they now report the version from `package.json`.

### Fixed

- **Browser and VS Code tools no longer disappear silently when the extension host relay is unreachable.** Both servers used to crash on the first tool call in that situation, which made the whole tool group vanish from the model's view with no visible error. They now behave like the wake-up server has all along: the tools stay listed, and a call returns an explicit "requires the extension host relay" message.

### Internal

- Added regression tests for the shared MCP kit: stdio line framing across chunks, JSON-RPC error codes, relay routing and body-size limits, plus a guard test asserting that nothing under `src/mcpKit/` statically imports `vscode` or any extension-host module — the failure mode behind the 3.2.23 incident where a subprocess crashed at startup and the tools went missing without a trace.

## [3.2.29] - 2026-08-30

### Fixed

- **Re-fetching models no longer wipes the settings you tuned by hand.** "Fetch Models" used to replace a provider's whole model list with the upstream response, and since `GET /models` only returns an id (plus sometimes a display name), every locally configured field — display name, context length, max tokens, vision, tool calling, temperature, top_p, sampling mode, selectable, transform-think, preserve-reasoning — was reset to its default on each fetch. Only `enabled` survived. The upstream list still decides **which** models exist, but each surviving model now **keeps its local configuration untouched**; the upstream display name is adopted only when you never renamed the model (its display name still equals the model id).
- Models the upstream no longer returns are removed as before (they are treated as retired), and if the removed model was the active selection the current model is cleared. New ids are appended, sorted by id, after the existing ones so your list order is preserved.
- The success toast now reports the merge outcome — `已拉取 N 个模型：新增 A，保留原有配置 K，移除 R` — so the effect of each fetch is explicit.

### Fixed (browser tools)

- **`browserContext.newPage: Cannot read properties of undefined (reading '_page')` on Linux now comes with an actionable hint.** This error is raised inside VS Code's built-in browser (its bundled Playwright), typically because Chromium could not create a browser context — missing system libraries, no display, or a sandbox-restricted root session. The raw message pointed at nothing useful, so the browser tool host now appends concrete checks (install `libnss3`/`libatk-1.0`/`libgbm`/`libasound2`, run under `xvfb-run` when headless, avoid an unsandboxed root session, then reload the window).

## [3.2.28] - 2026-08-16

### Added

- **Repeating wake-ups.** `lls-ccai-schedule-wakeup` now accepts `repeatCount` (total number of fires) plus `intervalSeconds` (gap between them), so the model can ask to be pinged every N seconds for N rounds instead of only once. The job keeps the **same id** across every round, so a single `lls-ccai-cancel-wakeup` stops the whole series; the job is removed automatically after the final fire. `repeatCount > 1` without `intervalSeconds` is rejected with an explicit parameter error, and a job with no interval still behaves exactly as a one-shot.
- **Wake-up messages now identify themselves.** Every fired wake-up is prefixed with a header carrying the job id, the round counter (`第 n 次触发，剩余 m 次`), and the exact call needed to stop it — `mcp__llsccaiWakeup__lls-ccai-cancel-wakeup {"id":"..."}` — so the model can cancel a runaway loop without first querying the list tool. `lls-ccai-list-wakeups` also reports `every=`/`remaining=`/`fired=` for repeating jobs.

## [3.2.27] - 2026-08-16

### Added

- **Scheduled wake-ups: the model can now set itself an alarm.** A new built-in MCP server `llsccaiWakeup` exposes three tools — `mcp__llsccaiWakeup__lls-ccai-schedule-wakeup` (takes a `prompt` plus either `delaySeconds` or an ISO 8601 `at`), `lls-ccai-list-wakeups`, and `lls-ccai-cancel-wakeup`. When the timer fires, the wake-up text is appended to the built-in Chat as a **visible user message** and sent upstream through the CLI, exactly as if you had typed and sent it yourself.
- Wake-ups are one-shot (removed once they fire) and are persisted to `.LLSOAI/wakeups.json`, so they survive a VS Code restart: pending jobs are re-armed on activation, and jobs whose time passed while the window was closed fire once on startup. Delays longer than Node's ~24.8-day `setTimeout` ceiling are re-armed in segments instead of firing immediately.

## [3.2.26] - 2026-08-05

### Fixed

- **`browser_open` got stuck on `about:blank` whenever an existing page was reused.** VS Code's built-in `open_browser_page` has two response shapes: it either opens a fresh page already sitting on the target URL, or it detects a "similar page is already open" and just lists that page's id **without navigating it** — and the reused page is usually still on `about:blank`. The host only issued a follow-up `navigate_page` when a saved session snapshot had been restored, so for any origin with no stored credentials the reuse path returned immediately and the browser never left `about:blank`. The reuse branch now always navigates to the requested URL.
- **AskUserQuestion answers now flow through the CLI permission channel, so the model actually waits for your choice.** Previously the webview question modal posted answers as a plain user message while the CLI's `can_use_tool` request was acknowledged with an empty `answers` field — the CLI immediately packed "(no option selected)" into the tool_result and kept going, which looked like the gateway forwarding requests behind an open popup. The extension now intercepts `AskUserQuestion` permission requests, forwards the questions to the webview (`askUser/request`), and only responds to the CLI after you submit — with your selections merged into `updatedInput.answers` (custom notes go into `annotations`). The CLI blocks until then, so no upstream request is sent while a question is open.
- **Multiple question popups no longer stack on top of each other.** Question requests are now queued FIFO in the webview — one modal at a time, the next appears after the current one is answered. The streaming render path no longer opens the modal directly (it shows a normal tool card instead), which also removes the duplicate VS Code "Answer questions?" dialog. History replay no longer re-opens stale question popups since answers are now part of the recorded tool_result.
- **`bypassPermissions` mode keeps the stdio permission channel** (alongside `--dangerously-skip-permissions`) solely so AskUserQuestion can be intercepted; every other tool's permission request is auto-allowed by the extension host, preserving the bypass experience.

### Changed

- **Upstream `system` JSON events (`api_retry`, `task_updated`, …) no longer print as raw JSON in the chat.** They now render as a collapsed `System · <subtype>` tool-style card — click to expand the full JSON. This covers both top-level stream events and system JSON embedded inside assistant text; internal task-scheduler events are still silently dropped.

## [3.2.25] - 2026-08-02

### Fixed

- **Compaction still fired at ~166k even after it was made manual**, because the Claude CLI was compacting on its own. The CLI never saw the model's configured context length, so it derived its auto-compact line from its built-in 200k default minus the output reserve and a 13k buffer. The context length you set in the model config panel is now passed through as `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, so the CLI and the extension's token meter share one limit. Expert/plan/review routes resolve it from their own model and drop the inherited value when that model has no context length configured, so a limit never leaks across models. Nothing is injected when the field is left empty — the CLI keeps its default behaviour.

## [3.2.24] - 2026-08-01

### Changed

- **Context compaction is now manual only.** `TokenBudgetService` no longer fires `/compact` on its own once a session crosses the `contextLength - 50000` threshold. Automatic triggering competed with the CLI's own compaction and could compact a conversation the user was still working through, with no way to decline. Token metering is untouched — `beforeSend` still estimates and `afterRecv` still records real API usage, so the token meter, threshold display, and per-session buckets behave exactly as before. Compaction now runs only when you press the compact button on the token meter or type `/compact` yourself; externally initiated compaction is still detected so the same context is never compacted twice.

## [3.2.23] - 2026-08-01

### Fixed

- **The built-in `browser_*` MCP tools disappeared entirely.** `browserMcpServer` runs as a standalone Node child process spawned by the Claude CLI, where the `vscode` module does not exist. Both `browserMcpServer.ts` and `httpBridge.ts` statically imported `browserToolHost`, which chains into `logger` → `require('vscode')`, so the server crashed on startup with `Cannot find module 'vscode'` and the whole browser tool group silently vanished from the model's tool list — with no visible error anywhere. Both files now import `BrowserToolHost` as a type only and `require` it lazily on the extension-host path, matching how `vscodeMcpServer` already handled this. Added a regression test that boots the server in a real child process with no `vscode` available and asserts `tools/list` still returns `browser_open`.

### Changed

- The copy-success feedback now shows a green check SVG plus a localized "Copied" label (English, Simplified/Traditional Chinese, Korean, Japanese, French, German) instead of a bare `✓` character. Inline code and fenced code blocks share the same feedback renderer, and the code-block button widens during feedback to fit the label.

## [3.2.22] - 2026-08-01

### Added

- **Click-to-copy inline code** in the Chat webview. Model replies often put a whole shell command in a single-backtick span (for example a `tsh login --proxy=… --user=…` line), which previously had no copy affordance at all — only fenced code blocks got the hover copy button. Inline code now renders with a trailing copy icon, and clicking anywhere on the span copies the full command (the icon is excluded from the copied text). A short green flash confirms the copy. The handler is delegated from `document`, so it also covers spans appended while a reply is still streaming.

### Fixed

- Copy buttons of multiple code blocks in one message no longer stack in the message's top-right corner. `.copyButton_CEmTFw` is absolutely positioned, but `.codeBlockWrapper_-a7MRw` had no positioning context, so every button anchored to the message root instead of its own block. The wrapper is now `position: relative`.

## [3.2.21] - 2026-08-01

### Fixed

- Context compaction no longer fires twice in a row. Three independent paths could each cause a redundant `/compact`:
  - The compaction **summary request itself** was registered as a normal request. Its body is the entire conversation being summarized, so the estimate always cleared the threshold and `TokenBudgetService` sent another `/compact` while the first was still running. The router now forwards `compactCommandTriggered` to the proxies, and a request carrying that flag only records usage — it never re-evaluates the threshold.
  - Compaction started **outside the service** (a user typing `/compact`, or the CLI's own auto-compaction) never set `compact.inProgress` or `lastTriggeredAt`, so the in-progress check and the 60-second debounce were both bypassed. The CLI's `status: compacting` event now registers the in-flight compaction via `noteExternalCompaction`.
  - `shouldTriggerCompaction` returned `true` straight out of the stale-state reset, skipping the threshold, debounce, and `commandSender` checks — so a single lost status event meant the next request after five minutes compacted for no reason. The reset now only clears the stale flag.

## [3.2.20] - 2026-08-01

### Added

- **Browser session persistence**: login state captured in the integrated browser now survives page close and VS Code restarts. VS Code agent pages run in a private in-memory session, so every reopen previously landed back on the login screen. `browser_open` now restores a saved snapshot (cookies including HttpOnly, `localStorage`, `sessionStorage`) **before** navigating to the target URL, so first-screen API calls already carry credentials; snapshots are captured automatically after every non-open browser tool call. Storage goes through VS Code `SecretStorage` (system keychain), keyed per origin with a self-maintained index. Because Playwright's `storageState`/`addCookies` are blocked inside VS Code (`Method not found: Storage.getCookies`), cookies are read and written over raw CDP (`Network.getAllCookies` / `Network.setCookies`).
- `browser_open` gained an optional `forceNew` flag, forwarded to the underlying VS Code tool to open a fresh page instead of reusing a similar one.

### Fixed

- `browser_open` no longer deadlocks when VS Code answers with "At least one similar page is already open" — that response lists the page id as `- [uuid] title (url)`, which the previous parser missed, leaving every subsequent call failing with "Page not found". A fallback pattern now recovers the id from the similar-page listing.

### Notes

- A snapshot is only written once the page state has settled (http/https origin, `document.readyState === 'complete'`, origin matches the current page), which prevents an OAuth redirect from overwriting another origin's entry. An empty result after the user logs out is treated as the truth and overwrites the stored snapshot — there is no "non-empty" guard. Persistence errors are swallowed and logged, never affecting the browser tool's own result.

## [3.2.19] - 2026-06-23

### Fixed

- Task-flow continuation prompts are now self-contained (next pending task plus the status write-back instruction) instead of relying on injected system rules and a Workflow JSON snapshot. Those volatile blocks changed on every continuation and busted the Anthropic prefix cache; the continuation path now injects only the update-tool definition. Replayed `thinking`/`redacted_thinking` blocks are also sanitized in the Anthropic proxy to avoid "Invalid signature in thinking block" on direct forwarding.

## [3.2.10] - 2026-06-22

### Changed

- Task-flow auto-continuation no longer compacts/clears the conversation context before each continuation. Previously a `beforeSubmit` hook forced a `compactNowAndWait` whose result was replaced by the relay with a one-line placeholder `<summary>`, effectively wiping the pre-continuation context. The pre-continue compaction is removed so continuations keep the full context. Normal token-budget compaction is unaffected — `TokenBudgetService` still runs `/compact` when the threshold is reached, and its summary preserves the conversation's key points. (Side effect: the now-unreached task-flow placeholder-summary interception in the relay router stays inert, so a normal `/compact` is no longer hijacked and produces a real summary.)

## [3.2.9] - 2026-06-20

### Added

- Editable Chat session title: the header title is now truncated to 25 characters (full text on hover) and can be clicked to open a popup dialog for renaming the conversation. Confirming with Enter or OK writes the new name back to the session `<sessionId>.jsonl` as a dedicated `{type:"custom-title"}` meta record, which `extractSessionTitle` reads with top priority; an empty title clears the custom name and falls back to the auto-derived title (ai-title > last-prompt > summary). Escape or Cancel discards the edit. New `session/set-title` webview→extension protocol message.

## [3.2.7] - 2026-06-17

### Fixed

- Built-in Chat now passes `--dangerously-skip-permissions` (instead of `--permission-mode bypassPermissions`) when the permission mode is `bypassPermissions`. In the non-interactive `--print` stream-json transport the extension uses, `--permission-mode bypassPermissions` alone still left some CLI versions (notably the Linux builds) prompting for tool authorization — and with no interactive approval channel those calls could stall. The official `--dangerously-skip-permissions` flag is the real "skip all authorization" switch for print mode; in that branch the extension no longer appends `--permission-mode` or the stdio permission-prompt tool. The startup log now includes a `dangerouslySkip` field for verification.

## [3.2.6] - 2026-06-17

### Changed

- Stopped the relay from writing a per-request `.LLSOAI/test-<timestamp>.json` debug snapshot for every outbound request. That dump was only useful for chasing intermittent 400s and otherwise piled up large single-request files in the workspace. The error snapshot (`error-<status>-*.json`) and the daily deduplicated messages log (`yyyy-MM-dd.json`) are kept.

## [3.2.5] - 2026-06-16

### Fixed

- Fixed Mac Chinese (IME) input where pressing **Enter to confirm a candidate** would wrongly send the message. macOS Pinyin commits per character (`compositionend` fires early) while the candidate window stays open, and the confirming Enter arrives with `isComposing=false`, so composition-state checks could not catch it. The composer and the in-place resend editor now use an arrow-key state machine: pressing an arrow key (the typical "page through candidates" action) marks the next Enter as a candidate confirmation that does not send, while any other key resets the state so a plain Enter sends normally.

## [3.2.4] - 2026-06-16

### Fixed

- Compaction requests now route to the configured **compaction model** even when the Claude CLI summary request carries no `<command-name>/compact</command-name>` marker. The relay used to require that marker to be present alongside the summary prompt, but token-budget-triggered `/compact` (sent programmatically via stream-json) and newer CLI versions emit the summary request without it, so those requests fell back to the main model. The summary prompt itself is now a sufficient signal, and the `/compact` marker match is tolerant of leading-slash and case variations.

## [3.2.3] - 2026-06-16

### Changed

- Packaged the extension with its production dependencies (`js-tiktoken`, `base64-js`) bundled into the VSIX so the token-budget tokenizer works without a separate install step.

## [3.2.2] - 2026-06-16

### Fixed

- Fixed the Anthropic prompt-cache 400 error (`a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block`) raised by the built-in Chat CLI. The relay used to force every outbound `cache_control` breakpoint to `ttl='1h'`, but an upstream gateway injects its own `ttl='5m'` breakpoints (and prepends extra messages) before reaching Anthropic, so the rewritten `1h` ended up after the gateway's `5m` and got rejected. The cache TTL now defaults to **Default (follow client)**, which leaves the request's `cache_control` untouched and avoids the ordering conflict.

### Added

- A **Prompt cache TTL** selector inside the model-picker dialog with three options — **Default (follow client)** / **5 minutes** / **1 hour** — and a hint reading *"If requests error, switch back to Default."* The choice is persisted in global state and applies to the relay immediately without a reload. Translations are provided for all seven UI languages (en/zh-cn/zh-tw/ko/ja/fr/de).

### Changed

- Removed the old `claudeCodeConfigHelper.chat.cacheTtl` VS Code setting (and its nls strings); the cache TTL is now controlled entirely from the model-picker dialog.

## [3.2.1] - 2026-06-07

### Fixed

- Fixed an Anthropic protocol error (`tool_use ids were found without tool_result blocks immediately after`) raised during tool round-trips. The shared system/identity prompt injection prepended a text block to the **last** user message, but when that message carries a `tool_result` (which must immediately follow the previous assistant `tool_use`), the inserted text displaced the `tool_result` and broke the adjacency Anthropic requires. The injector now detects user messages whose content starts with a `tool_result` and appends the fallback prompt as a **new trailing user message** instead of prepending into the tool round-trip message.

## [3.2.0] - 2026-06-06

### Fixed

- The **`llsccaiVscode` MCP server** (exposing the `get_errors` VS Code diagnostics tool) now starts correctly as a CLI child process. Its module chain statically imported the real `vscode` module (via `diagnosticsHost`), which crashed the child process at load time so `get_errors` never appeared in the tool list. `DiagnosticsHost` is now lazily required only on the extension-host side, so the child entry loads without a `vscode` runtime.
- **Global / workspace shared system prompts** (`openapicopilot.systemPrompt`) are now forwarded to the model in **every** non-side-track request. Previously they were only injected during task-flow scenarios, so in normal chat the configured prompts were silently dropped. The builtin identity prompt and shared prompts are now injected into both the `system` field and (as a fallback) prepended to the last user message.

### Added

- Startup log line **`VS Code MCP 注入状态`** mirroring the existing browser MCP log, so the injection state of `llsccaiVscode` (server name, entrypoint, relay port, tool prefix) is visible in the output channel before the CLI starts.

## [3.1.0] - 2026-06-05

### Added

- In-Chat **"Skip browser confirmation"** hint rendered right after the **CC task flow** button (multi-language: en/zh-cn/zh-tw/ko/ja/fr/de). It appears only on desktop VS Code when browser auto-approval is not yet fully enabled, and disappears once enabled.
- A **webview confirmation dialog** for that hint: clicking it now opens an in-webview modal explaining the reason and the security trade-off, and only enables the settings after the user confirms. Confirming turns on both `workbench.browser.enableChatTools` and `chat.tools.global.autoApprove` so VS Code stops prompting "Open Browser Page?" on every browser page.

### Changed

- Reworked the **browser tool host** to invoke VS Code's built-in language-model browser tools through `vscode.lm.invokeTool` (with page-id threading) instead of the previous `executeCommand` path, and switched the HTTP bridge to a `{name, arguments}` protocol.
- Removed the **blocking activation popups** that asked to enable `workbench.browser.enableChatTools` / `chat.tools.global.autoApprove`; those settings are now driven entirely by the non-blocking in-Chat hint.

## [3.0.1] - 2026-06-04

### Fixed

- The past-conversations list no longer drops brand-new sessions: when a session has no `customTitle`/`aiTitle`/`lastPrompt`/`summary` yet, it now falls back to the first user prompt as the list title so freshly created sessions still appear.

## [3.0.0] - 2026-06-04

### Added

- Self-built **browser tool suite** for the main CLI (desktop only): `browser_open`, `browser_navigate`, `browser_get_content`, `browser_screenshot`, `browser_console`, and `browser_eval`. They are exposed through a new in-process `browser` MCP server (`src/browserTools/`) that delegates to VS Code's agent browser commands; no version probing or low-version fallback is performed.
- **Task-flow persistence**: the CC task workflow snapshot is now written to `.LLSOAI/task-flow.json` on every create/update (`src/llsTask/store.ts`) and restored on the next launch. The Chat shows a "Resume unfinished task flow?" dialog with Continue / Later / Clear actions so task progress and the original user prompt survive VS Code restarts.
- **Past conversations panel** in the Chat header: lists previous sessions for the current workspace; resuming one reloads its full message history into the webview instead of only writing the session id and restarting the CLI.
- **Session title in the header**: the top `LLS CLAUDE CHAT` title now shows the active session's title (from the JSONL `aiTitle`), falling back to the default when none exists.

### Changed

- Replaced the Chat header **Copy source** and **Clear** buttons with a single **New chat** button that clears the view, deletes the per-route session files, and restarts the CLI for a fresh empty context.

### Fixed

- Made session list/content retrieval **Windows-compatible**: project directory names are encoded exactly like the official Claude CLI (all non-alphanumeric characters mapped to `-`, no truncation), `CLAUDE_CONFIG_DIR` is honored, and the session read path now uses the same `cwd` the CLI writes with so listing and resume work on Windows paths.

## [2.2.3] - 2026-06-03

### Fixed

- Refreshed the full Chat model-picker snapshot when provider/model configuration changes, so normal, expert, plan, review, and compaction dropdowns update without a VS Code restart.
- Stopped adding the OpenAI-style `stream_options.include_usage` field to Anthropic direct-provider requests while keeping it for OpenAI-compatible streaming conversions.

## [2.0.23] - 2026-05-28

### Added

- Introduced **dual CLI routing**: the built-in Chat now keeps a long-lived **normal (dispatcher)** CLI and an **expert** CLI side by side, picked per user message by an in-extension `activeRoute` state. The dispatcher emitting `@llsExpert` (word-boundary match) auto-switches the next message to the expert CLI; users can force a one-shot handoff by prefixing their message with `@llsExpert`.
- Added a unified **model-picker dialog** in the Chat header (gear button on the new model bar): pick the normal and expert task models in one round-trip, save both with a single CLI pair restart via the new `models/applyPair` protocol message, and see both selections in the always-visible top bar.
- Added a composer **route badge** showing `NORMAL` / `EXPERT`; clicking it manually switches the route back to `normal`.
- Added user-overridable system prompts for each role: `claudeCodeConfigHelper.chat.dispatcher.appendSystemPrompt` and `claudeCodeConfigHelper.chat.expert.appendSystemPrompt`. Blank values fall back to built-in defaults.
- Added per-route session persistence: `.LLSOAI/chat-session.json` continues to hold the **normal** session for backward compatibility, and `.LLSOAI/chat-session.expert.json` is the new file for the **expert** session, so token-budget compaction buckets and `--resume` are isolated per route.
- Added new webview ↔ extension protocol messages: `route/changed`, `route/select`, `models/snapshot`, `models/applyPair`.

### Removed

- Removed the legacy expert MCP server (`mcp__llsExpert__ask_expert`), the corresponding `/__expert/run` relay route, the `ExpertRunnerService` state machine, the stdio MCP subprocess script, and the webview `expert/event` panel. Routing now flows entirely through `@llsExpert` text handoff between the two long-lived CLIs.
- Removed the composer expert model dropdown and the old model selector inside the composer toolbar; both are replaced by the header model bar + picker dialog described above.

## [2.0.20] - 2026-05-26

### Changed

- Reduced noisy Chat/relay logs by removing high-frequency CLI chunk logs, assistant segment patch logs, and OpenAI conversion warning logs.
- Adjusted automatic context compaction to trigger at model context limit minus 50k tokens, with request-side estimator fallback when upstream usage is missing.

## [2.0.19] - 2026-05-26

### Added

- Added a per-model visibility switch in the provider model editor; disabled models are hidden from both the Chat model dropdown and expert model dropdown.

### Fixed

- Suppressed Claude Code internal `Agent` / `Task` / Plan Mode tool cards and `taskprogress` system events from the Chat transcript.

## [2.0.18] - 2026-05-26

### Fixed

- Fixed duplicate Chat compaction success cards by deduplicating concurrent and delayed `@llsccai-summ` compaction requests for the same session, with a UI-side duplicate render guard.

## [2.0.14] - 2026-05-26

### Removed

- Removed the internal `get_llsccai_vscode_diagnostics` tool and the `@llsccai-get-errors` continuation trigger, including request injection, local interception, auto-continue scheduling, Chat UI labels, and related documentation. The model can no longer read VS Code Problems through this extension; users can paste error output manually instead.

### Fixed

- Fixed Chat footer responsive layout: the model dropdown, bypass mode select, context token meter, and shortcut bar now wrap to additional rows at narrow widths so the send button stays visible and reachable.

## [2.0.13] - 2026-05-26

### Added

- Added built-in Chat token budget compression: the token meter can trigger manual compression, and large contexts can auto-trigger compression near the configured model context threshold.
- Added relay interception for the internal `@llsccai-summ` trigger so compression uses the current CLI conversation context while avoiding Claude CLI slash-command handling.

### Changed

- Compression now summarizes a single flattened user-context message and removes `tool_use` / `tool_result` blocks from the summary input.
- After compression, the extension clears `.LLSOAI/chat-session.json`, restarts the CLI into a fresh session, and injects the compressed summary internally without showing the seed message in the Chat transcript.

## [2.0.8] - 2026-05-25

### Changed

- In Chat CLI startup, `--permission-prompt-tool stdio` is now only passed for non-`bypassPermissions` modes. `bypassPermissions` launches without the interactive permission-prompt channel so it remains fully non-interactive.

## [2.0.7] - 2026-05-25

### Added

- Added a separate footer panel for native Claude `TodoWrite` todos. It is independent from the CC task-flow Todo panel, so both panels can be shown at the same time and collapsed independently.

## [2.0.6] - 2026-05-25

### Fixed

- Also strip upstream `system/taskstarted` and `system/tasknotification` JSON events when they are embedded inside assistant visible text, not only when they arrive as top-level stream-json events.

## [2.0.5] - 2026-05-25

### Changed

- Silently discard upstream `system/taskstarted` and `system/tasknotification` JSON events instead of rendering them as a chat card. These are internal task scheduler events from the upstream CLI/proxy and are not useful to the chat user.

## [2.0.4] - 2026-05-25

### Fixed

- Fixed a stuck-task-flow case after VS Code restart / extension reload: the Claude CLI session would resume the prior context via `--resume`, but the in-memory `LlsTaskService` workflow was already gone, so the model only replied "Workflow created" in text without actually calling `create_llsccai_task_workflow`. Now the saved `.LLSOAI/chat-session.json` is dropped on the next CLI launch when no active workflow is held in memory, forcing a clean session.

## [2.0.3] - 2026-05-25

### Changed

- Restricted the `@llsccai-task` workflow creation prompt so generated workflows contain only tasks the model can execute autonomously (edit / write / run / search / generate). Tasks that require user verification, approval, manual testing, deployment, configuration, clicks, interactive commands, screenshots, or "wait for user feedback" / "user acceptance" steps are now explicitly skipped instead of being added.

## [2.0.2] - 2026-05-25

### Added

- Added a friendly task event card in the Chat area that renders upstream CLI `system/taskstarted` and `system/tasknotification` JSON events as a compact card with status icon, description, task type, and status badge; the started and notification events for the same `taskid` are merged into one card so the raw JSON is no longer shown in the chat.

### Changed

- Made tool call cards collapsible by default: only the summary row (icon + name + status badge + chevron) is shown; clicking the row toggles the body. Collapse state is preserved when the tool status updates (running → success/failed).
- Enlarged the expand/collapse chevron on tool cards (28×28, 20px glyph) so it is easier to see and click.
- Disabled the bottom composer controls (model select, permission mode, expert model select, CC task flow button) while the chat is responding, so they cannot trigger CLI restarts or panels mid-response.
- Kept the running-state composer border-beam animation visible even when the textarea is focused; the previous blue focus outline that covered the animation is suppressed during running state.

## [2.0.0] - 2026-05-25

### Added

- Added an in-chat LLS CCAI task-flow Todo card that renders workflow progress directly above the Chat composer and refreshes when task statuses change.
- Added animated in-progress task indicators for the task-flow Todo card, replacing the previous static dot state.
- Added Windows-specific Claude CLI setup guidance in the configuration panel, including the npm mirror install command and the detected `%APPDATA%`-based `claude.exe` path.
- Added copy buttons for the Windows Claude CLI install command and executable path in the configuration panel.

### Changed

- Changed the LLS CCAI task menu behavior so completed workflows are cleared silently before starting a new task, while still prompting before replacing an actively running workflow.
- Moved the task-flow Todo card into the Chat footer/composer area so it stays visible near the current input box.
- Updated the Windows Claude CLI executable path hint to use the extension host environment instead of a hard-coded `C:\Users\用户名\AppData` example.
- Updated the Windows Claude CLI path display and copy behavior to keep normal Windows single backslashes, for example `C:\Users\lls\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`.

### Fixed

- Fixed cases where task-flow status updates were received by the Chat Webview but the Todo UI did not appear in the expected composer area.
- Fixed stale completed-workflow prompts when the user clicks the LLS CCAI task entry after a workflow has already finished.

## [0.1.4] - 2026-05-23

### Added

- Added the built-in Chat Webview backed by the local Claude CLI long-running stdio `stream-json` transport.
- Added Chat rendering for markdown, code blocks, workspace file references, unified diffs, tool cards, errors, and permission fallback segments.
- Added Chat CLI selection, restart, cancellation, abnormal-exit handling, message batching, and long-output safety behavior.
- Added workspace-scoped Chat session restoration through VS Code `workspaceState`, including a one-time privacy notice and clear-session cleanup.
- Added lightweight Node test coverage for `fileRefScanner`, `chatParser`, and diff parsing, plus a fake CLI fixture for integration/manual testing.

### Changed

- Moved LLS CCAI task-flow sending to the built-in Chat path when configured, while keeping the legacy external-Claude clipboard path as a compatibility target.
- Replaced the old local HTTP relay runtime with direct extension-host-to-CLI communication.
- Updated README and manifest descriptions to describe the Chat Webview architecture and release compatibility state.

### Removed

- Removed the built-in HTTP Relay server, router, proxy adapters, relay status bar, relay restart command, relay tests, and relay configuration UI.
- Removed legacy relay state/config types and activation-time relay startup logic.

### Fixed

- Cleaned legacy managed Claude Code relay settings during activation so old local `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` entries do not point users at a removed service.
- Prevented file-reference scanning from duplicating Markdown-link targets or treating URL path fragments as local workspace file references.

### Planning

- Added the Chat Webview migration plan and CLI communication probe records for a future direct Claude CLI integration.
- Verified `claude-code 2.1.141` can be installed through Homebrew with a local proxy and is exposed as `/opt/homebrew/bin/claude`.
- Verified authenticated CLI probes for `text`, `json`, `stream-json`, and stdin text input through `/opt/homebrew/bin/claude`.
- Recorded that the official Claude Code VS Code extension `2.1.144` launches its native UI CLI process through stdio with `--output-format stream-json --verbose --input-format stream-json`.
- Updated the Chat Webview plan so the primary transport is now long-running stdio with bidirectional `stream-json` JSON Lines; `-p/--print` is documented as a probe/fallback path and PTY as an experimental last resort.
- Recorded that long-link implementation should follow the official extension package's SDK-style stdio stream design; permission/tool events and cancellation behavior still require follow-up probes before those features are finalized.

### Fixed

- Normalized forwarded Claude Code built-in tool schemas for OpenAI Chat Completions and OpenAI Responses upstreams.
- Required `Read.pages` to be non-empty when exposed to OpenAI-compatible providers, preventing repeated invalid `pages: ""` tool calls.
- Required `Write.file_path` and `Write.content` when exposed to OpenAI-compatible providers, reducing empty Write tool inputs.
- Removed the optional `Agent.isolation` field from OpenAI-compatible tool schemas so models do not force `worktree` isolation in non-git workspaces.

### Added

- Wrote the final injected Anthropic request body to `.LLSOAI/test.json` for relay debugging across all supported upstream API types.

## [0.1.2] - 2026-05-21

### Added

- Documented enabling `bypassPermissions` (a.k.a. Claude Code initial permission mode `bypassPermissions`) inside the LLS CCAI task workflow so long-running tasks can continue without being interrupted by per-step permission prompts. When the workflow runs in this mode, Claude Code skips file edit / tool execution confirmations and keeps the task progressing automatically until completion. Use it only in trusted workspaces, ideally inside a sandbox or container with no sensitive credentials.

### Changed

- Settings panel "Apply" button now always triggers a window reload after saving, regardless of whether the current model selection changed, to guarantee Claude Code picks up the latest environment variables and shared settings.

## [0.1.0] - 2026-05-21

### Added

- Added a visual provider/model configuration panel for Claude Code.
- Added local relay support for Claude Code Anthropic `/v1/messages` requests.
- Added upstream routing for `anthropic`, `openai-compatible`, and `v1-response` provider types.
- Added Anthropic Messages to OpenAI Chat Completions request/response conversion.
- Added Anthropic Messages to OpenAI Responses request conversion.
- Added OpenAI Responses JSON and SSE response conversion back to Anthropic-compatible output.
- Added LLS CCAI task workflow support for planning, progress tracking, local workflow tool interception, and automatic continuation.
- Added VS Code Problems diagnostics retrieval through the internal `get_llsccai_vscode_diagnostics` tool and `@llsccai-get-errors` continuation trigger.
- Added global and workspace shared prompt settings pages.
- Added provider configuration import/export support.
- Added multi-language UI support.
- Added marketplace icon and repository metadata.

### Changed

- Updated README documentation to English.
- Documented task workflow and VS Code diagnostics features.
- Kept diagnostics tool instructions in the system rule layer instead of normal user messages.
- Removed single request/response debug snapshot file output while keeping daily messages aggregation for context troubleshooting.

### Security

- Provider secrets are stored in VS Code `SecretStorage` before activation.
- Managed Claude Code environment variables are marked with `__CLAUDE_ROUTER_MANAGED__` for safe replacement.
- OpenAI-compatible forwarding uses minimal upstream authentication headers and avoids leaking Anthropic-specific headers where they are not needed.
