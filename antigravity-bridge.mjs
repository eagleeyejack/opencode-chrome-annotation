#!/usr/bin/env node
// antigravity-bridge.mjs - exposes Antigravity conversations to the
// opencode-annotate Chrome extension, speaking the same HTTP contract as the
// OpenCode plugin (see v2/index.js and bridge-core.mjs).
//
//   npx opencode-annotate@latest antigravity-bridge --install    run in the background and at login
//   npx opencode-annotate@latest antigravity-bridge --uninstall  remove it again
//   npx opencode-annotate@latest antigravity-bridge              run in the foreground
//
// From a checkout, `node antigravity-bridge.mjs [--install | --uninstall]` does the same.
//
// The running Antigravity language server writes a discovery file to
// <appData>/daemon/hub_<port>.json with its local HTTP port and CSRF token.
// Chats come from its ConversationService (Connect HTTP+JSON), the API
// Antigravity documents for scripts and plugins. Delivery uses Antigravity's
// own `agentapi send-message`, which posts into the chat's message inbox and
// wakes it; the agent sees the annotation as a system message. A chat that has
// never run a turn keeps inbox messages queued without waking, so only chats
// that have run are listed. Closing a chat archives it, which Antigravity can
// undo, rather than deleting the transcript.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { httpError, isMain, runBridge } from "./bridge-core.mjs";

const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), ".gemini", "antigravity");
const daemonDir = join(appDataDir, "daemon");
const agentapiPath = join(appDataDir, "bin", "agentapi");
const RPC_TIMEOUT_MS = 5000;
const SEND_TIMEOUT_MS = 15000;
const METADATA_TIMEOUT_MS = 3000;
const METADATA_CONCURRENCY = 8;
const DIRECTORY_CACHE_MAX = 500;
const LIST_PAGE_SIZE = 50;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_RUNNING = "Antigravity isn't running. Open it and try again.";
const NOT_AVAILABLE = "That Antigravity chat is no longer available. Pick another chat and try again.";
const directoryCache = new Map();
const directoryInFlight = new Map();

function isAlive(pid) {
  try {
    process.kill(pid, 0); // throws ESRCH once the process is gone
    return true;
  } catch {
    return false;
  }
}

function isAppHub(pid) {
  if (process.platform === "win32")
    return false;
  try {
    const comm = execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf-8", timeout: 1000 }).trim();
    return /language_server/i.test(comm);
  } catch {
    return false;
  }
}

