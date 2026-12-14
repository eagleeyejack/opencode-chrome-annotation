// bridge-core.mjs - the parts every agent bridge shares: the HTTP contract the
// opencode-annotate Chrome extension speaks (see v2/index.js), the request
// guards, screenshot handling, port binding and login-service install.
//
// Each bridge (claude-bridge.mjs, antigravity-bridge.mjs) is an adapter that
// knows how to list its agent's chats and deliver a message into one, and
// calls runBridge(adapter, args). The extension discovers every server on
// 127.0.0.1:39240-39260 answering /status with app "opencode-chrome-annotation",
// so each agent's chats appear in the same side-panel picker as OpenCode ones.
//
// An adapter is a plain object:
//   name          CLI subcommand and file stem, e.g. "claude-bridge"
//   agent         agent id the extension shows, e.g. "claude-code"
//   label         human name used in messages, e.g. "Claude Code"
//   version       reported on /status
//   identity      extra /status fields; a second bridge whose identity matches
//                 a running one exits instead of listing every chat twice
//   transport     reported on a successful /annotation
//   screenshotDir where screenshots are written (pruned after 7 days)
//   scriptPath    the adapter's own file, copied by --install
//   installEnv    environment the LaunchAgent must pass through
//   listSessions()               -> [{ id, title, directory, updatedAt, status }]
//   checkSession(sessionId)      throws when the chat can't receive messages
//   deliver(sessionId, text)     posts the annotation prompt into the chat
//   closeSession(sessionId)      closes the chat, or throws httpError(501, ...)
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installService, uninstallService } from "./bridge-service.mjs";

export const APP_ID = "opencode-chrome-annotation";
const PORT_START = 39240;
const PORT_END = 39260;
const HOST = "127.0.0.1";
const BODY_LIMIT = 10 * 1024 * 1024;
const SCREENSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const CORE_PATH = fileURLToPath(import.meta.url);
const SERVICE_PATH = fileURLToPath(new URL("./bridge-service.mjs", import.meta.url));

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function createLogger(name) {
  return (...args) => console.error(`[${name}]`, ...args);
}

// Mirrors buildAnnotationPrompt in src/plugin.ts and v2/index.js so every
// agent receives the same compact payload shape. Empty fields are omitted.
export function buildAnnotationPrompt(annotation) {
  const comment = typeof annotation?.comment === "string" ? annotation.comment.trim() : "";
  const page = annotation?.page || {};
  const element = annotation?.element || {};
  const rect = element?.rect || {};
  const viewport = annotation?.viewport || {};
  const lines = [
    "Browser annotation from Chrome",
    "",
    "User comment:",
    comment || "(no comment provided)",
    "",
    "Page:"
  ];
  const push = (label, value) => {
    if (value !== undefined && value !== null && value !== "")
      lines.push(`${label}: ${value}`);
  };
  push("Title", page.title);
  push("URL", page.url);
  if (typeof annotation?.tabId === "number")
    lines.push(`Tab ID: ${annotation.tabId}`);
  const vpParts = [];
  if (viewport.width != null || viewport.height != null)
    vpParts.push(`width=${viewport.width ?? ""} height=${viewport.height ?? ""}`);
  if (viewport.devicePixelRatio != null)
    vpParts.push(`devicePixelRatio=${viewport.devicePixelRatio}`);
  if (viewport.scrollX || viewport.scrollY)
    vpParts.push(`scroll=${viewport.scrollX ?? 0},${viewport.scrollY ?? 0}`);
  if (viewport.colorScheme)
    vpParts.push(`theme=${viewport.colorScheme}`);
  if (vpParts.length)
    lines.push(`Viewport: ${vpParts.join(" ")}`);
  lines.push("", "Selected element:");
  push("Selector", element.selector);
  push("Component", element.component);
  push("Source", element.source);
  push("Tag", element.tag);
  push("Role", element.role);
  push("Text", element.text);
  push("Aria label", element.ariaLabel);
  if (element.html)
    push("HTML", element.html);
  else if (element.className)
    push("Class", element.className);
  if (element.attributes && typeof element.attributes === "object") {
    const attrs = Object.entries(element.attributes).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(", ");
    push("Attributes", attrs);
  }
  if (Array.isArray(element.state) && element.state.length)
    push("State", element.state.join(", "));
  if (element.styles && typeof element.styles === "object") {
    const styles = Object.entries(element.styles).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("; ");
    push("Styles", styles);
  }
  if (rect.x != null || rect.y != null || rect.width != null || rect.height != null)
    lines.push(`Rect: x=${rect.x ?? ""} y=${rect.y ?? ""} width=${rect.width ?? ""} height=${rect.height ?? ""}`);
  lines.push("", "Please inspect the screenshot and selected element metadata, then make the appropriate code change.");
  return lines.join("\n");
}

