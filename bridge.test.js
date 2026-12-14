// Spawns bridge.mjs against BOTH a fake Claude sessions dir + Unix socket
// and a fake Antigravity appData dir + ConversationService + agentapi.
// Verifies unified /status, mixed /sessions, routing with and without `agent`
// hints, partial backend availability, and legacy single-bridge deduplication.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnop";
const CSRF = "test-csrf-token";
const CLAUDE_SESSION_ID = "claude-sess-1";
const AG_SESSION_ID = "11111111-1111-4111-8111-111111111111";

let claudeDir;
let appData;
let socketServer;
let socketFrames = [];
let rpcServer;
let rpcCalls = [];
let hubFilePath;
let bridge;
let port;

const conversations = {
  [AG_SESSION_ID]: {
    id: AG_SESSION_ID,
    metadata: {},
    annotations: { title: "Antigravity chat" },
    state: { summary: "ag", runState: "RUN_STATE_IDLE", updateTime: "2026-12-10T10:00:00Z" }
  }
};

function startScript(scriptName, env) {
  const child = spawn(process.execPath, [join(import.meta.dirname, scriptName)], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  const listening = new Promise((resolve, reject) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (match)
        resolve(Number(match[1]));
    });
    child.on("exit", (code) => reject(Object.assign(new Error(`${scriptName} exited ${code}: ${stderr}`), { code, stderr })));
  });
  return { child, listening };
}

function call(path, { method = "GET", origin = EXTENSION_ORIGIN, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: `127.0.0.1:${port}` };
    if (origin)
      headers.origin = origin;
    if (body !== undefined)
      headers["content-type"] = "application/json";
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function handleRpc(req, res) {
  let data = "";
  req.on("data", (chunk) => {
    data += chunk;
  });
  req.on("end", () => {
    const method = req.url.split("/").pop();
    const body = JSON.parse(data || "{}");
    rpcCalls.push({ method, body });
    const reply = (status, payload) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(payload));
    };
    if (req.headers["x-antigravity-csrf-token"] !== CSRF)
      return reply(403, { code: "permission_denied", message: "bad csrf" });
    if (method === "ListConversations")
      return reply(200, { conversations: Object.values(conversations).filter((c) => !c.annotations.archived) });
    const conversation = conversations[body.conversationId];
    if (!conversation)
      return reply(404, { code: "not_found", message: "conversation not found" });
    if (method === "GetConversation")
      return reply(200, conversation);
    if (method === "UpdateConversation") {
      Object.assign(conversation.annotations, body.annotations);
      return reply(200, conversation);
    }
    reply(404, { code: "unimplemented", message: method });
  });
}

before(async () => {
  claudeDir = mkdtempSync(join(tmpdir(), "ub-claude-"));
  const sessionsDir = join(claudeDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const socketPath = join(claudeDir, "claude.sock");
  socketServer = createNetServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
    });
    conn.on("end", () => {
      socketFrames.push(...buf.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    });
  });
  await new Promise((resolve) => socketServer.listen(socketPath, resolve));
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: CLAUDE_SESSION_ID,
    name: "Claude chat",
    cwd: "/tmp/claude-project",
    startedAt: 1700000000000,
    updatedAt: 1700000005000,
    messagingSocketPath: socketPath
  }));
  writeFileSync(join(sessionsDir, `${process.pid}.1.key`), JSON.stringify({ peerToken: "secret-peer" }));

  appData = mkdtempSync(join(tmpdir(), "ub-ag-"));
  rpcServer = createServer(handleRpc);
  await new Promise((resolve) => rpcServer.listen(0, "127.0.0.1", resolve));
  mkdirSync(join(appData, "daemon"));
  hubFilePath = join(appData, "daemon", `hub_${rpcServer.address().port}.json`);
  writeFileSync(hubFilePath, JSON.stringify({
    pid: process.pid,
    httpPort: rpcServer.address().port,
    csrfToken: CSRF
  }));
  mkdirSync(join(appData, "bin"));
  const agentapi = join(appData, "bin", "agentapi");
  writeFileSync(agentapi, `#!/bin/sh
if [ "$1" = "get-conversation-metadata" ]; then
  printf '{"response":{"conversationMetadata":{"metadata":{"workspaces":[{"workspaceFolderAbsoluteUri":"file:///tmp/ag-project"}]}}}}\\n'
  exit 0
fi
printf '%s\\n' "$@" > "${join(appData, "agentapi-args")}"
printf '{"response":{"sendMessage":{"recipientId":"%s"}}}\\n' "$3"
`);
  chmodSync(agentapi, 0o755);

  bridge = startScript("bridge.mjs", {
    CLAUDE_CONFIG_DIR: claudeDir,
    ANTIGRAVITY_APP_DATA_DIR: appData
  });
  port = await bridge.listening;
});

