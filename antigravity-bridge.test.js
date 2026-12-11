// Spawns antigravity-bridge.mjs against a fake Antigravity app data dir: a hub
// discovery file pointing at a fake ConversationService, and a fake agentapi
// that records its arguments. Checks listing, guards, delivery and archiving.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalDirectory } from "./bridge-core.mjs";

const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnop";
const CSRF = "test-csrf-token";
const RAN = "11111111-1111-4111-8111-111111111111";
const NEVER_RAN = "22222222-2222-4222-8222-222222222222";
const ARCHIVED = "33333333-3333-4333-8333-333333333333";

const conversations = {
  [RAN]: { id: RAN, metadata: {}, annotations: { title: "Fix the hero" }, state: { summary: "hero", runState: "RUN_STATE_IDLE", updateTime: "2026-11-20T10:00:00Z" } },
  [NEVER_RAN]: { id: NEVER_RAN, metadata: {}, annotations: {}, state: { runState: "RUN_STATE_IDLE" } },
  [ARCHIVED]: { id: ARCHIVED, metadata: {}, annotations: { archived: true }, state: { summary: "old", runState: "RUN_STATE_IDLE", updateTime: "2026-11-01T10:00:00Z" } }
};

let appData;
let rpcServer;
let htmlServer;
let rpcCalls = [];
let bridge;
let port;

function startBridge() {
  const child = spawn(process.execPath, [join(import.meta.dirname, "antigravity-bridge.mjs")], {
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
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
    child.on("exit", (code) => reject(Object.assign(new Error(`bridge exited ${code}: ${stderr}`), { code, stderr })));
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

// Answers the three ConversationService methods the bridge uses, Connect style.
function handleRpc(req, res) {
  let data = "";
  req.on("data", (chunk) => {
    data += chunk;
  });
  req.on("end", () => {
    const method = req.url.split("/").pop();
    const body = JSON.parse(data || "{}");
    rpcCalls.push({ method, body, csrf: req.headers["x-antigravity-csrf-token"] });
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
  appData = mkdtempSync(join(tmpdir(), "agb-"));
  rpcServer = createServer(handleRpc);
  await new Promise((resolve) => rpcServer.listen(0, "127.0.0.1", resolve));
  mkdirSync(join(appData, "daemon"));
  // A stale discovery file from a server that has exited must be ignored.
  writeFileSync(join(appData, "daemon", "hub_1.json"), JSON.stringify({ pid: 999999, httpPort: 1, csrfToken: "stale" }));
  writeFileSync(join(appData, "daemon", `hub_${rpcServer.address().port}.json`), JSON.stringify({
    pid: process.pid,
    httpPort: rpcServer.address().port,
    csrfToken: CSRF
  }));
  // A newer hub file whose PID is alive (e.g. recycled) but whose port isn't
  // listening must fall back to the next live hub.
  const closedServer = createServer();
  await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
  const deadPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));
  const deadHubPath = join(appData, "daemon", `hub_${deadPort}.json`);
  writeFileSync(deadHubPath, JSON.stringify({ pid: process.pid, httpPort: deadPort, csrfToken: "dead" }));
  // A newer hub returning non-JSON (e.g. an incompatible older agy server) must
  // also be skipped in favor of the working ConversationService hub.
  htmlServer = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><html></html>");
  });
  await new Promise((resolve) => htmlServer.listen(0, "127.0.0.1", resolve));
  const htmlHubPath = join(appData, "daemon", `hub_${htmlServer.address().port}.json`);
  writeFileSync(htmlHubPath, JSON.stringify({ pid: process.pid, httpPort: htmlServer.address().port, csrfToken: "html" }));
  const htmlFuture = new Date(Date.now() + 4000);
  utimesSync(htmlHubPath, htmlFuture, htmlFuture);
  const future = new Date(Date.now() + 5000);
  utimesSync(deadHubPath, future, future);
  mkdirSync(join(appData, "bin"));
  const agentapi = join(appData, "bin", "agentapi");
  writeFileSync(agentapi, `#!/bin/sh
if [ "$1" = "get-conversation-metadata" ]; then
  printf '%s\\n' "$2" >> "${join(appData, "metadata-calls")}"
  printf '{"response":{"conversationMetadata":{"metadata":{"workspaces":[{"workspaceFolderAbsoluteUri":"file:///tmp/demo-project"}]}}}}\\n'
  exit 0
fi
printf '%s\\n' "$ANTIGRAVITY_LS_ADDRESS" "$ANTIGRAVITY_CSRF_TOKEN" "$@" > "${join(appData, "agentapi-args")}"
printf '{"response":{"sendMessage":{"recipientId":"%s"}}}\\n' "$3"
`);
  chmodSync(agentapi, 0o755);
  bridge = startBridge();
  port = await bridge.listening;
});

