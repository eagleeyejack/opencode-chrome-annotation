# <img src="https://raw.githubusercontent.com/jodusnodus/opencode-chrome-annotation/main/icon.svg" width="60" align="center" /> opencode-annotate

[![version](https://img.shields.io/npm/v/opencode-annotate?style=flat&colorA=000000&colorB=000000)](https://npmjs.com/package/opencode-annotate)
[![license](https://img.shields.io/npm/l/opencode-annotate?style=flat&colorA=000000&colorB=000000)](https://github.com/eagleeyejack/opencode-chrome-annotation/blob/main/LICENSE)

> Fork of [JodusNodus/opencode-chrome-annotation](https://github.com/JodusNodus/opencode-chrome-annotation), published as `opencode-annotate`. GPL-3.0. Not built by the OpenCode team and not affiliated with them.

Point at what's broken in your live app. Your agent fixes it.

This is the OpenCode plugin half of the tool, and one package works on both OpenCode 1 and OpenCode 2. Pair it with the [Chrome extension](https://github.com/eagleeyejack/opencode-chrome-annotation-extension): a side panel connects any tab to your OpenCode session, you click the broken element on the live page, write what should change, and the agent receives the cropped screenshot, the element's exact selector, and your instruction.

## Install

### Paste this into your agent

Install the [Chrome extension](https://chromewebstore.google.com/detail/opencode-annotate/opcdjaoejpnkalealbpjabflbejpcmjh?hl=en), then paste this into OpenCode, Claude Code, or Antigravity and it sets up its own side:

```text
Set up opencode-annotate so the opencode-annotate Chrome extension can send annotations to you.

If you are OpenCode:
1. Run `opencode --version` to see if this is OpenCode 1 or 2.
2. Add "opencode-annotate" to my global OpenCode config (~/.config/opencode/opencode.json, create it if missing). OpenCode 2 uses the "plugins" key, OpenCode 1 uses "plugin". Keep any entries already there.
3. Tell me to restart OpenCode.

If you are Claude Code:
The bridge must keep running after this chat closes. Do not start it from your own shell or as a background task in this chat: it stops when the chat ends.
1. Run `npx opencode-annotate@latest claude-bridge --install`. On macOS, Windows and Linux it starts the bridge in the background now and at every login.
2. If that fails (for example Linux without systemd), tell me why and ask me to run `npx opencode-annotate@latest claude-bridge` from my login scripts.
3. Check the bridge answers `/status` on 127.0.0.1, on a port from 39240 to 39260.

If you are Antigravity:
The bridge must keep running after this chat closes. Do not start it from your own shell or as a background task in this chat: it stops when the chat ends.
1. Run `npx opencode-annotate@latest antigravity-bridge --install`. On macOS, Windows and Linux it starts the bridge in the background now and at every login.
2. If that fails (for example Linux without systemd), tell me why and ask me to run `npx opencode-annotate@latest antigravity-bridge` from my login scripts.
3. Check the bridge answers `/status` on 127.0.0.1, on a port from 39240 to 39260.

Then tell me to press Try again in the extension's side panel.
```

The extension's side panel has a **Copy setup prompt** button with the same text.

### Or set it up by hand

Add the plugin to your OpenCode config (`opencode.json`). OpenCode 2 uses the `plugins` key:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-annotate"]
}
```

OpenCode 1 uses the `plugin` key:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-annotate"]
}
```

Restart OpenCode. It runs a local server on `127.0.0.1` (ports `39240-39260`) that the Chrome extension discovers.

No version pin is needed on either. If you'd rather stay on the old OpenCode 1 build, `opencode-annotate@1` still works.

Then install the Chrome extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/opencode-annotate/opcdjaoejpnkalealbpjabflbejpcmjh?hl=en). The extension source lives at [eagleeyejack/opencode-chrome-annotation-extension](https://github.com/eagleeyejack/opencode-chrome-annotation-extension).

## Claude Code

The same panel can send annotations to running Claude Code chats. The `opencode-annotate` package ships a small bridge that lists every live Claude Code session next to your OpenCode ones (marked with the Claude glyph) and delivers each annotation into the chat you pick through Claude Code's [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) (Claude Code 2.1.224 or later). No OpenCode needed.

Run the bridge in the background, now and at every login (macOS, Windows, Linux):

```bash
npx opencode-annotate@latest claude-bridge --install
```

It copies the bridge out of the npx cache, pins it to the `node` you ran it with, and registers it with the system, so it keeps running after the terminal or agent chat that ran it closes:

| | Login entry | Bridge copy | Log |
|---|---|---|---|
| macOS | `~/Library/LaunchAgents/com.opencode-annotate.claude-bridge.plist` | `~/Library/Application Support/opencode-annotate/` | `~/Library/Logs/claude-bridge.log` |
| Windows | `opencode-annotate-claude-bridge` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (no admin needed, runs without a window, Windows 10 1809 or later) | `%LOCALAPPDATA%\opencode-annotate\` | `%LOCALAPPDATA%\opencode-annotate\claude-bridge.log` |
| Linux | systemd user service `opencode-annotate-claude-bridge.service` | `~/.local/share/opencode-annotate/` | `journalctl --user -u opencode-annotate-claude-bridge` |

Run it again after switching Node versions. Remove it with:

```bash
npx opencode-annotate@latest claude-bridge --uninstall
```

To try it without installing, run `npx opencode-annotate@latest claude-bridge` in a terminal and leave it open. It stops when that terminal closes.

Notes:

- Only chats whose process is still running are listed. Claude Code chats can't be closed from the panel.
- A chat that skips permission prompts (`bypassPermissions`) holds incoming messages for your approval. In a terminal you get an approve dialog; the Desktop app and VS Code can't show it and drop the message after 5 minutes. To accept annotations there, set [`crossSessionInbound`](https://code.claude.com/docs/en/settings-reference#crosssessioninbound) to `accept` (this accepts messages from all your sessions).
- Screenshots are saved to your temp folder (kept for 7 days) and Claude gets the file path.
- The bridge reads Claude Code's per-session messaging token from `~/.claude/sessions`, so it only reaches chats owned by your user. Like the plugin, it only answers the extension, not web pages.

## Antigravity

The same panel can send annotations to Antigravity chats (marked with the Antigravity glyph) and archive them from the panel. No OpenCode needed.

Run the bridge in the background, now and at every login (macOS, Windows, Linux):

```bash
npx opencode-annotate@latest antigravity-bridge --install
```

Remove it with:

```bash
npx opencode-annotate@latest antigravity-bridge --uninstall
```

Notes:

- Lists active conversations from your running Antigravity hub, resolving each chat's workspace directory (including linked git worktrees) so chats group under the same projects as OpenCode and Claude Code.
- Delivers annotations through Antigravity's `agentapi send-message` and archives a chat when closed from the panel.
- Screenshots are saved to your temp folder (pruned after 7 days) and Antigravity gets the file path.

## How It Works

1. Start OpenCode in your project.
2. Click the extension icon: the side panel opens and lists your OpenCode sessions, grouped by project.
3. Pick a session to link the current tab.
4. Click **Select element**, click anything on the page, write your instruction, and add it to the queue.
5. Queue as many annotations as you need, then hit **Send all to OpenCode**.
6. Your agent receives each annotation's cropped screenshot, exact selector, tag/role/ARIA metadata, and your instruction.

Sessions can be closed (deleted) straight from the panel, with a two-click confirm. This works on OpenCode 1 and on OpenCode 2.

### What Gets Sent

- Your written instruction.
- The current page URL and title.
- The selected element's metadata: selector, tag, role, ARIA label, visible text, bounds.
- A cropped screenshot of the selected element.

Everything travels over `127.0.0.1` (ports `39240-39260`) to your own OpenCode instance. Nothing leaves your machine. OpenCode and your browser must be on the same localhost (not in separate containers).

## What's different from upstream

- **Side panel UI.** Session picker, annotate form, and queue moved out of the page into Chrome's side panel, so nothing overlays the page being annotated. Browsers without the Side Panel API fall back to the original in-page picker.
- **Session cleanup.** Close stale sessions from the panel (`POST /session/close`). Works on OpenCode 1 and 2.
- **Session dates.** `/sessions` includes `updatedAt` so the panel shows relative last-activity time per session.
- **Annotation queue.** Batch feedback across a page, then send everything in one click. Survives service worker restarts via `chrome.storage.session`.
- **Element screenshots.** Each annotation crops the captured viewport to the selected element.
- **Chat locking.** Annotations always go to the chat you picked; sub-agent sessions cannot hijack routing and placeholder sessions are rejected clearly.
- **All chats, grouped.** The picker lists every open chat, grouped by project, with a Linked badge.
- **Security.** The local server no longer reflects arbitrary web origins into `Access-Control-Allow-Origin`.

## License

GPL-3.0 - inherited from upstream, with credit to [JodusNodus](https://github.com/JodusNodus/opencode-chrome-annotation) for the original.