function fileStem(value) {
  return String(value || "annotation")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "annotation";
}

function pruneScreenshots(dir) {
  const cutoff = Date.now() - SCREENSHOT_MAX_AGE_MS;
  let files;
  try {
    files = readdirSync(dir);
  } catch {
    return;
  }
  for (const file of files) {
    const path = join(dir, file);
    try {
      if (statSync(path).mtimeMs < cutoff)
        rmSync(path);
    } catch {}
  }
}

function saveScreenshot(dir, annotation) {
  const match = String(annotation.screenshot.dataUrl).match(/^data:([^;,]+);base64,(.+)$/);
  const ext = IMAGE_TYPES[match?.[1]];
  if (!ext)
    throw new Error("Screenshot must be a base64 PNG, JPEG or WebP data URL");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneScreenshots(dir);
  const stem = fileStem(annotation.page?.title || annotation.element?.tag);
  const path = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${stem}.${ext}`);
  writeFileSync(path, Buffer.from(match[2], "base64"), { mode: 0o600 });
  return path;
}

function sendJson(res, status, body, origin) {
  if (origin)
    res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

function extensionOrigin(req) {
  const origin = req.headers?.origin;
  return typeof origin === "string" && /^(chrome|moz)-extension:\/\//.test(origin) ? origin : undefined;
}

// Listeners rather than for-await: breaking out of an async iterator destroys
// the socket, and the 413 response would never reach the extension.
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (settle, value) => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      settle(value);
    };
    const onData = (chunk) => {
      size += chunk.byteLength;
      if (size > BODY_LIMIT) {
        chunks.length = 0;
        finish(reject, httpError(413, "Request body too large"));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (!chunks.length) {
        finish(resolve, {});
        return;
      }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {
        finish(reject, new Error("Request body must be valid JSON"));
        return;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        finish(reject, new Error("Request body must be a JSON object"));
        return;
      }
      finish(resolve, value);
    };
    const onError = (error) => finish(reject, error);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function isTabId(value) {
  return Number.isInteger(value) && value >= 0;
}

function requireSessionId(body) {
  if (typeof body.sessionId !== "string" || !body.sessionId)
    throw new Error("sessionId is required");
  return body.sessionId;
}

function requireClaim(body) {
  if (!isTabId(body.tabId) || typeof body.sessionId !== "string" || !body.sessionId)
    throw new Error("tabId and sessionId are required");
}

async function handleAnnotation(adapter, log, body) {
  requireClaim(body);
  const { tabId, sessionId, annotation, agent } = body;
  if (!annotation || typeof annotation !== "object")
    throw new Error("annotation is required");
  await adapter.checkSession(sessionId, agent);
  let text = buildAnnotationPrompt({ ...annotation, tabId: annotation.tabId ?? tabId });
  if (annotation.screenshot?.dataUrl)
    text += `\n\nScreenshot: ${saveScreenshot(adapter.screenshotDir, annotation)}`;
  const transport = (await adapter.deliver(sessionId, text, agent)) || adapter.transport;
  log(`annotation delivered sessionId=${sessionId} tabId=${tabId}`);
  return transport;
}

// Maps a linked git worktree (e.g. ~/.gemini/antigravity/worktrees/<repo>/<branch>
// or <repo>/.claude/worktrees/<name>) back to its main repository root so chats
// across worktrees and agents group under the same project. Submodules have a
// .git file without a commondir file and are left untouched.
export function canonicalDirectory(dir) {
  if (typeof dir !== "string" || !dir)
    return "";
  let current = dir;
  while (true) {
    const dotGit = join(current, ".git");
    let stat;
    try {
      stat = statSync(dotGit);
    } catch {
      const parent = dirname(current);
      if (parent === current)
        break;
      current = parent;
      continue;
    }
    if (stat.isDirectory())
      return dir;
    if (stat.isFile()) {
      try {
        const match = readFileSync(dotGit, "utf-8").match(/^gitdir:\s*(.+)$/m);
        if (!match)
          return dir;
        const gitdir = resolve(current, match[1].trim());
        const common = readFileSync(join(gitdir, "commondir"), "utf-8").trim();
        if (!common)
          return dir;
        const commonDir = resolve(gitdir, common);
        return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
      } catch {
        return dir;
      }
    }
    return dir;
  }
  const claudeWorktree = dir.match(/^(.+)[/\\]\.claude[/\\]worktrees[/\\][^/\\]+(?:[/\\].*)?$/);
  return claudeWorktree ? claudeWorktree[1] : dir;
}

async function route(adapter, log, req, url, port) {
  if (req.method === "GET" && url.pathname === "/status") {
    const agents = Array.isArray(adapter.agents) ? adapter.agents : [adapter.agent];
    return { app: APP_ID, agent: adapter.agent, agents, version: adapter.version, port, pid: process.pid, ...adapter.identity };
  }
  if (req.method === "GET" && url.pathname === "/sessions") {
    const sessions = await adapter.listSessions();
    return {
      sessions: sessions.map((session) => ({
        ...session,
        directory: canonicalDirectory(session.directory),
        agent: session.agent || adapter.agent
      }))
    };
  }
  if (req.method === "POST" && url.pathname === "/claim") {
    const body = await readJson(req);
    requireClaim(body);
    await adapter.checkSession(body.sessionId, body.agent);
    return { ok: true, sessionId: body.sessionId };
  }
  if (req.method === "POST" && url.pathname === "/unclaim") {
    await readJson(req);
    return { ok: true };
  }
  if (req.method === "POST" && url.pathname === "/annotation") {
    const body = await readJson(req);
    const transport = await handleAnnotation(adapter, log, body);
    return { ok: true, sessionId: body.sessionId, transport };
  }
  if (req.method === "POST" && url.pathname === "/session/close") {
    const body = await readJson(req);
    const sessionId = requireSessionId(body);
    await adapter.closeSession(sessionId, body.agent);
    log(`closed sessionId=${sessionId}`);
    return { ok: true, sessionId };
  }
  return null;
}

function createBridgeServer(adapter, log, getPort) {
  return createServer(async (req, res) => {
    // Same guards as the OpenCode plugin: only the extension (or a local CLI
    // with no Origin) may talk to us, and the Host must be loopback, so web
    // pages can't read chats or inject prompts, even via DNS rebinding.
    const origin = extensionOrigin(req);
    if (req.headers.origin !== undefined && !origin) {
      req.resume();
      return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    }
    const port = getPort();
    const host = String(req.headers.host || "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      req.resume();
      return sendJson(res, 403, { ok: false, error: "Forbidden host" });
    }
    if (req.method === "OPTIONS")
      return sendJson(res, 200, { ok: true }, origin);
    if (req.method === "POST" && !/^application\/json/i.test(String(req.headers["content-type"] || ""))) {
      req.resume();
      return sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" }, origin);
    }
    const url = new URL(req.url || "/", `http://${HOST}:${port}`);
    try {
      const body = await route(adapter, log, req, url, port);
      if (!body)
        return sendJson(res, 404, { ok: false, error: "Not found" }, origin);
      return sendJson(res, 200, body, origin);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error?.status || 400;
      log(`request failed path=${url.pathname} status=${status} error=${message}`);
      if (status === 413) {
        res.setHeader("Connection", "close");
        req.resume();
      }
      return sendJson(res, status, { ok: false, error: message }, origin);
    }
  });
}

