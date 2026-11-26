// bridge-core.mjs - the parts every agent bridge shares: the HTTP contract the
// opencode-annotate Chrome extension speaks (see v2/index.js), the request
// guards, screenshot handling, port binding and the macOS LaunchAgent install.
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
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ID = "opencode-chrome-annotation";
const PORT_START = 39240;
const PORT_END = 39260;
const HOST = "127.0.0.1";
const BODY_LIMIT = 10 * 1024 * 1024;
const SCREENSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const CORE_PATH = fileURLToPath(import.meta.url);

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function createLogger(name) {
  return (...args) => console.error(`[${name}]`, ...args);
}

// Mirrors buildAnnotationPrompt in src/plugin.ts so every agent receives the
// same payload shape OpenCode sessions get.
export function buildAnnotationPrompt(annotation) {
  const comment = typeof annotation?.comment === "string" ? annotation.comment.trim() : "";
  const page = annotation?.page || {};
  const element = annotation?.element || {};
  const rect = element?.rect || {};
  const viewport = annotation?.viewport || {};
  return [
    "Browser annotation from Chrome",
    "",
    "User comment:",
    comment || "(no comment provided)",
    "",
    "Page:",
    `Title: ${page.title || ""}`,
    `URL: ${page.url || ""}`,
    typeof annotation?.tabId === "number" ? `Tab ID: ${annotation.tabId}` : "Tab ID: ",
    `Viewport: width=${viewport.width ?? ""} height=${viewport.height ?? ""} devicePixelRatio=${viewport.devicePixelRatio ?? ""}`,
    "",
    "Selected element:",
    `Selector: ${element.selector || ""}`,
    `Tag: ${element.tag || ""}`,
    `Role: ${element.role || ""}`,
    `Text: ${element.text || ""}`,
    `Aria label: ${element.ariaLabel || ""}`,
    `Rect: x=${rect.x ?? ""} y=${rect.y ?? ""} width=${rect.width ?? ""} height=${rect.height ?? ""}`,
    "",
    "Please inspect the screenshot and selected element metadata, then make the appropriate code change."
  ].join("\n");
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
  const { tabId, sessionId, annotation } = body;
  if (!annotation || typeof annotation !== "object")
    throw new Error("annotation is required");
  await adapter.checkSession(sessionId);
  let text = buildAnnotationPrompt(annotation);
  if (annotation.screenshot?.dataUrl)
    text += `\n\nScreenshot: ${saveScreenshot(adapter.screenshotDir, annotation)}`;
  await adapter.deliver(sessionId, text);
  log(`annotation delivered sessionId=${sessionId} tabId=${tabId}`);
}

async function route(adapter, log, req, url, port) {
  if (req.method === "GET" && url.pathname === "/status")
    return { app: APP_ID, agent: adapter.agent, version: adapter.version, port, pid: process.pid, ...adapter.identity };
  if (req.method === "GET" && url.pathname === "/sessions") {
    const sessions = await adapter.listSessions();
    return { sessions: sessions.map((session) => ({ ...session, agent: adapter.agent })) };
  }
  if (req.method === "POST" && url.pathname === "/claim") {
    const body = await readJson(req);
    requireClaim(body);
    await adapter.checkSession(body.sessionId);
    return { ok: true, sessionId: body.sessionId };
  }
  if (req.method === "POST" && url.pathname === "/unclaim") {
    await readJson(req);
    return { ok: true };
  }
  if (req.method === "POST" && url.pathname === "/annotation") {
    const body = await readJson(req);
    await handleAnnotation(adapter, log, body);
    return { ok: true, sessionId: body.sessionId, transport: adapter.transport };
  }
  if (req.method === "POST" && url.pathname === "/session/close") {
    const sessionId = requireSessionId(await readJson(req));
    await adapter.closeSession(sessionId);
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
  if (status?.app !== APP_ID || status?.agent !== adapter.agent)
    return false;
  return Object.entries(adapter.identity).every(([key, value]) => status[key] === value);
}

// launchd plus a manual run would otherwise list every chat twice.
async function findRunningBridge(adapter) {
  const ports = [];
  for (let port = PORT_START; port <= PORT_END; port++)
    ports.push(port);
  const statuses = await Promise.all(ports.map(probeStatus));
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
      server.once("error", () => resolve(false));
      server.listen(port, HOST, () => resolve(true));
    });
    if (bound) {
      boundPort = port;
      log(`listening on ${HOST}:${port}`);
      return;
    }
  }
  throw new Error(`All ports ${PORT_START}-${PORT_END} are busy`);
}