// Old discovery files outlive their server, so keep only live ones. Prefer
// Antigravity.app's language_server over agy CLI hubs (whose in-memory message
// inboxes are separate from the desktop app), newest first within each tier.
function readHubs() {
  let files;
  try {
    files = readdirSync(daemonDir);
  } catch {
    return [];
  }
  const hubs = [];
  for (const file of files) {
    if (!/^hub_\d+\.json$/.test(file))
      continue;
    const path = join(daemonDir, file);
    let entry;
    let mtime;
    try {
      entry = JSON.parse(readFileSync(path, "utf-8"));
      mtime = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (!Number.isInteger(entry?.httpPort) || typeof entry?.csrfToken !== "string" || !Number.isInteger(entry?.pid))
      continue;
    if (!isAlive(entry.pid))
      continue;
    hubs.push({
      address: `127.0.0.1:${entry.httpPort}`,
      csrfToken: entry.csrfToken,
      mtime,
      app: isAppHub(entry.pid)
    });
  }
  hubs.sort((a, b) => Number(b.app) - Number(a.app) || b.mtime - a.mtime);
  return hubs;
}

async function withHub(fn) {
  const hubs = readHubs();
  if (!hubs.length)
    throw httpError(503, NOT_RUNNING);
  let lastUnreachable = null;
  for (const hub of hubs) {
    try {
      return await fn(hub);
    } catch (error) {
      if (error?.status === 503) {
        lastUnreachable = error;
        continue;
      }
      throw error;
    }
  }
  throw lastUnreachable || httpError(503, NOT_RUNNING);
}

async function rpc(hub, method, body) {
  let response;
  try {
    response = await fetch(`http://${hub.address}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": hub.csrfToken
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
    });
  } catch {
    throw httpError(503, NOT_RUNNING);
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json"))
    throw httpError(503, NOT_RUNNING);
  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== "object")
    throw httpError(503, NOT_RUNNING);
  if (!response.ok)
    throw Object.assign(new Error(payload?.message || `Antigravity ${method} failed (${response.status})`), { code: payload?.code });
  return payload;
}

function updatedAt(conversation) {
  return Date.parse(conversation?.state?.updateTime || "") || 0;
}

function toSession(conversation, directory = "") {
  return {
    id: conversation.id,
    title: conversation.annotations?.title || conversation.state?.summary || conversation.id,
    directory,
    updatedAt: updatedAt(conversation),
    status: conversation.state?.runState === "RUN_STATE_RUNNING" ? "busy" : "idle"
  };
}

function uriToDirectory(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://"))
    return "";
  try {
    return fileURLToPath(uri);
  } catch {
    return "";
  }
}

function extractDirectory(output) {
  const meta = output?.response?.conversationMetadata?.metadata;
  const uri = meta?.workspaces?.[0]?.workspaceFolderAbsoluteUri || meta?.workspaceUris?.[0] || "";
  return uriToDirectory(uri);
}

// Workspace paths live on conversation metadata rather than ListConversations.
// Cache successful lookups per conversation ID (immutable creation metadata)
// and deduplicate concurrent polls; failures fall back to "" without caching.
function resolveDirectory(hub, conversationId) {
  if (!CONVERSATION_ID.test(conversationId))
    return Promise.resolve("");
  if (directoryCache.has(conversationId))
    return Promise.resolve(directoryCache.get(conversationId));
  if (directoryInFlight.has(conversationId))
    return directoryInFlight.get(conversationId);
  const pending = runAgentapi(hub, ["get-conversation-metadata", conversationId], METADATA_TIMEOUT_MS)
    .then((output) => {
      const directory = extractDirectory(output);
      if (directoryCache.size >= DIRECTORY_CACHE_MAX)
        directoryCache.delete(directoryCache.keys().next().value);
      directoryCache.set(conversationId, directory);
      return directory;
    })
    .catch(() => "")
    .finally(() => {
      directoryInFlight.delete(conversationId);
    });
  directoryInFlight.set(conversationId, pending);
  return pending;
}

async function resolveDirectories(hub, conversations) {
  const directories = new Map();
  let cursor = 0;
  const workerCount = Math.min(METADATA_CONCURRENCY, conversations.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < conversations.length) {
      const conversation = conversations[cursor++];
      directories.set(conversation.id, await resolveDirectory(hub, conversation.id));
    }
  }));
  return directories;
}

async function listSessions() {
  let result;
  try {
    result = await withHub(async (hub) => {
      const { conversations = [] } = await rpc(hub, "ListConversations", { pageSize: LIST_PAGE_SIZE });
      return { hub, conversations };
    });
  } catch (error) {
    if (error?.status === 503)
      return [];
    throw error;
  }
  const active = result.conversations.filter((conversation) => updatedAt(conversation) > 0);
  const directories = await resolveDirectories(result.hub, active);
  return active
    .map((conversation) => toSession(conversation, directories.get(conversation.id) || ""))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

async function getConversation(hub, sessionId) {
  if (!CONVERSATION_ID.test(sessionId))
    throw new Error(NOT_AVAILABLE);
  try {
    return await rpc(hub, "GetConversation", { conversationId: sessionId });
  } catch (error) {
    if (error?.status)
      throw error;
    throw new Error(NOT_AVAILABLE);
  }
}

async function checkSession(sessionId) {
  const conversation = await withHub((hub) => getConversation(hub, sessionId));
  if (conversation.annotations?.archived)
    throw new Error(NOT_AVAILABLE);
  if (!updatedAt(conversation))
    throw new Error("That Antigravity chat hasn't started yet. Send it a message in Antigravity first, then try again.");
}

function runAgentapi(hub, args, timeout = SEND_TIMEOUT_MS) {
  if (!existsSync(agentapiPath))
    throw new Error(`Antigravity's agentapi was not found at ${agentapiPath}. Update Antigravity and try again.`);
  const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: hub.address, ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken };
  return new Promise((resolve, reject) => {
    execFile(agentapiPath, args, { env, encoding: "utf-8", timeout, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      let output = null;
      try {
        output = JSON.parse(stdout || "null");
      } catch {}
      if (output?.error)
        return reject(new Error(`Antigravity refused the message: ${output.error}`));
      if (error) {
        const detail = (stderr || "").trim() || (error.killed ? "timed out" : error.code || "send failed");
        return reject(new Error(`Could not reach Antigravity: ${detail}`));
      }
      resolve(output);
    });
  });
}

// Message inboxes live in memory inside the hub running the chat. When several
// hubs are alive, prefer one where the chat is actively running (keeping
// Antigravity.app's language_server ahead of CLI hubs), then fall back to the
// first reachable hub in priority order.
async function pickHubForSession(sessionId) {
  const hubs = readHubs();
  if (!hubs.length)
    throw httpError(503, NOT_RUNNING);
  const results = await Promise.all(hubs.map(async (hub) => {
    try {
      const conversation = await getConversation(hub, sessionId);
      return { hub, conversation };
    } catch (error) {
      return { hub, error };
    }
  }));
  const found = results.filter((entry) => entry.conversation);
  if (found.length) {
    const running = found.find((entry) => entry.conversation.state?.runState === "RUN_STATE_RUNNING");
    return (running || found[0]).hub;
  }
  const appError = results.find((entry) => entry.error && entry.error.status !== 503)?.error;
  throw appError || httpError(503, NOT_RUNNING);
}

// agentapi exits 0 with the accepted message echoed back; anything else means
// it never reached the chat's inbox, so the extension keeps the annotation.
async function deliver(sessionId, text) {
  if (!CONVERSATION_ID.test(sessionId))
    throw new Error(NOT_AVAILABLE);
  const hub = await pickHubForSession(sessionId);
  const output = await runAgentapi(hub, ["send-message", "--title=Chrome annotation", sessionId, text]);
  if (output?.response?.sendMessage?.recipientId !== sessionId)
    throw new Error("Antigravity did not confirm the message. Check the chat and try again.");
}

async function closeSession(sessionId) {
  await withHub(async (hub) => {
    await getConversation(hub, sessionId);
    await rpc(hub, "UpdateConversation", { conversationId: sessionId, annotations: { archived: true } });
  });
}

export const adapter = {
  name: "antigravity-bridge",
  agent: "antigravity",
  label: "Antigravity",
  version: "antigravity-bridge/0.1.0",
  identity: { appDataDir },
  transport: "agentapi-send-message",
  screenshotDir: join(tmpdir(), "antigravity-bridge", "annotations"),
  scriptPath: fileURLToPath(import.meta.url),
  installEnv: { ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR },
  listSessions,
  checkSession,
  deliver,
  closeSession
};

if (isMain(import.meta.url))
  await runBridge(adapter, process.argv.slice(2));
