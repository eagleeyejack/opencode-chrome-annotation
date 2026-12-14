# AGENTS.md - OpenCode Browser

Guidelines for AI agents working on this codebase.

## Project Overview

OpenCode Chrome Annotation sends browser annotations into OpenCode via an OpenCode **plugin**, backed by a Chrome/Chromium **extension**.

Architecture:

```
Chrome Extension <-> Local HTTP server in each OpenCode Plugin instance
```

Components:

1. **Plugin** - one npm package (`opencode-annotate` 2.x) that works on OpenCode 1 and 2, both serving the same local HTTP endpoints for status/session/claim/annotation. The OpenCode 2 plugin is `v2/index.js` (no build step). The OpenCode 1 plugin is `src/plugin.ts`, built with `bun run build:v1` into `dist/plugin.js`. Package `.` exports `dist/plugin.js` (a plain v1 function, for any OpenCode 1). Package `./server` exports `server.js`, a plain object `{ id, setup, server }`: OpenCode 2 reads `id` and `setup` (it rejects a function default export), recent OpenCode 1 calls `server`. Do not add extra exports to either entry: OpenCode 1 calls every export of the module it loads
2. **Extension** (`extension/`) - discovers plugin instances on localhost ports and sends annotation payloads
3. **Agent bridges** - standalone Node servers speaking the same HTTP contract, built on `bridge-core.mjs` (HTTP contract, request guards, screenshots, port binding) and `bridge-service.mjs` (`--install` / `--uninstall` across macOS LaunchAgent, Windows HKCU Run entry started through WMI, and Linux systemd user service). The package `bin` is `cli.mjs`, which defaults to the unified bridge (`npx opencode-annotate bridge [--install | --uninstall]`) and also accepts legacy per-agent subcommands (`claude-bridge`, `antigravity-bridge`, forwarding `--install` to the unified bridge)
   - **Unified bridge** (`bridge.mjs`) - runs all bundled agent adapters in a single HTTP server and login service, tagging `/sessions` per agent and routing `/claim`, `/annotation`, and `/session/close` by `agent` or `sessionId`
   - **Claude Code bridge** (`claude-bridge.mjs`) - lists live Claude Code sessions from its registry and delivers through Claude Code's cross-session socket
   - **Antigravity bridge** (`antigravity-bridge.mjs`) - finds the running Antigravity language server from `~/.gemini/antigravity/daemon/hub_*.json`, lists conversations through its `ConversationService` (resolving workspace directories via `agentapi get-conversation-metadata`), delivers with `agentapi send-message` and closes a chat by archiving it

## Build & Run Commands

```bash
# Install dependencies
bun install

# Test and check the OpenCode 2 plugin
bun run build:v1 && (cd v2 && node --test) && node --test hybrid.test.js && node --check server.js && node --check v2/index.js

# Test the Claude Code bridge (fake registry + fake session socket)
node --test claude-bridge.test.js

# Test the Antigravity bridge (fake hub file + fake ConversationService + fake agentapi)
node --test antigravity-bridge.test.js

# Validate scripts
node --check extension/background.js
```

## Testing Changes

To test end-to-end you need:

1. The extension loaded in `chrome://extensions`
2. OpenCode configured with the plugin

Then verify manually in a fresh OpenCode process by connecting a tab from the extension popup and submitting an annotation.

## Code Style Guidelines

### TypeScript (src/)

- 2-space indentation
- Double quotes
- Semicolons required

### JavaScript (extension/)

- 2-space indentation
- Double quotes
- No semicolons

## Important Notes

- Plugin binds local HTTP on `127.0.0.1` over a bounded port range (`39240-39260`).
- Extension discovers active instances by probing `/status` and routes annotation requests directly to the selected instance.