function launchLabel(adapter) {
  return `com.opencode-annotate.${adapter.name}`;
}

function launchAgentPath(adapter) {
  return join(homedir(), "Library", "LaunchAgents", `${launchLabel(adapter)}.plist`);
}

// npx runs us from a cache folder npm may clear, so the LaunchAgent runs a
// copy kept here instead: the adapter plus this core, no other dependencies.
function installDir() {
  return join(homedir(), "Library", "Application Support", "opencode-annotate");
}

function xml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function launchctl(args) {
  return spawnSync("launchctl", args, { encoding: "utf-8" });
}

function plistEnv(env) {
  const entries = Object.entries(env).filter(([, value]) => value);
  if (!entries.length)
    return "";
  const lines = entries.map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`);
  return `  <key>EnvironmentVariables</key>\n  <dict>\n${lines.join("\n")}\n  </dict>\n`;
}

async function install(adapter) {
  if (process.platform !== "darwin")
    throw new Error(`--install sets up a macOS LaunchAgent. On other systems, run \`npx opencode-annotate@latest ${adapter.name}\` from your login scripts.`);
  const label = launchLabel(adapter);
  const plistPath = launchAgentPath(adapter);
  const logPath = join(homedir(), "Library", "Logs", `${adapter.name}.log`);
  const dir = installDir();
  const scriptPath = join(dir, basename(adapter.scriptPath));
  mkdirSync(dir, { recursive: true });
  copyFileSync(CORE_PATH, join(dir, basename(CORE_PATH)));
  copyFileSync(adapter.scriptPath, scriptPath);
  // launchd has no shell PATH (nvm, Homebrew), so pin the node binary running us.
  const args = [process.execPath, scriptPath];
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
${plistEnv(adapter.installEnv)}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardErrorPath</key>
  <string>${xml(logPath)}</string>
  <key>StandardOutPath</key>
  <string>${xml(logPath)}</string>
</dict>
</plist>
`;
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPath, plist);
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${label}`;
  launchctl(["bootout", service]); // fails harmlessly when not loaded
  // bootout returns before the old job is gone; bootstrapping too soon fails
  // with "5: Input/output error", so wait for it to unload, then retry.
  for (let i = 0; i < 50 && launchctl(["print", service]).status === 0; i++)
    await sleep(100);
  let result = launchctl(["bootstrap", domain, plistPath]);
  for (let attempt = 0; attempt < 5 && result.status !== 0; attempt++) {
    await sleep(500);
    result = launchctl(["bootstrap", domain, plistPath]);
  }
  if (result.status !== 0)
    throw new Error(`launchctl bootstrap failed: ${(result.stderr || result.stdout).trim()}`);
  console.log(`Installed ${plistPath}`);
  console.log(`Runs ${scriptPath} with ${process.execPath}`);
  console.log(`The bridge now starts at login. Log: ${logPath}`);
  console.log(`Remove it with: npx opencode-annotate@latest ${adapter.name} --uninstall`);
}

function uninstall(adapter) {
  const plistPath = launchAgentPath(adapter);
  const dir = installDir();
  launchctl(["bootout", `gui/${process.getuid()}/${launchLabel(adapter)}`]);
  rmSync(plistPath, { force: true });
  rmSync(join(dir, basename(adapter.scriptPath)), { force: true });
  // The core is shared; keep it while another installed bridge still needs it.
  let others = [];
  try {
    others = readdirSync(dir).filter((file) => file.endsWith("-bridge.mjs"));
  } catch {}
  if (!others.length && existsSync(join(dir, basename(CORE_PATH))))
    rmSync(join(dir, basename(CORE_PATH)), { force: true });
  console.log(`Removed ${plistPath} and the installed bridge`);
}

// Accept both `<name>.mjs --install` and the package bin form
// `opencode-annotate <name> --install`.
export async function runBridge(adapter, argv) {
  const args = [...argv];
  if (args[0] === adapter.name)
    args.shift();
  const command = args[0];
  if (command === "--install")
    await install(adapter);
  else if (command === "--uninstall")
    uninstall(adapter);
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