after(() => {
  bridge?.child.kill();
  rpcServer?.close();
  htmlServer?.close();
  rmSync(appData, { recursive: true, force: true });
});

test("status identifies the bridge", async () => {
  const { status, body } = await call("/status", { origin: null });
  assert.equal(status, 200);
  assert.equal(body.app, "opencode-chrome-annotation");
  assert.equal(body.agent, "antigravity");
  assert.equal(body.appDataDir, appData);
});

test("lists only chats that have run, tagged antigravity with workspace directory cached", async () => {
  const { status, body } = await call("/sessions");
  assert.equal(status, 200);
  assert.deepEqual(body.sessions.map((item) => [item.id, item.title, item.directory, item.agent, item.status]), [
    [RAN, "Fix the hero", "/tmp/demo-project", "antigravity", "idle"]
  ]);
  assert.ok(rpcCalls.every((item) => item.csrf === CSRF));
  // Second poll hits the in-memory directory cache instead of re-spawning agentapi.
  const second = await call("/sessions");
  assert.equal(second.status, 200);
  assert.equal(second.body.sessions[0].directory, "/tmp/demo-project");
  const calls = readFileSync(join(appData, "metadata-calls"), "utf-8").trim().split("\n");
  assert.deepEqual(calls, [RAN]);
});

test("rejects web page origins", async () => {
  const { status } = await call("/sessions", { origin: "https://evil.example" });
  assert.equal(status, 403);
});