async function probeStatus(port) {
  try {
    const response = await fetch(`http://${HOST}:${port}/status`, { signal: AbortSignal.timeout(500) });
    return await response.json();
  } catch {
    return null;
  }
}

function sameBridge(adapter, status) {
  if (status?.app !== APP_ID)
    return false;
  const coversAgent = status?.agent === adapter.agent
    || (Array.isArray(status?.agents) && status.agents.includes(adapter.agent));
  if (!coversAgent)
    return false;
  return Object.entries(adapter.identity).every(([key, value]) => status[key] === value);
}

function overlapsBridge(adapter, status) {
  if (sameBridge(adapter, status))
    return true;
  if (status?.app !== APP_ID || !Array.isArray(adapter.agents))
    return false;
  if (!adapter.agents.includes(status?.agent))
    return false;
  // A legacy single-agent bridge shares a subset of the unified bridge's identity keys.
  const sharedKeys = Object.keys(adapter.identity).filter((key) => status[key] !== undefined);
  return sharedKeys.length > 0 && sharedKeys.every((key) => status[key] === adapter.identity[key]);
}

async function listStatuses() {
  const ports = [];
  for (let port = PORT_START; port <= PORT_END; port++)
    ports.push(port);
  return (await Promise.all(ports.map(probeStatus))).filter(Boolean);
}

