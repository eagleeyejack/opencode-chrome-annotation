#!/usr/bin/env node
// claude-bridge.mjs - exposes active Claude Code sessions to the
// opencode-annotate Chrome extension, speaking the same HTTP contract as the
// OpenCode plugin (see v2/index.js and bridge-core.mjs).
//
//   npx opencode-annotate@latest claude-bridge --install    run in the background and at login
//   npx opencode-annotate@latest claude-bridge --uninstall  remove it again
//   npx opencode-annotate@latest claude-bridge              run in the foreground
//
// From a checkout, `node claude-bridge.mjs [--install | --uninstall]` does the same.
//
// Sessions come from Claude Code's own registry (<config>/sessions/<pid>.json)
// filtered to live processes, so only active chats are listed. Delivery uses
// Claude Code's cross-session inbox socket: authenticate with the peer token
// stored next to the registry file, then post the annotation as a user message
// (same prompt text the OpenCode plugin composes).
import { createConnection } from "node:net";
import { readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { httpError, isMain, runBridge } from "./bridge-core.mjs";

// Claude Code honours CLAUDE_CONFIG_DIR, so the registry lives wherever it does.
const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const sessionsDir = join(claudeDir, "sessions");
const NOT_ACTIVE = "That Claude Code chat is no longer active. Pick a running chat and try again.";

function readRegistry() {
  let files;
  try {
    files = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const out = [];
  for (const file of files) {
    if (!file.endsWith(".json"))
      continue;
    let entry;
    try {
      entry = JSON.parse(readFileSync(join(sessionsDir, file), "utf-8"));
    } catch {
      continue;
    }
    // Bare-mode sessions never bind a socket, so they can't receive messages.
    if (!entry?.sessionId || !entry?.messagingSocketPath || !entry?.pid)
      continue;
    try {
      process.kill(entry.pid, 0); // throws ESRCH once the process is gone
    } catch {
      continue;
    }
    out.push(entry);
  }
  return out;
}

function findRegistryEntry(sessionId) {
  return readRegistry().find((entry) => entry.sessionId === sessionId) || null;
}

function readPeerToken(pid) {
  const file = readdirSync(sessionsDir).find((name) => name.startsWith(`${pid}.`) && name.endsWith(".key"));
  if (!file)
    return null;
  try {
    return JSON.parse(readFileSync(join(sessionsDir, file), "utf-8"))?.peerToken || null;
  } catch {
    return null;
  }
}

function listSessions() {
  return readRegistry()
    .map((entry) => ({
      id: entry.sessionId,
      title: entry.name || entry.sessionId,
      directory: entry.cwd || "",
      updatedAt: Number(entry.updatedAt) || Number(entry.startedAt) || 0,
      status: entry.status || "idle"
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function checkSession(sessionId) {
  if (!findRegistryEntry(sessionId))
    throw new Error(NOT_ACTIVE);
}

// Claude Code cross-session inbox protocol: newline-delimited JSON over the
// session's Unix socket. Line 1 authenticates with the session's peer token,
// line 2 delivers the message as a user turn. The wire is silent on success -
// there is no ack - so completing both writes is the success signal.
function writeToSocket(socketPath, token, text) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (error) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error)
        reject(error);
      else
        resolve();
    };
    const timer = setTimeout(() => finish(new Error("Timed out writing to the Claude session socket")), 10000);
    socket.on("connect", () => {
      socket.write(JSON.stringify({ type: "auth", token }) + "\n");
      socket.end(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    });
    socket.on("error", (error) => finish(new Error(`Could not reach the Claude session: ${error.message}`)));
    socket.on("close", () => finish());
  });
}

async function deliver(sessionId, text) {
  const entry = findRegistryEntry(sessionId);
  if (!entry)
    throw new Error(NOT_ACTIVE);
  const token = readPeerToken(entry.pid);
  if (!token)
    throw new Error("Could not read the Claude session's messaging token");
  await writeToSocket(entry.messagingSocketPath, token, text);
}

function closeSession() {
  throw httpError(501, "Closing Claude Code chats from the side panel is not supported. Stop the session in your terminal.");
}

export const adapter = {
  name: "claude-bridge",
  agent: "claude-code",
  label: "Claude Code",
  version: "claude-bridge/0.3.0",
  identity: { sessionsDir },
  transport: "cross-session-socket",
  screenshotDir: join(tmpdir(), "claude-code-bridge", "annotations"),
  scriptPath: fileURLToPath(import.meta.url),
  installEnv: { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR },
  listSessions,
  checkSession,
  deliver,
  closeSession
};

if (isMain(import.meta.url))
  await runBridge(adapter, process.argv.slice(2));