test("claim fails for a chat that has never run", async () => {
  const { status, body } = await call("/claim", { method: "POST", body: { tabId: 1, sessionId: NEVER_RAN } });
  assert.equal(status, 400);
  assert.match(body.error, /hasn't started/);
});

test("claim fails for an archived chat and for ids that aren't conversation ids", async () => {
  const archived = await call("/claim", { method: "POST", body: { tabId: 1, sessionId: ARCHIVED } });
  assert.equal(archived.status, 400);
  assert.match(archived.body.error, /no longer available/);
  const flag = await call("/claim", { method: "POST", body: { tabId: 1, sessionId: "--title=x" } });
  assert.equal(flag.status, 400);
});

test("delivers an annotation through agentapi send-message", async () => {
  const { status, body } = await call("/annotation", {
    method: "POST",
    body: {
      tabId: 7,
      sessionId: RAN,
      annotation: {
        comment: "Keep the CTA still",
        page: { title: "Pricing", url: "https://example.com" },
        viewport: { width: 1440, height: 900, devicePixelRatio: 2, scrollX: 0, scrollY: 120, colorScheme: "dark" },
        element: {
          selector: "#cta",
          tag: "button",
          component: "PricingPage > Hero > PrimaryButton",
          source: "src/components/PrimaryButton.tsx:18",
          html: "<button id=\"cta\" class=\"btn primary\" data-testid=\"hero-cta\">",
          attributes: { "data-testid": "hero-cta", type: "button" },
          state: ["aria-pressed=true"],
          styles: { display: "inline-flex", color: "rgb(255, 255, 255)", padding: "8px 16px" }
        },
        screenshot: { dataUrl: "data:image/png;base64,iVBORw0KGgo=" }
      }
    }
  });
  assert.equal(status, 200);
  assert.equal(body.transport, "agentapi-send-message");
  const [address, csrf, command, title, recipient, ...content] = readFileSync(join(appData, "agentapi-args"), "utf-8").trimEnd().split("\n");
  assert.equal(address, `127.0.0.1:${rpcServer.address().port}`);
  assert.equal(csrf, CSRF);
  assert.equal(command, "send-message");
  assert.equal(title, "--title=Chrome annotation");
  assert.equal(recipient, RAN);
  const text = content.join("\n");
  assert.match(text, /^Browser annotation from Chrome/);
  assert.match(text, /Tab ID: 7/);
  assert.match(text, /Viewport: width=1440 height=900 devicePixelRatio=2 scroll=0,120 theme=dark/);
  assert.match(text, /Selector: #cta/);
  assert.match(text, /Component: PricingPage > Hero > PrimaryButton/);
  assert.match(text, /Source: src\/components\/PrimaryButton\.tsx:18/);
  assert.match(text, /HTML: <button id="cta" class="btn primary" data-testid="hero-cta">/);
  assert.match(text, /Attributes: data-testid=hero-cta, type=button/);
  assert.match(text, /State: aria-pressed=true/);
  assert.match(text, /Styles: display: inline-flex; color: rgb\(255, 255, 255\); padding: 8px 16px/);
  assert.doesNotMatch(text, /^Role:/m);
  assert.doesNotMatch(text, /^Aria label:/m);
  const screenshot = text.match(/Screenshot: (.+\.png)$/)?.[1];
  assert.ok(screenshot, "prompt names the saved screenshot");
  assert.deepEqual(readFileSync(screenshot), Buffer.from("iVBORw0KGgo=", "base64"));
  rmSync(screenshot);
});

test("agentapi non-JSON failure reports stderr without echoing the prompt", async () => {
  const agentapi = join(appData, "bin", "agentapi");
  const original = readFileSync(agentapi, "utf-8");
  writeFileSync(agentapi, "#!/bin/sh\necho 'inbox unavailable' >&2\nexit 1\n");
  chmodSync(agentapi, 0o755);
  try {
    const { status, body } = await call("/annotation", {
      method: "POST",
      body: { tabId: 7, sessionId: RAN, annotation: { comment: "secret-prompt-text" } }
    });
    assert.equal(status, 400);
    assert.match(body.error, /inbox unavailable/);
    assert.doesNotMatch(body.error, /secret-prompt-text/);
  } finally {
    writeFileSync(agentapi, original);
    chmodSync(agentapi, 0o755);
  }
});

test("close archives the chat instead of deleting it", async () => {
  rpcCalls = [];
  const { status, body } = await call("/session/close", { method: "POST", body: { sessionId: RAN } });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(rpcCalls.find((item) => item.method === "UpdateConversation")?.body, { conversationId: RAN, annotations: { archived: true } });
  assert.ok(!rpcCalls.some((item) => item.method === "DeleteConversation"));
});

test("canonicalDirectory resolves linked git worktrees to the main repo, leaving submodules alone", () => {
  const root = mkdtempSync(join(tmpdir(), "agb-wt-"));
  try {
    const mainRepo = join(root, "flat-render");
    const wtGitDir = join(mainRepo, ".git", "worktrees", "feature-x");
    const wtDir = join(root, "worktrees", "flat-render", "feature-x");
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(join(wtDir, "src"), { recursive: true });
    writeFileSync(join(wtGitDir, "commondir"), "../..\n");
    writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
    assert.equal(canonicalDirectory(wtDir), mainRepo);
    assert.equal(canonicalDirectory(join(wtDir, "src")), mainRepo);
    // Main repo itself stays unchanged.
    assert.equal(canonicalDirectory(mainRepo), mainRepo);
    // Submodule (.git file with no commondir) stays unchanged.
    const submod = join(mainRepo, "vendor", "lib");
    const submodGitDir = join(mainRepo, ".git", "modules", "lib");
    mkdirSync(submod, { recursive: true });
    mkdirSync(submodGitDir, { recursive: true });
    writeFileSync(join(submod, ".git"), `gitdir: ${submodGitDir}\n`);
    assert.equal(canonicalDirectory(submod), submod);
    // Deleted Claude worktree path still maps back to the parent repo.
    assert.equal(
      canonicalDirectory(join(root, "missing", ".claude", "worktrees", "abc-123")),
      join(root, "missing")
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a second bridge for the same app data exits instead of double-listing", async () => {
  const second = startBridge();
  const outcome = await second.listening.then(() => ({ code: "listening" }), (error) => error);
  second.child.kill();
  assert.equal(outcome.code, 0);
  assert.match(outcome.stderr, /already running/);
});