// launchd plus a manual run would otherwise list every chat twice.
async function findRunningBridge(adapter) {
  const statuses = await listStatuses();
  return statuses.find((status) => sameBridge(adapter, status)) || null;
}

async function start(adapter, log) {
  const running = await findRunningBridge(adapter);
  if (running) {
    log(`already running on ${HOST}:${running.port} (pid ${running.pid}); exiting`);
    return;
  }
  let boundPort = 0;
  const server = createBridgeServer(adapter, log, () => boundPort);
  for (let port = PORT_START; port <= PORT_END; port++) {
    const bound = await new Promise((resolve) => {
      const onError = () => {
        server.off("listening", onListening);
        resolve(false);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, HOST);
    });
    if (bound) {
      boundPort = port;
      pruneScreenshots(adapter.screenshotDir);
      log(`listening on ${HOST}:${port}`);
      return;
    }
  }
  throw new Error(`All ports ${PORT_START}-${PORT_END} are busy`);
}

async function killPid(pid) {
  if (!pid)
    return;
  try {
    process.kill(pid);
  } catch {
    return;
  }
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Stops any running bridge for the same identity (plus any legacy single-agent
// bridges superseded by a unified bridge), wherever they were started from.
async function stopRunningBridge(adapter) {
  const statuses = await listStatuses();
  const matches = statuses.filter((status) => overlapsBridge(adapter, status));
  await Promise.all(matches.map((status) => killPid(status.pid)));
}

function serviceSpec(adapter) {
  const files = [adapter.scriptPath, CORE_PATH, SERVICE_PATH, ...(adapter.extraFiles || [])];
  return {
    name: adapter.name,
    files: [...new Set(files)],
    replaces: adapter.replaces || [],
    env: adapter.installEnv,
    stopRunning: () => stopRunningBridge(adapter),
    isRunning: async () => Boolean(await findRunningBridge(adapter))
  };
}

// Accept both `<name>.mjs --install` and the package bin form
// `opencode-annotate <name> --install`.
export async function runBridge(adapter, argv) {
  const args = [...argv];
  if (args[0] === adapter.name)
    args.shift();
  const command = args[0];
  if (command === "--install")
    await installService(serviceSpec(adapter));
  else if (command === "--uninstall")
    uninstallService(serviceSpec(adapter));
  else if (command === undefined)
    await start(adapter, createLogger(adapter.name));
  else {
    console.error(`Usage: opencode-annotate ${adapter.name} [--install | --uninstall]`);
    process.exit(2);
  }
}

// True when this module is the script node was started with, not an import.
// Node runs the main module from its real path, so compare against that.
export function isMain(moduleUrl) {
  if (!process.argv[1])
    return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}