after(() => {
  bridge?.child.kill();
  socketServer?.close();
  rpcServer?.close();
  rmSync(claudeDir, { recursive: true, force: true });
  rmSync(appData, { recursive: true, force: true });
});

test("/status identifies unified bridge and covered agents", async () => {
  const { status, body } = await call("/status", { origin: null });
  assert.equal(status, 200);
  assert.equal(body.app, "opencode-chrome-annotation");
  assert.equal(body.agent, "bridge");
  assert.deepEqual(body.agents, ["claude-code", "antigravity"]);
  assert.equal(body.version, "bridge/2.4.0");
  assert.equal(body.sessionsDir, join(claudeDir, "sessions"));
  assert.equal(body.appDataDir, appData);
});

test("/sessions lists both Claude Code and Antigravity chats tagged per agent", async () => {
  const { status, body } = await call("/sessions");
  assert.equal(status, 200);
  const byId = new Map(body.sessions.map((item) => [item.id, item]));
  assert.equal(byId.size, 2);
  assert.equal(byId.get(CLAUDE_SESSION_ID).agent, "claude-code");
  assert.equal(byId.get(CLAUDE_SESSION_ID).directory, "/tmp/claude-project");
  assert.equal(byId.get(AG_SESSION_ID).agent, "antigravity");
  assert.equal(byId.get(AG_SESSION_ID).directory, "/tmp/ag-project");
});

test("/claim, /annotation, and /session/close route cleanly with and without agent hint", async () => {
  // Without hint -> auto-resolves by sessionId
  const claudeClaim = await call("/claim", { method: "POST", body: { tabId: 1, sessionId: CLAUDE_SESSION_ID } });
  assert.equal(claudeClaim.status, 200);
  const agClaim = await call("/claim", { method: "POST", body: { tabId: 2, sessionId: AG_SESSION_ID } });
  assert.equal(agClaim.status, 200);

  // Deliver to Claude (with hint)
  socketFrames = [];
  const claudeDeliver = await call("/annotation", {
    method: "POST",
    body: {
      tabId: 1,
      sessionId: CLAUDE_SESSION_ID,
      agent: "claude-code",
      annotation: { comment: "Fix padding", page: { title: "Home", url: "https://example.com" }, element: { selector: ".btn", tag: "button" } }
    }
  });
  assert.equal(claudeDeliver.status, 200);
  assert.equal(claudeDeliver.body.transport, "cross-session-socket");
  assert.equal(socketFrames[0].token, "secret-peer");
  assert.match(socketFrames[1].message.content, /Fix padding/);

  // Deliver to Antigravity (without hint -> falls back to resolveAdapter)
  const agDeliver = await call("/annotation", {
    method: "POST",
    body: {
      tabId: 2,
      sessionId: AG_SESSION_ID,
      annotation: { comment: "Fix hero", page: { title: "Hero", url: "https://example.com" }, element: { selector: "#hero", tag: "div" } }
    }
  });
  assert.equal(agDeliver.status, 200);
  assert.equal(agDeliver.body.transport, "agentapi-send-message");

  // Close Claude -> 501; close Antigravity -> 200 archived
  const claudeClose = await call("/session/close", { method: "POST", body: { sessionId: CLAUDE_SESSION_ID, agent: "claude-code" } });
  assert.equal(claudeClose.status, 501);

  rpcCalls = [];
  const agClose = await call("/session/close", { method: "POST", body: { sessionId: AG_SESSION_ID, agent: "antigravity" } });
  assert.equal(agClose.status, 200);
  assert.deepEqual(rpcCalls.find((c) => c.method === "UpdateConversation")?.body, {
    conversationId: AG_SESSION_ID,
    annotations: { archived: true }
  });
});

test("legacy claude-bridge exits instead of double-listing while unified bridge runs", async () => {
  const legacy = startScript("claude-bridge.mjs", { CLAUDE_CONFIG_DIR: claudeDir });
  const outcome = await legacy.listening.then(() => ({ code: "listening" }), (error) => error);
  legacy.child.kill();
  assert.equal(outcome.code, 0);
  assert.match(outcome.stderr, /already running/);
});

test("returns remaining backend sessions when another backend is unavailable", async () => {
  const saved = readFileSync(hubFilePath);
  rmSync(hubFilePath);
  try {
    const { status, body } = await call("/sessions");
    assert.equal(status, 200);
    assert.deepEqual(body.sessions.map((item) => [item.id, item.agent]), [[CLAUDE_SESSION_ID, "claude-code"]]);
  } finally {
    writeFileSync(hubFilePath, saved);
  }
});
